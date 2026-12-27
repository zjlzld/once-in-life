/**
 * 《人生一次》示例内容增量合入云函数：seedImport.merge / seedImport.validate（§3.3、FR-15~16、D-021）
 * 严格 insert-if-absent：先查 seedId 跳过，再 add，唯一索引兜底；严禁 upsert/update/remove。
 * 默认读取随函数打包的 seeds/ 两份示例包，也支持 event.items 传入增量包。
 */
declare function require(id: string): any;

import {
  COLLECTIONS,
  ERROR_CODES,
  ERROR_MESSAGES,
  fail,
  getSdk,
  isNonEmptyString,
  makeRequestId,
  ok
} from './lib/common';
import { detectSensitiveCategories } from './lib/sensitive';

const cloud = getSdk();
const db = cloud.database();

const BUNDLED_PACKS: Record<string, string> = {
  seed_a_emotional: './seeds/seed_a_emotional.json',
  seed_b_once_in_life: './seeds/seed_b_once_in_life.json'
};
const DEFAULT_PACKS = Object.keys(BUNDLED_PACKS);
const MAX_BATCH_SIZE = 50;
const VALID_CATEGORIES = ['emotional', 'onceInLife'] as const;

interface SeedIssue {
  index: number;
  seedId: string;
  reason: string;
}

interface MappedSeed {
  seedId: string;
  category: 'emotional' | 'onceInLife';
  text: string;
  isSeed: true;
  auditStatus: 'approved';
  status: 'normal';
  likeCount: number;
  shareCount: number;
  source: string;
  createdAt: number;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadItems(event: any): { items: any[]; error?: string } {
  if (Array.isArray(event?.items)) {
    return { items: event.items };
  }
  const packs = event?.packages ?? event?.files ?? DEFAULT_PACKS;
  const names: string[] = packs === 'all' ? DEFAULT_PACKS : (Array.isArray(packs) ? packs : [packs]);
  if (names.length === 0 || names.some(name => typeof name !== 'string' || !BUNDLED_PACKS[name])) {
    return { items: [], error: ERROR_MESSAGES.INVALID_SEED_PACKAGE };
  }
  const items: any[] = [];
  for (const name of names) {
    const data = require(BUNDLED_PACKS[name]);
    if (!Array.isArray(data)) {
      return { items: [], error: ERROR_MESSAGES.INVALID_SEED_PACKAGE };
    }
    items.push(...data);
  }
  return { items };
}

/** 校验并映射；任一规则不满足即汇总失败原因，不中断整批 */
function validateAndMap(raw: any, index: number, seen: Set<string>): { doc?: MappedSeed; issue?: SeedIssue } {
  const seedId = isPlainObject(raw) && typeof raw.seedId === 'string' ? raw.seedId.trim() : '';
  const issue = (reason: string): { issue: SeedIssue } => ({ issue: { index, seedId, reason } });
  if (!isPlainObject(raw)) return issue('条目格式无效');
  if (!isNonEmptyString(raw.seedId, 64) || !/^seed_[A-Za-z0-9_-]+$/.test(raw.seedId.trim())) {
    return issue('seedId 格式无效');
  }
  if (seen.has(raw.seedId.trim())) return issue('批次内 seedId 重复');
  if (raw.category !== 'emotional' && raw.category !== 'onceInLife') return issue('分类枚举无效');
  if (!isNonEmptyString(raw.text, 500)) return issue('正文无效或超长');
  if (raw.isSeed !== true) return issue('示例标记无效');
  if (raw.auditResult !== '通过') return issue('抽检放行结论无效');
  if (raw.source !== undefined && !isNonEmptyString(raw.source, 50)) return issue('来源标记无效');

  // 防御性规则预检：命中五类涉敏则拒绝入库，仅回传类别、不回传原文（D-033）
  const hits = detectSensitiveCategories(raw.text);
  if (hits.length > 0) {
    return issue(`正文命中涉敏类别：${hits.map(item => item.label).join('、')}`);
  }

  seen.add(raw.seedId.trim());
  // 不写 authorOpenid、nickname 与关系标签；统计隔离快照 isSeed=true
  return {
    doc: {
      seedId: raw.seedId.trim(),
      category: raw.category,
      text: raw.text.trim(),
      isSeed: true,
      auditStatus: 'approved',
      status: 'normal',
      likeCount: 0,
      shareCount: 0,
      source: isNonEmptyString(raw.source, 50) ? raw.source.trim() : 'AI原创',
      createdAt: Date.now()
    }
  };
}

function isDuplicateKeyError(err: any): boolean {
  const code = err?.code;
  const message = String(err?.message || err || '');
  return code === 'DUPLICATE_KEY'
    || code === -502005
    || /duplicate\s*key|E11000|already exists|唯一索引|重复键/i.test(message);
}

function getBatchSize(event: any): number {
  const size = event?.batchSize;
  if (size === undefined || size === null) return MAX_BATCH_SIZE;
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > MAX_BATCH_SIZE) {
    return MAX_BATCH_SIZE;
  }
  return size;
}

