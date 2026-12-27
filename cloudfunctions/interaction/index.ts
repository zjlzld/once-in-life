import {
  ApiResult,
  COLLECTIONS,
  REPORT_REASONS,
  ReportReasonCode,
  fail,
  getSdk,
  isNonEmptyString,
  makeRequestId,
  ok,
  sanitizeDetail
} from './lib/common';
import { detectSensitiveCategories } from './lib/sensitive';

const cloud = getSdk();
const db = cloud.database();

const ALLOWED_ACTIONS = ['like', 'unlike', 'share', 'report'] as const;
type AllowedAction = typeof ALLOWED_ACTIONS[number];

function isAllowedAction(action: string): action is AllowedAction {
  return (ALLOWED_ACTIONS as readonly string[]).includes(action);
}

function isCommentAction(action: string): boolean {
  const lower = action.toLowerCase();
  return lower.startsWith('comment') || lower.startsWith('reply');
}

/** 统一读取评论开关；集合未初始化或读取异常时默认关闭（最小权限） */
async function getCommentEnabled(): Promise<boolean> {
  try {
    const res = await db.collection(COLLECTIONS.CONFIGS).where({ key: 'commentEnabled' }).limit(1).get();
    return res.data.length > 0 && res.data[0].value === true;
  } catch (_err) {
    return false;
  }
}

/** 事务内读取有效内容；不存在、未过审或已下架一律视为失效（FR-22） */
async function getValidContent(transaction: any, contentId: string): Promise<any | null> {
  try {
    const res = await transaction.collection(COLLECTIONS.CONTENTS).doc(contentId).get();
    const content = res.data;
    if (!content || content.status !== 'normal' || content.auditStatus !== 'approved') {
      return null;
    }
    return content;
  } catch (_err) {
    return null;
  }
}

async function handleLike(openid: string, contentId: string, requestId: string): Promise<ApiResult> {
  const result = await db.runTransaction(async (transaction: any) => {
    const content = await getValidContent(transaction, contentId);
    if (!content) return null;

    const existing = await transaction.collection(COLLECTIONS.LIKES)
      .where({ contentId, openid }).limit(1).get();
    if (existing.data.length > 0) {
      return { liked: true, likeCount: Number(content.likeCount || 0) };
    }

    await transaction.collection(COLLECTIONS.LIKES).add({
      data: {
        contentId,
        openid,
        isSeed: Boolean(content.isSeed), // 示例互动统计隔离快照（FR-17）
        createdAt: Date.now()
      }
    });
    const likeCount = Number(content.likeCount || 0) + 1;
    await transaction.collection(COLLECTIONS.CONTENTS).doc(contentId).update({
      data: { likeCount }
    });
    return { liked: true, likeCount };
  });

  if (!result) return fail('CONTENT_UNAVAILABLE', '内容已删除或下架，请刷新列表', requestId);
  return ok(result, requestId);
}

async function handleUnlike(openid: string, contentId: string, requestId: string): Promise<ApiResult> {
  const result = await db.runTransaction(async (transaction: any) => {
    const content = await getValidContent(transaction, contentId);
    if (!content) return null;

    const existing = await transaction.collection(COLLECTIONS.LIKES)
      .where({ contentId, openid }).limit(1).get();
    if (existing.data.length === 0) {
      return { liked: false, likeCount: Number(content.likeCount || 0) };
    }

    await transaction.collection(COLLECTIONS.LIKES).doc(existing.data[0]._id).remove();
    const likeCount = Math.max(0, Number(content.likeCount || 0) - 1);
    await transaction.collection(COLLECTIONS.CONTENTS).doc(contentId).update({
      data: { likeCount }
    });
    return { liked: false, likeCount };
  });

  if (!result) return fail('CONTENT_UNAVAILABLE', '内容已删除或下架，请刷新列表', requestId);
  return ok(result, requestId);
}

/** 发起分享即计数（FR-19、D-025），shareToken 保证同次分享幂等去重 */
async function handleShare(
  openid: string,
  contentId: string,
  shareToken: string,
  requestId: string
): Promise<ApiResult> {
  const result = await db.runTransaction(async (transaction: any) => {
    // 先校验内容有效性，再按 shareToken 去重，防止复用 token 换 contentId 绕过失效校验（R-D4-2）
    const content = await getValidContent(transaction, contentId);
    if (!content) return null;

    const dup = await transaction.collection(COLLECTIONS.SHARES)
      .where({ shareToken }).limit(1).get();
    if (dup.data.length > 0) {
      return { shared: true, tokenMismatch: dup.data[0].contentId !== contentId };
    }

    await transaction.collection(COLLECTIONS.SHARES).add({
      data: {
        contentId,
        sharerOpenid: openid,
        shareToken,
        isSeed: Boolean(content.isSeed), // 示例互动统计隔离快照（FR-17）
        createdAt: Date.now()
      }
    });
    const shareCount = Number(content.shareCount || 0) + 1;
    await transaction.collection(COLLECTIONS.CONTENTS).doc(contentId).update({
      data: { shareCount }
    });
    return { shared: true };
  });

  if (!result) return fail('CONTENT_UNAVAILABLE', '内容已删除或下架，请刷新列表', requestId);
  if (result.tokenMismatch) return fail('INVALID_SHARE_TOKEN', '分享标识无效', requestId);
  return ok({ shared: true }, requestId);
}

