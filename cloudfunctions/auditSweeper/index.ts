/**
 * 《人生一次》60s 总控兜底云函数：auditSweeper.sweepTimeout（定时触发，30s，仅服务端调用）
 * 扫描 deadlineAt 已过且仍在 PENDING/AUTO_AUDITING 的单据，事务 CAS 置 TIMEOUT 并回滚 reserved；
 * 跳过 MANUAL_REVIEW（FR-14，人工复核豁免 60s 自动超时）；清理过期脱敏审计日志（FR-13）。
 */
import { ApiResult, COLLECTIONS, ERROR_CODES, ERROR_MESSAGES, fail, getSdk, makeRequestId, ok } from './lib/common';
import {
  D2_ERROR_MESSAGES,
  IN_FLIGHT_STATUSES,
  buildDesensitizedDigest,
  finalizeAuditTask,
  readRuntimeConfigs
} from './lib/auditState';
import { notifyAuditResultSafely } from './lib/adapters';

const cloud = getSdk();
const db = cloud.database();
const _ = db.command;

function isClientCall(): boolean {
  const source = cloud.getWXContext()?.SOURCE;
  return source === 'wx_client' || source === 'wx_devtools';
}

async function cleanupExpiredLogs(now: number): Promise<number> {
  try {
    const res = await db.collection(COLLECTIONS.AUDIT_LOGS)
      .where({ expireAt: _.lte(now) }).limit(100).get();
    const docs = (res.data || []) as any[];
    for (const doc of docs) {
      await db.collection(COLLECTIONS.AUDIT_LOGS).doc(doc._id).remove();
    }
    return docs.length;
  } catch (_err) {
    return 0;
  }
}

async function handleSweep(requestId: string): Promise<ApiResult> {
  const now = Date.now();
  const configs = await readRuntimeConfigs(db);
  let due: any[] = [];
  try {
    const res = await db.collection(COLLECTIONS.AUDIT_TASKS)
      .where({ status: _.in([...IN_FLIGHT_STATUSES]), deadlineAt: _.lte(now) })
      .limit(100).get();
    due = (res.data || []) as any[];
  } catch (_err) {
    return fail(ERROR_CODES.SYSTEM_ERROR, D2_ERROR_MESSAGES.SYSTEM_ERROR, requestId);
  }

  let swept = 0;
  let skipped = 0;
  for (const task of due) {
    // 显式跳过 MANUAL_REVIEW，双重保险（FR-14）
    if (task.status === 'MANUAL_REVIEW' || IN_FLIGHT_STATUSES.indexOf(task.status) < 0) {
      skipped += 1;
      continue;
    }
    const digest = buildDesensitizedDigest({
      text: '',
      category: String(task.category || ''),
      hitCategories: [],
      decision: 'TIMEOUT'
    });
    const res = await finalizeAuditTask({
      db,
      configs,
      taskId: task._id,
      fromStatuses: IN_FLIGHT_STATUSES,
      deadlineBefore: now,
      decision: 'TIMEOUT',
      hitCategories: [],
      trailEntry: { stage: 'sweeper_timeout', decision: 'TIMEOUT', at: now },
      desensitizedDigest: digest,
      reasonCode: 'AUDIT_TIMEOUT',
      now
    });
    if (!res.finalized) {
      skipped += 1;
      continue;
    }
    await notifyAuditResultSafely(configs, {
      openid: task.openid,
      taskId: task._id,
      status: 'TIMEOUT'
    });
    swept += 1;
  }

  const cleanedLogs = await cleanupExpiredLogs(now);
  return ok({ swept, skipped, cleanedLogs }, requestId);
}

export const main = (event: any, _context?: any, callback?: (err: any, res?: any) => void): any => {
  const requestId = makeRequestId();
  let promise: Promise<ApiResult>;
  try {
    if (isClientCall()) {
      promise = Promise.resolve(fail(ERROR_CODES.FORBIDDEN, ERROR_MESSAGES.FORBIDDEN, requestId));
    } else {
      const action = typeof event?.action === 'string' && event.action.trim() ? event.action.trim() : 'sweepTimeout';
      promise = action === 'sweepTimeout'
        ? handleSweep(requestId)
        : Promise.resolve(fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId));
    }
  } catch (_err) {
    promise = Promise.resolve(fail(ERROR_CODES.SYSTEM_ERROR, D2_ERROR_MESSAGES.SYSTEM_ERROR, requestId));
  }
  if (typeof callback === 'function') {
    promise.then(
      res => callback(null, res),
      () => callback(null, fail(ERROR_CODES.SYSTEM_ERROR, D2_ERROR_MESSAGES.SYSTEM_ERROR, requestId))
    );
    return;
  }
  return promise;
};
