/**
 * 《人生一次》发布与额度状态机云函数：contentPublish.submit / pollResult（D2、§3.1、§3.4）
 * submit：幂等建单 + 事务预扣额度 + 在途并发校验 + 只触发不等待 auditWorker（≤3s 回执）。
 * pollResult：前端轮询兜底（D-031），终态原文已清空，仅返回状态/额度/拒绝类别。
 * 严禁 console/CLS 打印原文与 openid 明文（FR-13）；错误文案全中文。
 */
import {
  ApiResult,
  COLLECTIONS,
  ERROR_CODES,
  ERROR_MESSAGES,
  fail,
  getSdk,
  makeRequestId,
  ok
} from './lib/common';
import { detectSensitiveCategories, SensitiveMatch } from './lib/sensitive';
import {
  AUDIT_DEADLINE_MS,
  AuditStatus,
  D2_ERROR_CODES,
  D2_ERROR_MESSAGES,
  IN_FLIGHT_STATUSES,
  MAX_TEXT_LENGTH,
  QuotaState,
  RuntimeConfigs,
  SENSITIVE_CODE_MAP,
  VALID_CATEGORIES,
  buildDesensitizedDigest,
  getQuotaState,
  hashOpenid,
  makeIdempotencyKey,
  readRuntimeConfigs,
  sha256Hex,
  toQuotaSnapshot,
  writeAuditLog
} from './lib/auditState';
import { getAdapters } from './lib/adapters';

const cloud = getSdk();
const db = cloud.database();
const _ = db.command;

type SubmitAction = 'submit';
type PollAction = 'pollResult';

function isDuplicateKeyError(err: any): boolean {
  const code = err && (err.code || err.errCode);
  const msg = typeof err?.message === 'string' ? err.message : '';
  return code === -502005 || code === 11000 || /duplicate|already exists|唯一索引/i.test(msg);
}

function isNonEmptySafeId(value: unknown, maxLen = 128): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.trim().length <= maxLen
    && /^[A-Za-z0-9_-]+$/.test(value.trim());
}

function mapSensitiveHits(hits: SensitiveMatch[]): { rejectCategory: string[]; categoryLabels: string[] } {
  const rejectCategory: string[] = [];
  const categoryLabels: string[] = [];
  for (const hit of hits) {
    const code = SENSITIVE_CODE_MAP[hit.category];
    if (rejectCategory.indexOf(code) < 0) rejectCategory.push(code);
    if (categoryLabels.indexOf(hit.label) < 0) categoryLabels.push(hit.label);
  }
  return { rejectCategory, categoryLabels };
}

function rejectMessage(labels: string[]): string {
  return labels.length > 0
    ? `内容涉及${labels.join('、')}信息，请修改后再提交`
    : D2_ERROR_MESSAGES.CONTENT_REJECTED;
}

async function findTaskByIdempotencyKey(key: string): Promise<any | null> {
  try {
    const res = await db.collection(COLLECTIONS.AUDIT_TASKS).where({ idempotencyKey: key }).limit(1).get();
    return res.data && res.data.length > 0 ? res.data[0] : null;
  } catch (_err) {
    return null;
  }
}

async function readUserQuota(openid: string, configs: RuntimeConfigs, now: number): Promise<QuotaState> {
  try {
    const res = await db.collection(COLLECTIONS.USERS).doc(openid).get();
    return getQuotaState(res.data, configs, now);
  } catch (_err) {
    return getQuotaState(null, configs, now);
  }
}