/** 举报需选理由、同内容同用户去重，进入管理员处置队列（FR-20） */
async function handleReport(
  openid: string,
  contentId: string,
  reason: ReportReasonCode,
  detail: string,
  requestId: string
): Promise<ApiResult> {
  const result = await db.runTransaction(async (transaction: any) => {
    const content = await getValidContent(transaction, contentId);
    if (!content) return { unavailable: true };

    const dup = await transaction.collection(COLLECTIONS.REPORTS)
      .where({ contentId, openid }).limit(1).get();
    if (dup.data.length > 0) {
      return { duplicated: true };
    }

    await transaction.collection(COLLECTIONS.REPORTS).add({
      data: {
        contentId,
        openid,
        reason,
        detail,
        status: 'pending',
        handler: null,
        createdAt: Date.now()
      }
    });
    return { reported: true };
  });

  if (!result) return fail('CONTENT_UNAVAILABLE', '内容已删除或下架，请刷新列表', requestId);
  if (result.unavailable) return fail('CONTENT_UNAVAILABLE', '内容已删除或下架，请刷新列表', requestId);
  if (result.duplicated) return fail('REPORT_DUPLICATED', '你已举报过这条内容', requestId);
  return ok({ reported: true }, requestId);
}

export const main = async (event: any): Promise<ApiResult> => {
  const requestId = makeRequestId();
  try {
    const { OPENID } = cloud.getWXContext();
    if (!OPENID) {
      return fail('UNAUTHORIZED', '请先登录后再操作', requestId);
    }

    const action = typeof event?.action === 'string' ? event.action.trim() : '';
    const contentId = typeof event?.contentId === 'string' ? event.contentId.trim() : '';

    // FR-21：云函数入口统一校验 configs.commentEnabled 并拒绝评论接口直调
    const commentEnabled = await getCommentEnabled();
    if (!isAllowedAction(action)) {
      if (isCommentAction(action)) {
        return commentEnabled
          ? fail('COMMENT_NOT_IMPLEMENTED', '评论功能尚未开放', requestId)
          : fail('COMMENT_DISABLED', '评论功能暂未开放', requestId);
      }
      return fail('INVALID_ACTION', '不支持的操作', requestId);
    }

    if (!isNonEmptyString(contentId, 128) || !/^[A-Za-z0-9_-]+$/.test(contentId)) {
      return fail('INVALID_CONTENT_ID', '内容标识无效', requestId);
    }

    switch (action) {
      case 'like':
        return handleLike(OPENID, contentId, requestId);
      case 'unlike':
        return handleUnlike(OPENID, contentId, requestId);
      case 'share': {
        const shareToken = event?.shareToken;
        if (!isNonEmptyString(shareToken, 128) || !/^[A-Za-z0-9_-]+$/.test(shareToken)) {
          return fail('INVALID_SHARE_TOKEN', '分享标识无效', requestId);
        }
        return handleShare(OPENID, contentId, shareToken.trim(), requestId);
      }
      case 'report': {
        const reason = event?.reason;
        const valid = REPORT_REASONS.some(item => item.code === reason);
        if (!valid) {
          return fail('INVALID_REPORT_REASON', '请选择举报理由', requestId);
        }
        const rawDetail = event?.detail;
        if (rawDetail !== undefined && rawDetail !== null && rawDetail !== '') {
          if (typeof rawDetail !== 'string' || rawDetail.trim().length > 200) {
            return fail('INVALID_REPORT_DETAIL', '补充说明不能超过 200 字', requestId);
          }
          // D-033：举报补充说明对齐五类涉敏做提交前拦截并反馈类别，不落库、不打印原文
          const hits = detectSensitiveCategories(rawDetail);
          if (hits.length > 0) {
            const labels = hits.map(item => item.label);
            return fail(
              'SENSITIVE_DETAIL',
              `补充说明包含${labels.join('、')}信息，请删除后再提交`,
              requestId,
              { categories: hits.map(item => item.category), categoryLabels: labels }
            );
          }
        }
        return handleReport(OPENID, contentId, reason as ReportReasonCode, sanitizeDetail(rawDetail), requestId);
      }
      default:
        return fail('INVALID_ACTION', '不支持的操作', requestId);
    }
  } catch (err) {
    // 严禁打印涉敏原文与用户标识；仅返回通用失败提示
    return fail('SYSTEM_ERROR', '操作未成功，请稍后重试', requestId);
  }
};
