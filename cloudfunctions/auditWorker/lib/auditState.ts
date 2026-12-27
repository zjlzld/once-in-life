/**
 * 《人生一次》D2 异步审核状态机共享内核（三云函数各自内置副本，禁止跨目录引用）
 * 职责：状态/错误码常量、幂等键、北京时间自然日额度、脱敏摘要、审计日志、
 *      分段超时竞速、终态事务 CAS 收敛（含额度变更与公开内容白名单写入）。
 * 隐私约束（FR-13）：本模块不打印任何 console/CLS 日志，不写入原文与 openid 明文至 auditLogs。
 */
declare function require(id: string): any;
declare function setTimeout(handler: (...args: any[]) => void, timeout?: number): any;
declare function clearTimeout(id: any): void;

import { COLLECTIONS, DEFAULT_CONFIGS, DefaultConfigs } from './common';
import { SensitiveCategory } from './sensitive';

const crypto = require('crypto');

export type AuditStatus = 'PENDING' | 'AUTO_AUDITING' | 'MANUAL_REVIEW' | 'APPROVED' | 'REJECTED' | 'TIMEOUT';
export type AuditDecision = 'APPROVED' | 'REJECTED' | 'TIMEOUT' | 'MANUAL_REVIEW';
export type ContentCategory = 'emotional' | 'onceInLife';

export const VALID_CATEGORIES: readonly ContentCategory[] = ['emotional', 'onceInLife'];
export const IN_FLIGHT_STATUSES: readonly AuditStatus[] = ['PENDING', 'AUTO_AUDITING'];
export const TERMINAL_STATUSES: readonly AuditStatus[] = ['APPROVED', 'REJECTED', 'TIMEOUT'];
export const MAX_TEXT_LENGTH = 500;
export const AUDIT_DEADLINE_MS = 60000;
/** 三段预算：规则预检 ≤1s、CloudBase 内置混元 ≤20s、msgSecCheck v2 ≤5s；60s 总控 */
export const STAGE_BUDGET_MS = { rule: 1000, hunyuan: 20000, msgSecCheck: 5000 } as const;
export const MAX_TRAIL_ENTRIES = 10;

export const D2_ERROR_CODES = {
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  IN_FLIGHT_LIMIT: 'IN_FLIGHT_LIMIT',
  AUDIT_TIMEOUT: 'AUDIT_TIMEOUT',
  AUDIT_UNAVAILABLE: 'AUDIT_UNAVAILABLE',
  SENSITIVE_TEXT: 'SENSITIVE_TEXT',
  CONTENT_REJECTED: 'CONTENT_REJECTED',
  INVALID_TEXT: 'INVALID_TEXT',
  INVALID_CATEGORY: 'INVALID_CATEGORY',
  INVALID_TASK_ID: 'INVALID_TASK_ID',
  INVALID_CLIENT_REQUEST_ID: 'INVALID_CLIENT_REQUEST_ID',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  INVALID_ACTION: 'INVALID_ACTION',
  SYSTEM_ERROR: 'SYSTEM_ERROR'
} as const;

/** 全中文错误文案，不含原文与用户标识 */
export const D2_ERROR_MESSAGES: Record<string, string> = {
  QUOTA_EXCEEDED: '今日发布次数已用完，次日 00:00 后重置',
  IN_FLIGHT_LIMIT: '已有内容正在审核，请稍后再提交',
  AUDIT_TIMEOUT: '审核暂不可用，请稍后再试',
  AUDIT_UNAVAILABLE: '审核暂不可用，请稍后再试',
  SENSITIVE_TEXT: '内容涉及涉敏信息，请修改后再提交',
  CONTENT_REJECTED: '内容审核未通过，请修改后再提交',
  INVALID_TEXT: '请填写 1 至 500 字的内容',
  INVALID_CATEGORY: '内容分类无效，请重新选择',
  INVALID_TASK_ID: '审核单据标识无效',
  INVALID_CLIENT_REQUEST_ID: '提交标识无效',
  UNAUTHORIZED: '请先登录后再操作',
  FORBIDDEN: '当前账号无此操作权限',
  INVALID_ACTION: '不支持的操作',
  SYSTEM_ERROR: '操作未成功，请稍后重试'
};

/** 五类涉敏类别 → D3 发布页 REJECT_LABELS 兼容码 */
export const SENSITIVE_CODE_MAP: Record<SensitiveCategory, string> = {
  phone: 'phone',
  realName: 'real_name',
  address: 'address',
  organization: 'organization',
  minor: 'minor'
};

