/**
 * 《人生一次》异步审核执行云函数：auditWorker.run（仅云函数互调，D2、§3.1、§3.4）
 * 采用 callback() 异步回执：调用方立即获得受理回执，云函数在 60s 超时窗口内继续完成三段审核。
 * 三段预算：规则预检 ≤1s（D-033 复用 lib/sensitive.ts）→ CloudBase 内置混元 ≤20s（D-032）
 * → 微信 msgSecCheck v2 ≤5s；全局 60s deadline + 终态事务 CAS + auditSweeper 兜底。
 * 严禁 console/CLS 打印原文与 openid 明文（FR-13）。
 */
import { ApiResult, COLLECTIONS, ERROR_CODES, ERROR_MESSAGES, fail, getSdk, makeRequestId, ok } from './lib/common';
import { detectSensitiveCategories, SensitiveMatch } from './lib/sensitive';
import {
  AUDIT_DEADLINE_MS,
  AuditDecision,
  D2_ERROR_MESSAGES,
  RuntimeConfigs,
  SENSITIVE_CODE_MAP,
  STAGE_BUDGET_MS,
  buildDesensitizedDigest,
  finalizeAuditTask,
  raceWithTimeout,
  readRuntimeConfigs
} from './lib/auditState';
import { getAdapters, notifyAuditResultSafely, SemanticResult, MsgSecCheckResult } from './lib/adapters';

const cloud = getSdk();
const db = cloud.database();

const HUNYUAN_LABELS: Record<string, string> = {
  illegal: '违法违规内容',
  ethics: '有违人伦或公序良俗',
  risky: '其他不适宜内容'
};

function isClientCall(): boolean {
  const source = cloud.getWXContext()?.SOURCE;
  return source === 'wx_client' || source === 'wx_devtools';
}

function mapSensitiveCategories(hits: SensitiveMatch[]): { rejectCategory: string[]; categoryLabels: string[] } {
  const rejectCategory: string[] = [];
  const categoryLabels: string[] = [];
  for (const hit of hits) {
    const code = SENSITIVE_CODE_MAP[hit.category];
    if (rejectCategory.indexOf(code) < 0) rejectCategory.push(code);
    if (categoryLabels.indexOf(hit.label) < 0) categoryLabels.push(hit.label);
  }
  return { rejectCategory, categoryLabels };
}

function mapMsgSecCategories(result: MsgSecCheckResult): { rejectCategory: string[]; categoryLabels: string[] } {
  const rejectCategory = result.hitCategories.length > 0 ? [...result.hitCategories] : ['risky'];
  const categoryLabels: string[] = [];
  for (const code of rejectCategory) {
    const label = HUNYUAN_LABELS[code] || '其他不适宜内容';
    if (categoryLabels.indexOf(label) < 0) categoryLabels.push(label);
  }
  return { rejectCategory, categoryLabels };
}

function mapHunyuanCategories(result: SemanticResult): { rejectCategory: string[]; categoryLabels: string[] } {
  const code = result.category && HUNYUAN_LABELS[result.category] ? result.category : 'risky';
  return { rejectCategory: [code], categoryLabels: [HUNYUAN_LABELS[code]] };
}

/** 由终态事务 CAS 收敛，成功后触发订阅消息/人工复核台账（失败静默降级） */
async function settle(
  task: any,
  configs: RuntimeConfigs,
  decision: AuditDecision,
  options: {
    stage: string;
    hitCategories: string[];
    rejectCategory?: string[];
    categoryLabels?: string[];
    reasonCode?: string;
  }
): Promise<{ finalized: boolean; status?: AuditDecision }> {
  const now = Date.now();
  const digest = buildDesensitizedDigest({
    text: task.text,
    category: task.category,
    hitCategories: options.hitCategories,
    decision
  });
  const res = await finalizeAuditTask({
    db,
    configs,
    taskId: task._id,
    fromStatuses: ['AUTO_AUDITING'],
    decision,
    hitCategories: options.hitCategories,
    rejectCategory: options.rejectCategory,
    categoryLabels: options.categoryLabels,
    trailEntry: {
      stage: options.stage,
      decision,
      at: now,
      hitCategories: options.hitCategories
    },
    desensitizedDigest: digest,
    manualReviewEnabled: configs.manualReviewEnabled,
    reasonCode: options.reasonCode,
    now
  });
  if (!res.finalized) return { finalized: false };

  if (decision === 'MANUAL_REVIEW') {
    try {
      await getAdapters().enqueueManualReview({
        taskId: task._id,
        desensitizedDigest: digest,
        hitCategories: options.hitCategories
      });
    } catch (_err) {
      // 事务内已写入脱敏入队结构，台账写入失败静默降级
    }
  } else {
    await notifyAuditResultSafely(configs, {
      openid: task.openid,
      taskId: task._id,
      status: decision,
      categoryLabels: options.categoryLabels
    });
  }
  return { finalized: true, status: decision };
}