/** 幂等键命中：返回原单据与原状态，不重复预扣、不重复触发审核 */
async function respondToExisting(
  task: any,
  openid: string,
  configs: RuntimeConfigs,
  requestId: string
): Promise<ApiResult> {
  if (task.openid !== openid) {
    return fail(ERROR_CODES.FORBIDDEN, ERROR_MESSAGES.FORBIDDEN, requestId);
  }
  const quota = toQuotaSnapshot(await readUserQuota(openid, configs, Date.now()));
  const status = task.status as AuditStatus;
  const data: Record<string, any> = { taskId: task._id, status, quota };
  if (status === 'REJECTED') {
    data.rejectCategory = task.rejectCategory || [];
    data.categoryLabels = task.categoryLabels || [];
    const labels = data.categoryLabels as string[];
    const isSensitive = (data.rejectCategory as string[]).some(code => Object.values(SENSITIVE_CODE_MAP).indexOf(code) >= 0);
    return fail(
      isSensitive ? D2_ERROR_CODES.SENSITIVE_TEXT : D2_ERROR_CODES.CONTENT_REJECTED,
      rejectMessage(labels),
      requestId,
      data
    );
  }
  if (status === 'TIMEOUT') {
    return fail(D2_ERROR_CODES.AUDIT_TIMEOUT, D2_ERROR_MESSAGES.AUDIT_TIMEOUT, requestId, data);
  }
  return ok(data, requestId);
}

/** 规则预检命中五类涉敏：违规拒绝扣减当日额度（reserved 不变、used+1），不写 contents、不存原文 */
async function handleImmediateSensitiveReject(
  input: {
    openid: string; category: string; text: string; clientRequestId: string;
    idempotencyKey: string; hits: SensitiveMatch[]; configs: RuntimeConfigs; requestId: string;
  }
): Promise<ApiResult> {
  const now = Date.now();
  const { rejectCategory, categoryLabels } = mapSensitiveHits(input.hits);
  const digest = buildDesensitizedDigest({
    text: input.text, category: input.category, hitCategories: rejectCategory,
    decision: 'REJECTED'
  });
  const outcome = await db.runTransaction(async (tx: any) => {
    const dup = await tx.collection(COLLECTIONS.AUDIT_TASKS)
      .where({ idempotencyKey: input.idempotencyKey }).limit(1).get();
    if (dup.data && dup.data.length > 0) return { duplicate: dup.data[0] };

    const userRes = await tx.collection(COLLECTIONS.USERS).doc(input.openid).get().catch(() => ({ data: null }));
    const userDoc = userRes && userRes.data ? userRes.data : null;
    const quota = getQuotaState(userDoc, input.configs, now);
    if (quota.remaining <= 0) return { quotaExceeded: true, quota };

    if (!userDoc) {
      await tx.collection(COLLECTIONS.USERS).add({
        data: { _id: input.openid, role: 'normal', quota: { date: quota.date, used: 0, reserved: 0 } }
      });
    }
    const newQuota = { date: quota.date, used: quota.used + 1, reserved: quota.reserved };
    await tx.collection(COLLECTIONS.USERS).doc(input.openid).update({ data: { quota: newQuota } });

    const taskId = 'at_' + sha256Hex(input.idempotencyKey).slice(0, 24);
    await tx.collection(COLLECTIONS.AUDIT_TASKS).add({
      data: {
        _id: taskId,
        idempotencyKey: input.idempotencyKey,
        clientRequestId: input.clientRequestId,
        openid: input.openid,
        openidHash: hashOpenid(input.openid),
        category: input.category,
        text: '',
        status: 'REJECTED',
        rejectCategory,
        categoryLabels,
        trail: [{ stage: 'submit_rule_precheck', decision: 'REJECTED', at: now, hitCategories: rejectCategory }],
        deadlineAt: now + AUDIT_DEADLINE_MS,
        createdAt: now,
        updatedAt: now,
        quotaDate: quota.date
      }
    });
    await tx.collection(COLLECTIONS.AUDIT_LOGS).add({
      data: {
        taskId,
        openidHash: hashOpenid(input.openid),
        desensitizedDigest: digest,
        hitCategories: rejectCategory,
        decision: 'REJECTED',
        expireAt: now + input.configs.auditLogRetainDays * 24 * 3600 * 1000,
        createdAt: now
      }
    });
    return { taskId, quota: { ...quota, used: newQuota.used, reserved: newQuota.reserved, remaining: Math.max(0, quota.remaining - 1) } };
  });

  if (outcome.duplicate) {
    return respondToExisting(outcome.duplicate, input.openid, input.configs, input.requestId);
  }
  if (outcome.quotaExceeded) {
    return fail(D2_ERROR_CODES.QUOTA_EXCEEDED, D2_ERROR_MESSAGES.QUOTA_EXCEEDED, input.requestId, {
      quota: toQuotaSnapshot(outcome.quota)
    });
  }
  return fail(
    D2_ERROR_CODES.SENSITIVE_TEXT,
    rejectMessage(categoryLabels),
    input.requestId,
    {
      taskId: outcome.taskId,
      status: 'REJECTED',
      quota: toQuotaSnapshot(outcome.quota),
      rejectCategory,
      categoryLabels
    }
  );
}