/** 微信 msgSecCheck v2 label → D3 兼容类别码 */
export const MSG_SEC_LABEL_MAP: Record<number, string> = {
  10001: 'risky',
  20001: 'risky',
  20002: 'risky',
  20003: 'risky',
  20006: 'illegal',
  20008: 'illegal',
  20012: 'risky',
  20013: 'risky',
  21000: 'risky'
};

/** 公开内容入库字段白名单：禁带 nickname、关系标签等任何身份派生字段 */
export const CONTENT_FIELD_WHITELIST = [
  '_id', 'seedId', 'taskId', 'category', 'text', 'isSeed',
  'auditStatus', 'status', 'authorOpenid', 'likeCount', 'shareCount',
  'createdAt', 'source'
] as const;

export interface RuntimeConfigs extends DefaultConfigs {
  subscribeTemplateId: string;
  auditNoticeTemplateId: string;
}

export interface QuotaState {
  date: string;
  used: number;
  reserved: number;
  remaining: number;
  resetAt: number;
}

export interface QuotaSnapshot {
  used: number;
  reserved: number;
  remaining: number;
  resetAt: number;
}

export interface TrailEntry {
  stage: string;
  decision: string;
  at: number;
  hitCategories?: string[];
}

export interface AuditLogInput {
  taskId: string;
  openidHash: string;
  desensitizedDigest: string;
  hitCategories: string[];
  decision: string;
  retainDays: number;
  now?: number;
}

export interface FinalizeInput {
  db: any;
  configs: RuntimeConfigs;
  taskId: string;
  /** CAS 允许的原状态集合，防重复回调与 sweeper 竞态 */
  fromStatuses: readonly AuditStatus[];
  /** 可选：仅当单据 deadlineAt <= 该时间戳时收敛，供 sweeper 事务内二次复核 */
  deadlineBefore?: number;
  decision: AuditDecision;
  hitCategories?: string[];
  rejectCategory?: string[];
  categoryLabels?: string[];
  trailEntry: TrailEntry;
  desensitizedDigest: string;
  manualReviewEnabled?: boolean;
  reasonCode?: string;
  now?: number;
}

export interface FinalizeResult {
  finalized: boolean;
  taskId: string;
  status?: AuditDecision;
  quota?: QuotaSnapshot;
  contentId?: string;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

/** §3.4 幂等键：sha256(openid|category|sha256(text)|clientRequestId) */
export function makeIdempotencyKey(
  openid: string,
  category: string,
  text: string,
  clientRequestId: string
): string {
  return sha256Hex(`${openid}|${category}|${sha256Hex(text)}|${clientRequestId}`);
}

/** openid 不可逆摘要，仅用于审计日志追溯，不存 openid 明文 */
export function hashOpenid(openid: string): string {
  return sha256Hex(openid);
}

/** 北京时间自然日 YYYY-MM-DD */
export function getBeijingDate(now: number): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 下一个北京时间 00:00 的毫秒时间戳 */
export function getNextBeijingMidnight(now: number): number {
  const shifted = new Date(now + 8 * 3600 * 1000);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1) - 8 * 3600 * 1000;
}

function isValidInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export async function readRuntimeConfigs(db: any): Promise<RuntimeConfigs> {
  const map: Record<string, any> = {};
  try {
    const res = await db.collection(COLLECTIONS.CONFIGS).limit(100).get();
    for (const doc of (res.data || []) as any[]) {
      if (typeof doc?.key === 'string' && Object.prototype.hasOwnProperty.call(doc, 'value')) {
        map[doc.key] = doc.value;
      }
    }
  } catch (_err) {
    // 配置读取异常时回落 D1 建议值，不阻断审核状态机
  }
  const quotaLimit = map.quotaLimit;
  const validQuota = quotaLimit && typeof quotaLimit === 'object'
    && isValidInteger(quotaLimit.normal, 1, 1000)
    && isValidInteger(quotaLimit.vip, 1, 1000)
    && quotaLimit.vip >= quotaLimit.normal;
  return {
    commentEnabled: typeof map.commentEnabled === 'boolean' ? map.commentEnabled : DEFAULT_CONFIGS.commentEnabled,
    manualReviewEnabled: typeof map.manualReviewEnabled === 'boolean'
      ? map.manualReviewEnabled : DEFAULT_CONFIGS.manualReviewEnabled,
    // 建议值，待研发评审报备（PRD §12-2、D-032）
    maxInFlight: isValidInteger(map.maxInFlight, 1, 20) ? map.maxInFlight : DEFAULT_CONFIGS.maxInFlight,
    quotaLimit: validQuota ? { normal: quotaLimit.normal, vip: quotaLimit.vip } : { ...DEFAULT_CONFIGS.quotaLimit },
    updateNotice: DEFAULT_CONFIGS.updateNotice,
    // 建议值，待研发评审报备（PRD §12-2）
    auditLogRetainDays: isValidInteger(map.auditLogRetainDays, 1, 365)
      ? map.auditLogRetainDays : DEFAULT_CONFIGS.auditLogRetainDays,
    subscribeTemplateId: typeof map.subscribeTemplateId === 'string' ? map.subscribeTemplateId : '',
    auditNoticeTemplateId: typeof map.auditNoticeTemplateId === 'string' ? map.auditNoticeTemplateId : ''
  };
}

