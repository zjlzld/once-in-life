/** 互动云函数前端封装：点赞、发起分享计次、举报与统一错误反馈（FR-18~22） */

export interface InteractionResult<T = any> {
  ok: boolean;
  code: string | number;
  message: string;
  data: T | null;
}

export interface LikeState {
  liked: boolean;
  likeCount: number;
}

export const REPORT_REASONS = [
  { code: 'privacy', label: '涉及个人隐私或身份信息' },
  { code: 'illegal', label: '违法违规内容' },
  { code: 'ethics', label: '有违人伦或公序良俗' },
  { code: 'abuse', label: '辱骂、骚扰或恶意引战' },
  { code: 'other', label: '其他不适宜内容' }
] as const;

export type ReportReasonCode = typeof REPORT_REASONS[number]['code'];

const ERROR_TEXT: Record<string, string> = {
  UNAUTHORIZED: '请先登录后再操作',
  INVALID_CONTENT_ID: '内容标识无效',
  INVALID_SHARE_TOKEN: '分享标识无效',
  INVALID_REPORT_REASON: '请选择举报理由',
  CONTENT_UNAVAILABLE: '内容已删除或下架，请刷新列表',
  REPORT_DUPLICATED: '你已举报过这条内容',
  COMMENT_DISABLED: '评论功能暂未开放',
  COMMENT_NOT_IMPLEMENTED: '评论功能尚未开放',
  INVALID_ACTION: '不支持的操作',
  SYSTEM_ERROR: '操作未成功，请稍后重试',
  NETWORK_ERROR: '网络异常，请稍后重试'
};

export async function callInteraction(action: string, payload: Record<string, any> = {}): Promise<InteractionResult> {
  try {
    if (!wx.cloud) {
      return { ok: false, code: 'SYSTEM_ERROR', message: '云服务未初始化，请稍后重试', data: null };
    }
    const res = await wx.cloud.callFunction({
      name: 'interaction',
      data: { action, ...payload }
    });
    const result = res && res.result ? res.result : {};
    const code = result.code === 0 ? 0 : String(result.code || 'SYSTEM_ERROR');
    return {
      ok: code === 0,
      code,
      message: code === 0 ? '操作成功' : (ERROR_TEXT[code] || result.message || '操作未成功，请稍后重试'),
      data: result.data || null
    };
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: ERROR_TEXT.NETWORK_ERROR, data: null };
  }
}

export async function toggleLike(contentId: string, liked: boolean): Promise<InteractionResult<LikeState>> {
  return callInteraction(liked ? 'unlike' : 'like', { contentId }) as Promise<InteractionResult<LikeState>>;
}

export function makeShareToken(): string {
  return 'sh_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
}

/** 发起微信分享时即调用，不依赖不可达的分享成功回调 */
export async function recordShare(contentId: string, shareToken: string = makeShareToken()): Promise<InteractionResult> {
  return callInteraction('share', { contentId, shareToken });
}

export async function submitReport(
  contentId: string,
  reason: ReportReasonCode,
  detail = ''
): Promise<InteractionResult<{ reported: boolean }>> {
  return callInteraction('report', { contentId, reason, detail }) as Promise<InteractionResult<{ reported: boolean }>>;
}
