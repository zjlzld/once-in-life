declare function require(id: string): any;

export const COLLECTIONS = {
  CONTENTS: 'contents',
  LIKES: 'likes',
  SHARES: 'shares',
  REPORTS: 'reports',
  CONFIGS: 'configs'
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
