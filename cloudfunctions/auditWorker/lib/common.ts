/**
 * 《人生一次》云函数共享库（真相源：cloudfunctions/shared/common.ts）
 * 通过 scripts/sync-shared.mjs 同步复制到各云函数 lib/，禁止跨云函数目录相对引用。
 * 本文件保留 interaction/lib/common.ts 全部既有导出与签名，仅做向后兼容扩展。
 */

declare function require(id: string): any;

export const COLLECTIONS = {
  CONTENTS: 'contents',
  LIKES: 'likes',
  SHARES: 'shares',
  REPORTS: 'reports',
  CONFIGS: 'configs',
  USERS: 'users',
  AUDIT_TASKS: 'auditTasks',
  AUDIT_LOGS: 'auditLogs',
  WISHES: 'wishes',
  RELATIONS: 'relations',
  PAIR_CODES: 'pairCodes'
} as const;

export interface ApiResult<T = any> {
  code: number | string;
  message: string;
  data: T | null;
  requestId: string;
}

export const REPORT_REASONS = [
  { code: 'privacy', label: '涉及个人隐私或身份信息' },
  { code: 'illegal', label: '违法违规内容' },
  { code: 'ethics', label: '有违人伦或公序良俗' },
  { code: 'abuse', label: '辱骂、骚扰或恶意引战' },
  { code: 'other', label: '其他不适宜内容' }
] as const;

export type ReportReasonCode = typeof REPORT_REASONS[number]['code'];

export function makeRequestId(): string {
  return 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

export function ok<T>(data: T, requestId: string): ApiResult<T> {
  return { code: 0, message: 'ok', data, requestId };
}

export function fail<T = any>(code: string, message: string, requestId: string, data: T | null = null): ApiResult<T> {
  return { code, message, data, requestId };
}

export function isNonEmptyString(value: unknown, maxLen = 200): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLen;
}

/** 兜底脱敏与限长：五类涉敏已在入口拦截，此处防止漏网原文落库或进日志（D-033） */
export function sanitizeDetail(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .slice(0, maxLen)
    .replace(/1[3-9]\d{9}/g, '[手机号已隐去]')
    .replace(/\d{15,}/g, '[长数字已隐去]');
}

export function getSdk(): any {
  const sdk = require('wx-server-sdk');
  sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV });
  return sdk;
}

/** 统一错误码常量（云函数与前端 utils/cloud.js 共用口径） */
export const ERROR_CODES = {
  OK: 0,
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  INVALID_ACTION: 'INVALID_ACTION',
  SYSTEM_ERROR: 'SYSTEM_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR',
  CLOUD_NOT_INITIALIZED: 'CLOUD_NOT_INITIALIZED',
  INVALID_CONTENT_ID: 'INVALID_CONTENT_ID',
  INVALID_SHARE_TOKEN: 'INVALID_SHARE_TOKEN',
  INVALID_REPORT_REASON: 'INVALID_REPORT_REASON',
  INVALID_REPORT_DETAIL: 'INVALID_REPORT_DETAIL',
  SENSITIVE_DETAIL: 'SENSITIVE_DETAIL',
  CONTENT_UNAVAILABLE: 'CONTENT_UNAVAILABLE',
  REPORT_DUPLICATED: 'REPORT_DUPLICATED',
  COMMENT_DISABLED: 'COMMENT_DISABLED',
  COMMENT_NOT_IMPLEMENTED: 'COMMENT_NOT_IMPLEMENTED',
  INVALID_CONFIG_KEY: 'INVALID_CONFIG_KEY',
  INVALID_CONFIG_VALUE: 'INVALID_CONFIG_VALUE',
  INVALID_SEED_PACKAGE: 'INVALID_SEED_PACKAGE',
  INVALID_SEED_ITEM: 'INVALID_SEED_ITEM',
  INVALID_CATEGORY: 'INVALID_CATEGORY',
  INVALID_PAGE_SIZE: 'INVALID_PAGE_SIZE',
  INVALID_OFFSET: 'INVALID_OFFSET'
} as const;

/** 全中文错误文案映射，供云函数与前端统一展示 */
export const ERROR_MESSAGES: Record<string, string> = {
  UNAUTHORIZED: '请先登录后再操作',
  FORBIDDEN: '当前账号无此操作权限',
  INVALID_ACTION: '不支持的操作',
  SYSTEM_ERROR: '操作未成功，请稍后重试',
  NETWORK_ERROR: '网络异常，请稍后重试',
  CLOUD_NOT_INITIALIZED: '云服务未初始化，请稍后重试',
  INVALID_CONTENT_ID: '内容标识无效',
  INVALID_SHARE_TOKEN: '分享标识无效',
  INVALID_REPORT_REASON: '请选择举报理由',
  INVALID_REPORT_DETAIL: '补充说明不能超过 200 字',
  SENSITIVE_DETAIL: '补充说明包含涉敏信息，请删除后再提交',
  CONTENT_UNAVAILABLE: '内容已删除或下架，请刷新列表',
  REPORT_DUPLICATED: '你已举报过这条内容',
  COMMENT_DISABLED: '评论功能暂未开放',
  COMMENT_NOT_IMPLEMENTED: '评论功能尚未开放',
  INVALID_CONFIG_KEY: '配置项名称无效',
  INVALID_CONFIG_VALUE: '配置取值无效',
  INVALID_SEED_PACKAGE: '示例内容包无效',
  INVALID_SEED_ITEM: '示例内容条目无效',
  INVALID_CATEGORY: '内容分类无效',
  INVALID_PAGE_SIZE: '每页条数无效',
  INVALID_OFFSET: '分页起点无效'
};