export function getQuotaState(userDoc: any, configs: RuntimeConfigs, now: number): QuotaState {
  const date = getBeijingDate(now);
  const raw = userDoc && userDoc.quota && typeof userDoc.quota === 'object' ? userDoc.quota : null;
  const sameDay = Boolean(raw && raw.date === date);
  const used = sameDay && Number.isFinite(Number(raw.used)) ? Math.max(0, Number(raw.used)) : 0;
  const reserved = sameDay && Number.isFinite(Number(raw.reserved)) ? Math.max(0, Number(raw.reserved)) : 0;
  const limit = userDoc && userDoc.role === 'vip' ? configs.quotaLimit.vip : configs.quotaLimit.normal;
  return {
    date,
    used,
    reserved,
    remaining: Math.max(0, limit - used - reserved),
    resetAt: getNextBeijingMidnight(now)
  };
}

export function toQuotaSnapshot(quota: QuotaState): QuotaSnapshot {
  return {
    used: quota.used,
    reserved: quota.reserved,
    remaining: quota.remaining,
    resetAt: quota.resetAt
  };
}

/** 严格脱敏：仅写分类、长度、结论与命中类别，绝不写入原文片段或 openid 明文（FR-13） */
export function buildDesensitizedDigest(input: {
  text: string;
  category: string;
  hitCategories: string[];
  decision: string;
}): string {
  const len = typeof input.text === 'string' ? input.text.trim().length : 0;
  const hits = input.hitCategories.length > 0 ? input.hitCategories.join('、') : '无';
  return `【脱敏摘要】分类=${input.category}；字数=${len}；结论=${input.decision}；命中类别=${hits}`;
}

/** 人工复核入队专用强脱敏轮廓：逐字遮蔽，不保留任何连续原文片段，供台账按摘要登记 */
export function buildRedactedExcerpt(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  return raw.trim().slice(0, 60).replace(/[\u4e00-\u9fa5A-Za-z0-9]/g, (ch, offset: number) =>
    offset % 5 === 0 ? ch : '*'
  );
}

/** 审计日志仅写白名单字段，自然日保留期由 configs.auditLogRetainDays 决定（建议值待评审报备） */
export async function writeAuditLog(db: any, input: AuditLogInput): Promise<void> {
  const now = input.now ?? Date.now();
  const log = {
    taskId: input.taskId,
    openidHash: input.openidHash,
    desensitizedDigest: input.desensitizedDigest,
    hitCategories: [...input.hitCategories],
    decision: input.decision,
    expireAt: now + input.retainDays * 24 * 3600 * 1000,
    createdAt: now
  };
  await db.collection(COLLECTIONS.AUDIT_LOGS).add({ data: log });
}

