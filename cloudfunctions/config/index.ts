/**
 * 《人生一次》配置云函数：config.get / config.set（§3.1、§3.2）
 * get 面向前端下发开关与额度；set 仅允许 configs.adminOpenids 已登记的管理员调用。
 * 未配置管理员名单时一律拒绝，遵循最小权限；禁止通过 set 修改 adminOpenids。
 */
import {
  ApiResult,
  COLLECTIONS,
  DEFAULT_CONFIGS,
  DefaultConfigs,
  ERROR_CODES,
  ERROR_MESSAGES,
  PENDING_REVIEW_CONFIG_KEYS,
  fail,
  getSdk,
  isNonEmptyString,
  makeRequestId,
  ok
} from './lib/common';

const cloud = getSdk();
const db = cloud.database();

const CONFIG_KEYS = Object.keys(DEFAULT_CONFIGS) as (keyof DefaultConfigs)[];
const ALLOWED_KEYS = new Set<string>(CONFIG_KEYS);

async function readConfigMap(): Promise<Record<string, any>> {
  const res = await db.collection(COLLECTIONS.CONFIGS).limit(100).get();
  const map: Record<string, any> = {};
  for (const doc of (res.data || []) as any[]) {
    if (typeof doc?.key === 'string' && Object.prototype.hasOwnProperty.call(doc, 'value')) {
      map[doc.key] = doc.value;
    }
  }
  return map;
}

/** 管理员名单只从云端 configs.adminOpenids 读取；未配置或读取异常一律拒绝 */
async function isAdmin(openid: string): Promise<boolean> {
  try {
    const map = await readConfigMap();
    const admins = map.adminOpenids;
    return Array.isArray(admins) && admins.every((item: unknown) => typeof item === 'string') && admins.includes(openid);
  } catch (_err) {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isValidQuotaLimit(value: unknown): boolean {
  return isPlainObject(value)
    && isValidInteger(value.normal, 1, 1000)
    && isValidInteger(value.vip, 1, 1000)
    && value.vip >= value.normal;
}

function isValidUpdateNotice(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.updateType !== 'none' && value.updateType !== 'feature' && value.updateType !== 'fix') return false;
  if (!Array.isArray(value.highlights) || value.highlights.length > 10) return false;
  return value.highlights.every((item: unknown) => isNonEmptyString(item, 100));
}

function isValidConfigValue(key: keyof DefaultConfigs, value: unknown): boolean {
  switch (key) {
    case 'commentEnabled':
    case 'manualReviewEnabled':
      return typeof value === 'boolean';
    case 'maxInFlight':
      return isValidInteger(value, 1, 20);
    case 'auditLogRetainDays':
      return isValidInteger(value, 1, 365);
    case 'quotaLimit':
      return isValidQuotaLimit(value);
    case 'updateNotice':
      return isValidUpdateNotice(value);
    default:
      return false;
  }
}

async function handleGet(requestId: string): Promise<ApiResult> {
  let map: Record<string, any> = {};
  try {
    map = await readConfigMap();
  } catch (_err) {
    // 云端配置读取失败时回落默认值，不阻断浏览
    map = {};
  }

  const data: DefaultConfigs & { pendingReviewKeys: readonly string[] } = {
    commentEnabled: typeof map.commentEnabled === 'boolean' ? map.commentEnabled : DEFAULT_CONFIGS.commentEnabled,
    manualReviewEnabled: typeof map.manualReviewEnabled === 'boolean'
      ? map.manualReviewEnabled
      : DEFAULT_CONFIGS.manualReviewEnabled,
    maxInFlight: isValidInteger(map.maxInFlight, 1, 20) ? map.maxInFlight : DEFAULT_CONFIGS.maxInFlight,
    quotaLimit: isValidQuotaLimit(map.quotaLimit) ? map.quotaLimit : DEFAULT_CONFIGS.quotaLimit,
    updateNotice: isValidUpdateNotice(map.updateNotice) ? map.updateNotice : DEFAULT_CONFIGS.updateNotice,
    auditLogRetainDays: isValidInteger(map.auditLogRetainDays, 1, 365)
      ? map.auditLogRetainDays
      : DEFAULT_CONFIGS.auditLogRetainDays,
    // maxInFlight / updateNotice / auditLogRetainDays 为建议值，待研发评审报备
    pendingReviewKeys: PENDING_REVIEW_CONFIG_KEYS
  };
  return ok(data, requestId);
}

async function writeConfig(key: string, value: unknown, openid: string): Promise<void> {
  const existing = await db.collection(COLLECTIONS.CONFIGS).where({ key }).limit(1).get();
  const updatedAt = Date.now();
  if (existing.data.length > 0) {
    await db.collection(COLLECTIONS.CONFIGS).doc(existing.data[0]._id).update({
      data: { value, updatedBy: openid, updatedAt }
    });
  } else {
    await db.collection(COLLECTIONS.CONFIGS).add({
      data: { key, value, updatedBy: openid, updatedAt }
    });
  }
}

async function handleSet(event: any, openid: string, requestId: string): Promise<ApiResult> {
  if (!(await isAdmin(openid))) {
    return fail(ERROR_CODES.FORBIDDEN, ERROR_MESSAGES.FORBIDDEN, requestId);
  }

  let updates: Record<string, unknown>;
  if (event?.key !== undefined) {
    if (typeof event.key !== 'string' || !ALLOWED_KEYS.has(event.key)) {
      return fail(ERROR_CODES.INVALID_CONFIG_KEY, ERROR_MESSAGES.INVALID_CONFIG_KEY, requestId);
    }
    updates = { [event.key]: event.value };
  } else if (isPlainObject(event?.updates)) {
    updates = event.updates;
    const keys = Object.keys(updates);
    if (keys.length === 0 || keys.some(key => !ALLOWED_KEYS.has(key))) {
      return fail(ERROR_CODES.INVALID_CONFIG_KEY, ERROR_MESSAGES.INVALID_CONFIG_KEY, requestId);
    }
  } else {
    return fail(ERROR_CODES.INVALID_CONFIG_KEY, ERROR_MESSAGES.INVALID_CONFIG_KEY, requestId);
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!isValidConfigValue(key as keyof DefaultConfigs, value)) {
      return fail(ERROR_CODES.INVALID_CONFIG_VALUE, ERROR_MESSAGES.INVALID_CONFIG_VALUE, requestId);
    }
  }

  const updatedKeys: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    await writeConfig(key, value, openid);
    updatedKeys.push(key);
  }
  return ok({ updated: updatedKeys }, requestId);
}

export const main = async (event: any): Promise<ApiResult> => {
  const requestId = makeRequestId();
  try {
    const action = typeof event?.action === 'string' ? event.action.trim() : '';
    if (action === 'get') {
      return handleGet(requestId);
    }
    if (action === 'set') {
      const { OPENID } = cloud.getWXContext();
      if (!OPENID) {
        return fail(ERROR_CODES.UNAUTHORIZED, ERROR_MESSAGES.UNAUTHORIZED, requestId);
      }
      return handleSet(event, OPENID, requestId);
    }
    return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
  } catch (_err) {
    // 严禁打印用户标识与敏感原文；仅返回通用中文失败提示
    return fail(ERROR_CODES.SYSTEM_ERROR, ERROR_MESSAGES.SYSTEM_ERROR, requestId);
  }
};