/** 集合索引声明规格（供 CloudBase 控制台建索引与冒烟脚本核对） */
export interface IndexSpec {
  name: string;
  /** 字段名数组；顺序即联合索引顺序 */
  fields: string[];
  unique: boolean;
  /** 可选说明，标注业务来源与约束 */
  note?: string;
}

/**
 * §3.2 全部集合索引声明；其中三处 D4 遗留唯一索引明确单列：
 *   shares.shareToken、likes(contentId+openid)、reports(contentId+openid)
 * 唯一索引不得省略，事务并发去重依赖数据库唯一约束兜底（R-D4-2）。
 */
export const INDEXES: Record<string, IndexSpec[]> = {
  [COLLECTIONS.USERS]: [
    { name: '_id_', fields: ['_id'], unique: true, note: '文档 _id 即 openid（D1/§3.2）' }
  ],
  [COLLECTIONS.AUDIT_TASKS]: [
    { name: 'uk_idempotencyKey', fields: ['idempotencyKey'], unique: true, note: 'sha256(openid|category|sha256(text)|clientRequestId)（§3.4）' },
    { name: 'idx_status_createdAt', fields: ['status', 'createdAt'], unique: false, note: '在途单据统计与超时扫描' }
  ],
  [COLLECTIONS.CONTENTS]: [
    { name: 'uk_seedId', fields: ['seedId'], unique: true, note: '非种子填 "usr_"+_id；示例增量合入幂等键（FR-16）' },
    { name: 'idx_feed', fields: ['category', 'status', 'auditStatus', 'createdAt'], unique: false, note: 'contentFeed.list 过滤与倒序分页' },
    { name: 'idx_authorOpenid', fields: ['authorOpenid'], unique: false, note: '仅后端关系标签注入使用，禁止随公开响应下发' }
  ],
  [COLLECTIONS.AUDIT_LOGS]: [
    { name: '_id_', fields: ['_id'], unique: true, note: '仅脱敏摘要，定时清理（§3.2）' },
    { name: 'idx_taskId', fields: ['taskId'], unique: false },
    { name: 'idx_expireAt', fields: ['expireAt'], unique: false, note: '按 configs.auditLogRetainDays 清理' }
  ],
  [COLLECTIONS.LIKES]: [
    {
      name: 'uk_contentId_openid',
      fields: ['contentId', 'openid'],
      unique: true,
      note: 'D4 遗留三处唯一索引之一：点赞按用户去重（FR-18、R-D4-2）'
    },
    { name: 'idx_contentId', fields: ['contentId'], unique: false, note: '点赞计数' }
  ],
  [COLLECTIONS.SHARES]: [
    {
      name: 'uk_shareToken',
      fields: ['shareToken'],
      unique: true,
      note: 'D4 遗留三处唯一索引之一：同次分享幂等去重（FR-19、R-D4-2）'
    },
    { name: 'idx_contentId', fields: ['contentId'], unique: false, note: '转发计数' }
  ],
  [COLLECTIONS.REPORTS]: [
    {
      name: 'uk_contentId_openid',
      fields: ['contentId', 'openid'],
      unique: true,
      note: 'D4 遗留三处唯一索引之一：举报按用户去重（FR-20、R-D4-2）'
    },
    { name: 'idx_status_createdAt', fields: ['status', 'createdAt'], unique: false, note: '管理员处置队列' }
  ],
  [COLLECTIONS.WISHES]: [
    { name: '_id_', fields: ['_id'], unique: true, note: '提交即脱敏，不存原文与 openid 明文' },
    { name: 'idx_status_createdAt', fields: ['status', 'createdAt'], unique: false }
  ],
  [COLLECTIONS.RELATIONS]: [
    { name: 'uk_pairKey', fields: ['pairKey'], unique: true, note: '规范化 pairKey(min|max openid) 防重边' },
    { name: 'idx_aOpenid', fields: ['aOpenid'], unique: false, note: '双向查询' },
    { name: 'idx_bOpenid', fields: ['bOpenid'], unique: false, note: '双向查询' }
  ],
  [COLLECTIONS.PAIR_CODES]: [
    { name: 'uk_code', fields: ['code'], unique: true, note: '一次性配对码' },
    { name: 'idx_expiresAt', fields: ['expiresAt'], unique: false, note: '短时失效清理' }
  ],
  [COLLECTIONS.CONFIGS]: [
    { name: 'uk_key', fields: ['key'], unique: true, note: '开关、额度、更新公告与管理员名单' }
  ]
};

/** 待研发评审提出建议值后报备的配置项（PRD §12-2、D-032），不得当作已拍板结论 */
export const PENDING_REVIEW_CONFIG_KEYS = ['maxInFlight', 'updateNotice', 'auditLogRetainDays'] as const;

export interface QuotaLimit {
  normal: number;
  vip: number;
}

export interface UpdateNotice {
  updateType: 'none' | 'feature' | 'fix';
  highlights: string[];
}

export interface DefaultConfigs {
  commentEnabled: boolean;
  manualReviewEnabled: boolean;
  maxInFlight: number;
  quotaLimit: QuotaLimit;
  updateNotice: UpdateNotice;
  auditLogRetainDays: number;
}

/** 云端 configs 集合缺省值；其中 maxInFlight / updateNotice / auditLogRetainDays 均为建议值，待研发评审报备 */
export const DEFAULT_CONFIGS: DefaultConfigs = {
  commentEnabled: false,
  manualReviewEnabled: true,
  // 建议值，待研发评审报备（PRD §12-2）
  maxInFlight: 3,
  quotaLimit: { normal: 5, vip: 30 },
  // 建议值，待研发评审报备；updateType=none 时前端不展示更新弹窗
  updateNotice: { updateType: 'none', highlights: [] },
  // 建议值，待研发评审报备（PRD §3.2 建议 7~30 天）
  auditLogRetainDays: 14
};
