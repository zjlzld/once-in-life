/**
 * 《人生一次》公开内容流云函数：contentFeed.list / contentFeed.detail（§3.1、FR-01~04、FR-15、FR-24~27）
 * 公开响应采用字段白名单，禁带 authorOpenid 明文；contents 集合永不存 nickname、永不预存关系标签。
 * 分级关系标签由本函数在响应阶段按 cloud.getWXContext().OPENID 实时计算并注入，不写缓存。
 */
import {
  ApiResult,
  COLLECTIONS,
  ERROR_CODES,
  ERROR_MESSAGES,
  fail,
  getSdk,
  isNonEmptyString,
  makeRequestId,
  ok
} from './lib/common';
import { injectRelationTags, TaggableContent } from './lib/relationTags';

const VALID_CATEGORIES = ['emotional', 'onceInLife'] as const;
const MAX_PAGE_SIZE = 20;

/** 公开卡片字段白名单：不读取也不下发 authorOpenid、nickname；relationTag 按 viewer 实时注入 */
export interface PublicContent {
  _id: string;
  contentId: string;
  category: string;
  text: string;
  isSeed: boolean;
  likeCount: number;
  shareCount: number;
  createdAt: number;
  relationTag?: string;
}

export interface ContentFeedDeps {
  db: any;
  getViewerOpenid: () => string;
}

function isEnabledCategory(value: unknown): value is 'emotional' | 'onceInLife' {
  return (VALID_CATEGORIES as readonly string[]).includes(String(value));
}

function toPublicContent(doc: any): PublicContent | null {
  if (!doc || typeof doc._id !== 'string') return null;
  return {
    _id: doc._id,
    contentId: doc._id,
    category: doc.category,
    text: doc.text,
    isSeed: Boolean(doc.isSeed),
    likeCount: Number(doc.likeCount || 0),
    shareCount: Number(doc.shareCount || 0),
    createdAt: Number(doc.createdAt || 0)
  };
}

/** 仅将实时计算出的标签注入白名单卡片；无标签时不返回该字段 */
async function applyViewerTags(
  db: any,
  viewerOpenid: string,
  docs: any[],
  items: PublicContent[]
): Promise<PublicContent[]> {
  const taggable: TaggableContent[] = docs.map((doc) => ({
    _id: doc._id,
    category: doc.category,
    isSeed: Boolean(doc.isSeed),
    authorOpenid: doc.authorOpenid
  }));
  const tags = await injectRelationTags(db, viewerOpenid, taggable);
  return items.map((item) => {
    const tag = tags.get(item._id);
    return tag ? { ...item, relationTag: tag } : item;
  });
}

export function createContentFeedService(deps: ContentFeedDeps) {
  const db = deps.db;

  async function handleList(event: any, requestId: string): Promise<ApiResult> {
    const rawCategory = event?.category;
    const category = rawCategory === undefined || rawCategory === null || rawCategory === ''
      ? 'emotional'
      : rawCategory;
    if (!isEnabledCategory(category)) {
      return fail(ERROR_CODES.INVALID_CATEGORY, ERROR_MESSAGES.INVALID_CATEGORY, requestId);
    }

    const rawPageSize = event?.pageSize;
    const pageSize = rawPageSize === undefined || rawPageSize === null ? MAX_PAGE_SIZE : rawPageSize;
    if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      return fail(ERROR_CODES.INVALID_PAGE_SIZE, ERROR_MESSAGES.INVALID_PAGE_SIZE, requestId);
    }

    const rawOffset = event?.offset;
    const offset = rawOffset === undefined || rawOffset === null ? 0 : rawOffset;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      return fail(ERROR_CODES.INVALID_OFFSET, ERROR_MESSAGES.INVALID_OFFSET, requestId);
    }

    const res = await db.collection(COLLECTIONS.CONTENTS)
      .where({ category, status: 'normal', auditStatus: 'approved' })
      .orderBy('createdAt', 'desc')
      .skip(offset)
      .limit(pageSize)
      .get();

    const docs = ((res.data || []) as any[]).filter((doc) => doc && typeof doc._id === 'string');
    const items = docs
      .map(toPublicContent)
      .filter((item: PublicContent | null): item is PublicContent => item !== null);
    const tagged = await applyViewerTags(db, String(deps.getViewerOpenid() || ''), docs, items);

    return ok({
      items: tagged,
      category,
      pageSize,
      offset,
      hasMore: tagged.length === pageSize
    }, requestId);
  }

  async function handleDetail(event: any, requestId: string): Promise<ApiResult> {
    const contentId = typeof event?.contentId === 'string' ? event.contentId.trim() : '';
    if (!isNonEmptyString(contentId, 128) || !/^[A-Za-z0-9_-]+$/.test(contentId)) {
      return fail(ERROR_CODES.INVALID_CONTENT_ID, ERROR_MESSAGES.INVALID_CONTENT_ID, requestId);
    }

    let doc: any = null;
    try {
      const res = await db.collection(COLLECTIONS.CONTENTS).doc(contentId).get();
      doc = res.data;
    } catch (_err) {
      doc = null;
    }
    if (!doc || doc.status !== 'normal' || doc.auditStatus !== 'approved') {
      return fail(ERROR_CODES.CONTENT_UNAVAILABLE, ERROR_MESSAGES.CONTENT_UNAVAILABLE, requestId);
    }

    const item = toPublicContent(doc);
    if (!item) return fail(ERROR_CODES.CONTENT_UNAVAILABLE, ERROR_MESSAGES.CONTENT_UNAVAILABLE, requestId);
    const tagged = await applyViewerTags(db, String(deps.getViewerOpenid() || ''), [doc], [item]);
    return ok({ item: tagged[0] }, requestId);
  }

  return {
    main: async (event: any): Promise<ApiResult> => {
      const requestId = makeRequestId();
      try {
        const action = typeof event?.action === 'string' ? event.action.trim() : '';
        if (action === 'list') return handleList(event, requestId);
        if (action === 'detail') return handleDetail(event, requestId);
        return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
      } catch (_err) {
        // 严禁打印用户标识与正文原文；仅返回通用中文失败提示
        return fail(ERROR_CODES.SYSTEM_ERROR, ERROR_MESSAGES.SYSTEM_ERROR, requestId);
      }
    }
  };
}

let cachedService: ReturnType<typeof createContentFeedService> | null = null;

function getDefaultService(): ReturnType<typeof createContentFeedService> {
  if (!cachedService) {
    const cloud = getSdk();
    cachedService = createContentFeedService({
      db: cloud.database(),
      getViewerOpenid: () => {
        try {
          return String(cloud.getWXContext().OPENID || '');
        } catch (_err) {
          return '';
        }
      }
    });
  }
  return cachedService;
}

export const main = async (event: any): Promise<ApiResult> => getDefaultService().main(event);
