/**
 * 昵称主动授权安全检测适配器（FR-26a、D-016/D-024）
 *
 * 协议：保存前必须经服务端 msgSecCheck(scene=1) 检测；通过才允许写入 users.nickname。
 * 默认适配器优先调用微信云开发 openapi.security.msgSecCheck（scene=1、version=2、openid）。
 * 本地/未绑定 CloudBase 环境时 openapi 不可用，退化为本地 mock 占位实现并标注 source='mock'，
 * 需云端联调确认；任何真实接口异常一律 fail-closed，不绕过检测。
 *
 * 严禁在日志中打印昵称原文或 openid；仅返回中文错误码与提示。
 */
import { RELATION_ERROR_CODES, RelationErrorCode } from './errors';
import { detectSensitiveCategories } from './sensitive';

declare function require(id: string): any;
declare const process: any;

export interface NicknameCheckParams {
  openid: string;
  nickname: string;
  scene: 1;
}

export interface NicknameCheckResult {
  pass: boolean;
  code?: RelationErrorCode;
  message?: string;
  /** wechat=微信官方接口；mock=本地占位，待云端联调确认 */
  source: 'wechat' | 'mock';
}

export type NicknameSecCheckAdapter = (params: NicknameCheckParams) => Promise<NicknameCheckResult>;

let injectedAdapter: NicknameSecCheckAdapter | null = null;

/** 供单元测试/冒烟注入适配器，不暴露到公开响应 */
export function setNicknameSecCheckAdapter(adapter: NicknameSecCheckAdapter | null): void {
  injectedAdapter = adapter;
}

/** 本地占位：仅做五类涉敏与明显违规词初筛，不能替代微信云端检测 */
export function localMockNicknameCheck(params: NicknameCheckParams): NicknameCheckResult {
  const hits = detectSensitiveCategories(params.nickname);
  if (hits.length > 0) {
    return {
      pass: false,
      code: RELATION_ERROR_CODES.NICKNAME_SENSITIVE,
      message: '昵称包含不适宜信息，请重新输入或跳过',
      source: 'mock'
    };
  }
  if (/(?:\b(?:test|mock)\b)|违规|涉敏/.test(params.nickname)) {
    return {
      pass: false,
      code: RELATION_ERROR_CODES.NICKNAME_SENSITIVE,
      message: '昵称未通过安全检测，请重新输入或跳过',
      source: 'mock'
    };
  }
  return { pass: true, source: 'mock' };
}

function getOpenApi(): any {
  try {
    const sdk = require('wx-server-sdk');
    sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV });
    return sdk.openapi && sdk.openapi.security && sdk.openapi.security.msgSecCheck
      ? sdk.openapi.security
      : null;
  } catch (_err) {
    return null;
  }
}

/** 默认适配器：云端走 msgSecCheck(scene=1)，未绑定环境走本地 mock 占位 */
export const defaultNicknameSecCheck: NicknameSecCheckAdapter = async (params) => {
  if (injectedAdapter) return injectedAdapter(params);

  const forceMock = typeof process !== 'undefined'
    && process.env
    && process.env.RELATION_NICKNAME_SEC_CHECK === 'mock';
  const security = forceMock ? null : getOpenApi();
  if (!security) {
    return localMockNicknameCheck(params);
  }

  try {
    const res = await security.msgSecCheck({
      content: params.nickname,
      scene: 1,
      version: 2,
      openid: params.openid
    });
    const suggestion = res && res.result && res.result.suggestion;
    if (suggestion === 'pass') return { pass: true, source: 'wechat' };
    return {
      pass: false,
      code: RELATION_ERROR_CODES.NICKNAME_SENSITIVE,
      message: '昵称未通过安全检测，请重新输入或跳过',
      source: 'wechat'
    };
  } catch (_err) {
    // 真实接口异常不降级放行，避免绕过内容安全检测
    return {
      pass: false,
      code: RELATION_ERROR_CODES.NICKNAME_CHECK_UNAVAILABLE,
      message: '昵称安全检测暂不可用，请稍后重试或跳过',
      source: 'wechat'
    };
  }
};