async function handleSubmit(event: any, openid: string, requestId: string): Promise<ApiResult> {
  const category = event?.category;
  if (typeof category !== 'string' || (VALID_CATEGORIES as readonly string[]).indexOf(category) < 0) {
    return fail(ERROR_CODES.INVALID_CATEGORY, D2_ERROR_MESSAGES.INVALID_CATEGORY, requestId);
  }
  const rawText = typeof event?.text === 'string' ? event.text.trim() : '';
  if (rawText.length < 1 || rawText.length > MAX_TEXT_LENGTH) {
    return fail(D2_ERROR_CODES.INVALID_TEXT, D2_ERROR_MESSAGES.INVALID_TEXT, requestId);
  }
  const clientRequestId = isNonEmptySafeId(event?.clientRequestId) ? event.clientRequestId.trim() : '';
  if (!clientRequestId) {
    return fail(D2_ERROR_CODES.INVALID_CLIENT_REQUEST_ID, D2_ERROR_MESSAGES.INVALID_CLIENT_REQUEST_ID, requestId);
  }

  const configs = await readRuntimeConfigs(db);
  const idempotencyKey = makeIdempotencyKey(openid, category, rawText, clientRequestId);
  const existing = await findTaskByIdempotencyKey(idempotencyKey);
  if (existing) return respondToExisting(existing, openid, configs, requestId);

  // 规则预检 ≤1s，复用 D-033 五类检测真相源；命中则直接拒绝并扣额度（FR-11）
  const hits = detectSensitiveCategories(rawText);
  if (hits.length > 0) {
    return handleImmediateSensitiveReject({
      openid, category, text: rawText, clientRequestId, idempotencyKey, hits, configs, requestId
    });
  }

  const now = Date.now();
  let outcome: any;
  try {
    outcome = await db.runTransaction(async (tx: any) => {
      const dup = await tx.collection(COLLECTIONS.AUDIT_TASKS)
        .where({ idempotencyKey }).limit(1).get();
      if (dup.data && dup.data.length > 0) return { duplicate: dup.data[0] };

      const userRes = await tx.collection(COLLECTIONS.USERS).doc(openid).get().catch(() => ({ data: null }));
      const userDoc = userRes && userRes.data ? userRes.data : null;
      const quota = getQuotaState(userDoc, configs, now);
      if (quota.remaining <= 0) return { quotaExceeded: true, quota };

      const inFlight = await tx.collection(COLLECTIONS.AUDIT_TASKS)
        .where({ openid, status: _.in([...IN_FLIGHT_STATUSES]) }).count();
      if (Number(inFlight.total) >= configs.maxInFlight) return { inFlightLimit: true, quota };

      if (!userDoc) {
        await tx.collection(COLLECTIONS.USERS).add({
          data: { _id: openid, role: 'normal', quota: { date: quota.date, used: 0, reserved: 0 } }
        });
      }
      const newQuota = { date: quota.date, used: quota.used, reserved: quota.reserved + 1 };
      await tx.collection(COLLECTIONS.USERS).doc(openid).update({ data: { quota: newQuota } });

      const taskId = 'at_' + sha256Hex(idempotencyKey).slice(0, 24);
      await tx.collection(COLLECTIONS.AUDIT_TASKS).add({
        data: {
          _id: taskId,
          idempotencyKey,
          clientRequestId,
          openid,
          openidHash: hashOpenid(openid),
          category,
          text: rawText,
          status: 'PENDING',
          trail: [{ stage: 'submit', decision: 'PENDING', at: now }],
          deadlineAt: now + AUDIT_DEADLINE_MS,
          createdAt: now,
          updatedAt: now,
          quotaDate: quota.date
        }
      });
      return {
        taskId,
        quota: { ...quota, reserved: newQuota.reserved, remaining: Math.max(0, quota.remaining - 1) }
      };
    });
  } catch (err) {
    // 唯一索引并发兜底：命中原单据不重复预扣
    if (isDuplicateKeyError(err)) {
      const raced = await findTaskByIdempotencyKey(idempotencyKey);
      if (raced) return respondToExisting(raced, openid, configs, requestId);
    }
    return fail(ERROR_CODES.SYSTEM_ERROR, D2_ERROR_MESSAGES.SYSTEM_ERROR, requestId);
  }

  if (outcome.duplicate) return respondToExisting(outcome.duplicate, openid, configs, requestId);
  if (outcome.quotaExceeded) {
    return fail(D2_ERROR_CODES.QUOTA_EXCEEDED, D2_ERROR_MESSAGES.QUOTA_EXCEEDED, requestId, {
      quota: toQuotaSnapshot(outcome.quota)
    });
  }
  if (outcome.inFlightLimit) {
    return fail(D2_ERROR_CODES.IN_FLIGHT_LIMIT, D2_ERROR_MESSAGES.IN_FLIGHT_LIMIT, requestId, {
      quota: toQuotaSnapshot(outcome.quota)
    });
  }

  // 只触发不等待：wx.cloud.callFunction 互调默认 15s，submit 须 3s 内回执
  void Promise.resolve(getAdapters().triggerWorker(outcome.taskId)).catch(() => undefined);
  return ok({
    taskId: outcome.taskId,
    status: 'PENDING',
    quota: toQuotaSnapshot(outcome.quota)
  }, requestId);
}