/** 仅校验不写库 */
async function handleValidate(event: any, requestId: any): Promise<any> {
  const loaded = loadItems(event);
  if (loaded.error) return fail(ERROR_CODES.INVALID_SEED_PACKAGE, loaded.error, requestId);

  const seen = new Set<string>();
  const issues: SeedIssue[] = [];
  let valid = 0;
  for (let i = 0; i < loaded.items.length; i++) {
    const result = validateAndMap(loaded.items[i], i, seen);
    if (result.doc) valid += 1;
    else if (result.issue) issues.push(result.issue);
  }
  return ok({ total: loaded.items.length, valid, invalid: issues.length, issues }, requestId);
}

/** insert-if-absent 合入：每批 ≤50 条，失败项汇总不中断整批 */
async function handleMerge(event: any, requestId: string): Promise<any> {
  const context = cloud.getWXContext();
  if (context?.SOURCE === 'wx_client' || context?.SOURCE === 'wx_devtools') {
    return fail(ERROR_CODES.FORBIDDEN, '仅支持服务端调用示例内容合入', requestId);
  }

  const loaded = loadItems(event);
  if (loaded.error) return fail(ERROR_CODES.INVALID_SEED_PACKAGE, loaded.error, requestId);

  const seen = new Set<string>();
  const docs: MappedSeed[] = [];
  const failures: SeedIssue[] = [];
  for (let i = 0; i < loaded.items.length; i++) {
    const result = validateAndMap(loaded.items[i], i, seen);
    if (result.doc) docs.push(result.doc);
    else if (result.issue) failures.push(result.issue);
  }

  let inserted = 0;
  let skipped = 0;
  const batchSize = getBatchSize(event);
  for (let start = 0; start < docs.length; start += batchSize) {
    const batch = docs.slice(start, start + batchSize);
    for (const doc of batch) {
      try {
        const existing = await db.collection(COLLECTIONS.CONTENTS).where({ seedId: doc.seedId }).limit(1).get();
        if (existing.data.length > 0) {
          skipped += 1;
          continue;
        }
        await db.collection(COLLECTIONS.CONTENTS).add({ data: doc });
        inserted += 1;
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          // 唯一索引兜底命中视为已存在，不计入失败
          skipped += 1;
        } else {
          failures.push({ index: -1, seedId: doc.seedId, reason: '写入失败' });
        }
      }
    }
  }

  return ok({ inserted, skipped, failed: failures.length, failures }, requestId);
}

export const main = async (event: any): Promise<any> => {
  const requestId = makeRequestId();
  try {
    const action = typeof event?.action === 'string' ? event.action.trim() : '';
    if (action === 'validate') return handleValidate(event, requestId);
    if (action === 'merge') return handleMerge(event, requestId);
    return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
  } catch (_err) {
    // 严禁打印正文与用户标识；仅返回通用中文失败提示
    return fail(ERROR_CODES.SYSTEM_ERROR, ERROR_MESSAGES.SYSTEM_ERROR, requestId);
  }
};