/** 分段预算竞速：超时返回 timedOut，不抛出敏感原文或内部异常细节 */
export async function raceWithTimeout<T>(
  task: Promise<T>,
  budgetMs: number,
  stage: string
): Promise<{ timedOut: boolean; value?: T; stage: string }> {
  let timer: any = null;
  const timeout = new Promise<{ timedOut: boolean; value?: T; stage: string }>(resolve => {
    timer = setTimeout(() => resolve({ timedOut: true, stage }), budgetMs);
  });
  task.catch(() => undefined);
  try {
    return await Promise.race([
      task.then(value => ({ timedOut: false, value, stage })),
      timeout
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** 公开内容入库白名单：不含 nickname 与关系标签；authorOpenid 仅后端标签注入使用 */
export function buildApprovedContentRecord(task: any, now: number): Record<string, any> {
  const candidate: Record<string, any> = {
    _id: task._id,
    seedId: 'usr_' + task._id,
    taskId: task._id,
    category: task.category,
    text: task.text,
    isSeed: false,
    auditStatus: 'approved',
    status: 'normal',
    authorOpenid: task.openid,
    likeCount: 0,
    shareCount: 0,
    createdAt: now,
    source: '用户发布'
  };
  const record: Record<string, any> = {};
  for (const key of CONTENT_FIELD_WHITELIST) {
    record[key] = candidate[key];
  }
  return record;
}

/**
 * 终态事务 CAS 收敛：单据状态 + 额度变更 + 公开内容写入 + 脱敏日志原子完成。
 * 任何状态已被 worker/sweeper/管理员推进的单据都会被 CAS 拒绝，不重复扣减额度。
 */
export async function finalizeAuditTask(input: FinalizeInput): Promise<FinalizeResult> {
  const now = input.now ?? Date.now();
  const hitCategories = input.hitCategories || [];
  const result = await input.db.runTransaction(async (tx: any) => {
    const taskRes = await tx.collection(COLLECTIONS.AUDIT_TASKS).doc(input.taskId).get();
    const task = taskRes.data;
    if (!task || !input.fromStatuses.includes(task.status as AuditStatus)) {
      return { finalized: false, taskId: input.taskId };
    }
    if (typeof input.deadlineBefore === 'number' && Number(task.deadlineAt) > input.deadlineBefore) {
      return { finalized: false, taskId: input.taskId };
    }

    const userRes = await tx.collection(COLLECTIONS.USERS).doc(task.openid).get().catch(() => ({ data: null }));
    const userDoc = userRes && userRes.data ? userRes.data : null;
    const quota = getQuotaState(userDoc, input.configs, now);
    let used = quota.used;
    let reserved = quota.reserved;
    if (!userDoc) {
      await tx.collection(COLLECTIONS.USERS).add({
        data: { _id: task.openid, role: 'normal', quota: { date: quota.date, used: 0, reserved: 0 } }
      });
    }

    if (input.decision === 'APPROVED' || input.decision === 'REJECTED') {
      reserved = Math.max(0, reserved - 1);
      used += 1;
    } else if (input.decision === 'TIMEOUT') {
      reserved = Math.max(0, reserved - 1);
    }
    const newQuota = { date: quota.date, used, reserved };
    await tx.collection(COLLECTIONS.USERS).doc(task.openid).update({ data: { quota: newQuota } });

    const trail: TrailEntry[] = Array.isArray(task.trail) ? task.trail.slice(-(MAX_TRAIL_ENTRIES - 1)) : [];
    trail.push(input.trailEntry);
    const taskUpdate: Record<string, any> = {
      status: input.decision,
      text: '',
      updatedAt: now,
      trail
    };
    if (input.rejectCategory && input.rejectCategory.length > 0) {
      taskUpdate.rejectCategory = [...input.rejectCategory];
    }
    if (input.categoryLabels && input.categoryLabels.length > 0) {
      taskUpdate.categoryLabels = [...input.categoryLabels];
    }
    if (input.reasonCode) taskUpdate.reasonCode = input.reasonCode;
    let contentId: string | undefined;
    if (input.decision === 'APPROVED') {
      const content = buildApprovedContentRecord(task, now);
      await tx.collection(COLLECTIONS.CONTENTS).add({ data: content });
      contentId = content._id;
      taskUpdate.contentId = contentId;
    }
    const limit = userDoc && userDoc.role === 'vip'
      ? input.configs.quotaLimit.vip : input.configs.quotaLimit.normal;
    if (input.decision === 'MANUAL_REVIEW' && input.manualReviewEnabled !== false) {
      taskUpdate.manualReview = {
        queueStatus: 'PENDING_BOSS_DECISION',
        ledgerName: '《人生一次》人工复核台账',
        mention: '@老板',
        desensitizedDigest: input.desensitizedDigest,
        redactedExcerpt: buildRedactedExcerpt(task.text),
        hitCategories: [...hitCategories],
        enqueuedAt: now,
        timeoutExempt: true,
        note: '云端联调确认腾讯文档台账写入方式，本单据仅登记脱敏入队结构'
      };
    }
    await tx.collection(COLLECTIONS.AUDIT_TASKS).doc(input.taskId).update({ data: taskUpdate });

    await tx.collection(COLLECTIONS.AUDIT_LOGS).add({
      data: {
        taskId: input.taskId,
        openidHash: hashOpenid(task.openid),
        desensitizedDigest: input.desensitizedDigest,
        hitCategories: [...hitCategories],
        decision: input.decision,
        expireAt: now + input.configs.auditLogRetainDays * 24 * 3600 * 1000,
        createdAt: now
      }
    });
    return {
      finalized: true,
      taskId: input.taskId,
      status: input.decision,
      quota: {
        used,
        reserved,
        remaining: Math.max(0, limit - used - reserved),
        resetAt: getNextBeijingMidnight(now)
      },
      contentId
    };
  });
  return result as FinalizeResult;
}