async function handlePollResult(event: any, openid: string, requestId: string): Promise<ApiResult> {
  const taskId = typeof event?.taskId === 'string' ? event.taskId.trim() : '';
  const clientRequestId = isNonEmptySafeId(event?.clientRequestId) ? event.clientRequestId.trim() : '';
  let task: any = null;
  if (taskId) {
    try {
      const res = await db.collection(COLLECTIONS.AUDIT_TASKS).doc(taskId).get();
      task = res.data || null;
    } catch (_err) {
      task = null;
    }
  } else if (clientRequestId) {
    const res = await db.collection(COLLECTIONS.AUDIT_TASKS)
      .where({ openid, clientRequestId }).orderBy('createdAt', 'desc').limit(1).get();
    task = res.data && res.data.length > 0 ? res.data[0] : null;
  } else {
    return fail(D2_ERROR_CODES.INVALID_TASK_ID, D2_ERROR_MESSAGES.INVALID_TASK_ID, requestId);
  }

  if (!task || task.openid !== openid) {
    return fail(ERROR_CODES.FORBIDDEN, ERROR_MESSAGES.FORBIDDEN, requestId);
  }

  const configs = await readRuntimeConfigs(db);
  const quota = toQuotaSnapshot(await readUserQuota(openid, configs, Date.now()));
  const data: Record<string, any> = {
    taskId: task._id,
    status: task.status,
    quota
  };
  if (task.status === 'REJECTED') {
    data.rejectCategory = task.rejectCategory || [];
    data.categoryLabels = task.categoryLabels || [];
  }
  if (task.status === 'APPROVED' && task.contentId) {
    data.contentId = task.contentId;
  }
  // 终态单据原文已清空；本响应仅含状态、额度与拒绝类别，绝不返回 text/openid
  return ok(data, requestId);
}

export const main = async (event: any): Promise<ApiResult> => {
  const requestId = makeRequestId();
  try {
    const context = cloud.getWXContext();
    const openid = context && context.OPENID;
    if (!openid) return fail(ERROR_CODES.UNAUTHORIZED, ERROR_MESSAGES.UNAUTHORIZED, requestId);
    const action = typeof event?.action === 'string' ? event.action.trim() : '';
    if (action === ('submit' as SubmitAction)) return handleSubmit(event, openid, requestId);
    if (action === ('pollResult' as PollAction)) return handlePollResult(event, openid, requestId);
    return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
  } catch (_err) {
    // 严禁打印原文与 openid 明文
    return fail(ERROR_CODES.SYSTEM_ERROR, D2_ERROR_MESSAGES.SYSTEM_ERROR, requestId);
  }
};