async function handleRun(event: any, requestId: string): Promise<ApiResult> {
  if (isClientCall()) {
    return fail(ERROR_CODES.FORBIDDEN, ERROR_MESSAGES.FORBIDDEN, requestId);
  }
  const action = typeof event?.action === 'string' ? event.action.trim() : 'run';
  if (action !== 'run') return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
  const taskId = typeof event?.taskId === 'string' ? event.taskId.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) {
    return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
  }

  // CAS 抢占：仅 PENDING 可置 AUTO_AUDITING，防重复回调与并发执行
  const claim = await db.collection(COLLECTIONS.AUDIT_TASKS)
    .where({ _id: taskId, status: 'PENDING' })
    .update({ data: { status: 'AUTO_AUDITING', updatedAt: Date.now() } });
  if (!claim || !claim.stats || Number(claim.stats.updated) === 0) {
    return ok({ accepted: false, reason: 'ALREADY_CLAIMED', taskId }, requestId);
  }

  const taskRes = await db.collection(COLLECTIONS.AUDIT_TASKS).doc(taskId).get();
  const task = taskRes.data;
  if (!task || task.status !== 'AUTO_AUDITING') {
    return ok({ accepted: false, reason: 'NOT_CLAIMED', taskId }, requestId);
  }
  const configs = await readRuntimeConfigs(db);
  const deadlineAt = Number(task.deadlineAt) || (Number(task.createdAt) + AUDIT_DEADLINE_MS);
  const remaining = () => deadlineAt - Date.now();

  if (remaining() <= 0) {
    const settled = await settle(task, configs, 'TIMEOUT', {
      stage: 'global_deadline', hitCategories: [], reasonCode: 'AUDIT_TIMEOUT'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'TIMEOUT' }, requestId);
  }

  // 第一段：规则预检 ≤1s（复用 D-033 五类检测真相源，仅返回类别、不返回原文）
  const ruleRes = await raceWithTimeout(
    Promise.resolve().then(() => detectSensitiveCategories(task.text)),
    Math.min(STAGE_BUDGET_MS.rule, remaining()),
    'rule'
  );
  if (ruleRes.timedOut || remaining() <= 0) {
    const settled = await settle(task, configs, 'TIMEOUT', {
      stage: 'rule_timeout', hitCategories: [], reasonCode: 'AUDIT_TIMEOUT'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'TIMEOUT' }, requestId);
  }
  const ruleHits = ruleRes.value || [];
  if (ruleHits.length > 0) {
    const mapped = mapSensitiveCategories(ruleHits);
    const settled = await settle(task, configs, 'REJECTED', {
      stage: 'rule_precheck',
      hitCategories: mapped.rejectCategory,
      rejectCategory: mapped.rejectCategory,
      categoryLabels: mapped.categoryLabels,
      reasonCode: 'SENSITIVE_TEXT'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'REJECTED' }, requestId);
  }

  // 第二段：CloudBase 内置混元语义审核 ≤20s（D-032，不自购外部 API）
  const semanticRes = await raceWithTimeout(
    getAdapters().hunyuanSemanticCheck({ text: task.text, category: task.category }),
    Math.min(STAGE_BUDGET_MS.hunyuan, remaining()),
    'hunyuan'
  );
  if (semanticRes.timedOut || remaining() <= 0) {
    const settled = await settle(task, configs, 'TIMEOUT', {
      stage: 'hunyuan_timeout', hitCategories: [], reasonCode: 'AUDIT_TIMEOUT'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'TIMEOUT' }, requestId);
  }
  const semantic = semanticRes.value;
  if (!semantic) {
    const settled = await settle(task, configs, 'TIMEOUT', {
      stage: 'hunyuan_unavailable', hitCategories: [], reasonCode: 'AUDIT_UNAVAILABLE'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'TIMEOUT' }, requestId);
  }
  if (semantic.verdict === 'risky') {
    const mapped = mapHunyuanCategories(semantic);
    const settled = await settle(task, configs, 'REJECTED', {
      stage: 'hunyuan_semantic',
      hitCategories: mapped.rejectCategory,
      rejectCategory: mapped.rejectCategory,
      categoryLabels: mapped.categoryLabels,
      reasonCode: 'CONTENT_REJECTED'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'REJECTED' }, requestId);
  }
  if (semantic.verdict === 'review' && configs.manualReviewEnabled) {
    const settled = await settle(task, configs, 'MANUAL_REVIEW', {
      stage: 'hunyuan_suspect',
      hitCategories: semantic.hitCategories.length > 0 ? semantic.hitCategories : ['review'],
      reasonCode: 'MANUAL_REVIEW'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'MANUAL_REVIEW' }, requestId);
  }
  if (semantic.verdict === 'review') {
    // 人工复核开关关闭时，疑似内容按保守口径拒绝，不绕过审核
    const settled = await settle(task, configs, 'REJECTED', {
      stage: 'hunyuan_suspect_reject',
      hitCategories: ['risky'],
      rejectCategory: ['risky'],
      categoryLabels: [HUNYUAN_LABELS.risky],
      reasonCode: 'CONTENT_REJECTED'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'REJECTED' }, requestId);
  }

  // 第三段：微信 msgSecCheck v2 ≤5s（pass/risky/review）
  const wxRes = await raceWithTimeout(
    getAdapters().msgSecCheckV2({ content: task.text, openid: task.openid, scene: 2, version: 2 }),
    Math.min(STAGE_BUDGET_MS.msgSecCheck, remaining()),
    'msgSecCheck'
  );
  if (wxRes.timedOut || remaining() <= 0) {
    const settled = await settle(task, configs, 'TIMEOUT', {
      stage: 'msgSecCheck_timeout', hitCategories: [], reasonCode: 'AUDIT_TIMEOUT'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'TIMEOUT' }, requestId);
  }
  const wx = wxRes.value;
  if (!wx) {
    const settled = await settle(task, configs, 'TIMEOUT', {
      stage: 'msgSecCheck_unavailable', hitCategories: [], reasonCode: 'AUDIT_UNAVAILABLE'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'TIMEOUT' }, requestId);
  }
  if (wx.suggest === 'risky') {
    const mapped = mapMsgSecCategories(wx);
    const settled = await settle(task, configs, 'REJECTED', {
      stage: 'msgSecCheck_risky',
      hitCategories: mapped.rejectCategory,
      rejectCategory: mapped.rejectCategory,
      categoryLabels: mapped.categoryLabels,
      reasonCode: 'CONTENT_REJECTED'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'REJECTED' }, requestId);
  }
  if (wx.suggest === 'review' && configs.manualReviewEnabled) {
    const hitCategories = wx.hitCategories.length > 0 ? wx.hitCategories : ['review'];
    const settled = await settle(task, configs, 'MANUAL_REVIEW', {
      stage: 'msgSecCheck_review',
      hitCategories,
      reasonCode: 'MANUAL_REVIEW'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'MANUAL_REVIEW' }, requestId);
  }
  if (wx.suggest === 'review') {
    const settled = await settle(task, configs, 'REJECTED', {
      stage: 'msgSecCheck_review_reject',
      hitCategories: ['risky'],
      rejectCategory: ['risky'],
      categoryLabels: [HUNYUAN_LABELS.risky],
      reasonCode: 'CONTENT_REJECTED'
    });
    return ok({ accepted: true, taskId, status: settled.status || 'REJECTED' }, requestId);
  }

  const settled = await settle(task, configs, 'APPROVED', {
    stage: 'all_pass',
    hitCategories: []
  });
  return ok({ accepted: true, taskId, status: settled.status || 'APPROVED' }, requestId);
}

/**
 * callback() 异步回执模式：立即回执，后台在 60s 超时窗口内继续执行三段审核并写终态。
 * 无 callback 时（本地冒烟/服务端同步调用）返回 Promise。
 */
export const main = (event: any, _context?: any, callback?: (err: any, res?: any) => void): any => {
  const requestId = makeRequestId();
  let promise: Promise<ApiResult>;
  try {
    promise = handleRun(event, requestId);
  } catch (_err) {
    promise = Promise.resolve(fail(ERROR_CODES.SYSTEM_ERROR, D2_ERROR_MESSAGES.SYSTEM_ERROR, requestId));
  }
  if (typeof callback === 'function') {
    callback(null, ok({ accepted: true, mode: 'async' }, requestId));
    promise.catch(() => undefined);
    return;
  }
  return promise;
};
