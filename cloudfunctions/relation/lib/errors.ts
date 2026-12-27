/**
 * relation 云函数专属错误码与全中文文案（扩展 D1 共享错误码，不修改 shared/）。
 * 仅返回中文错误码与提示，绝不返回 openid、pairKey 或昵称原文。
 */

export const RELATION_ERROR_CODES = {
  INVALID_PAIR_CODE: 'INVALID_PAIR_CODE',
  PAIR_CODE_EXPIRED: 'PAIR_CODE_EXPIRED',
  PAIR_CODE_USED: 'PAIR_CODE_USED',
  SELF_INVITE_FORBIDDEN: 'SELF_INVITE_FORBIDDEN',
  BIND_CONFIRM_REQUIRED: 'BIND_CONFIRM_REQUIRED',
  BIND_CONSENT_REQUIRED: 'BIND_CONSENT_REQUIRED',
  NICKNAME_CONSENT_REQUIRED: 'NICKNAME_CONSENT_REQUIRED',
  INVALID_NICKNAME: 'INVALID_NICKNAME',
  NICKNAME_SENSITIVE: 'NICKNAME_SENSITIVE',
  NICKNAME_CHECK_UNAVAILABLE: 'NICKNAME_CHECK_UNAVAILABLE',
  RELATION_NOT_FOUND: 'RELATION_NOT_FOUND',
  INVALID_CONSENT_TYPE: 'INVALID_CONSENT_TYPE',
  CONSENT_NOT_GRANTED: 'CONSENT_NOT_GRANTED'
} as const;

export type RelationErrorCode = typeof RELATION_ERROR_CODES[keyof typeof RELATION_ERROR_CODES];

export const RELATION_ERROR_MESSAGES: Record<RelationErrorCode, string> = {
  INVALID_PAIR_CODE: '邀请码无效，请向对方重新获取',
  PAIR_CODE_EXPIRED: '邀请已过期，请让对方重新生成',
  PAIR_CODE_USED: '该邀请已被使用，请让对方重新生成',
  SELF_INVITE_FORBIDDEN: '不能与自己建立互认关系',
  BIND_CONFIRM_REQUIRED: '需要你主动确认后才可建立互认关系',
  BIND_CONSENT_REQUIRED: '请先勾选同意「关系建边」单独同意',
  NICKNAME_CONSENT_REQUIRED: '请先勾选同意「昵称授权」单独同意',
  INVALID_NICKNAME: '昵称不能为空且不能超过 20 个字',
  NICKNAME_SENSITIVE: '昵称未通过安全检测，请重新输入或跳过',
  NICKNAME_CHECK_UNAVAILABLE: '昵称安全检测暂不可用，请稍后重试或跳过',
  RELATION_NOT_FOUND: '未找到有效的互认关系',
  INVALID_CONSENT_TYPE: '不支持的撤回项',
  CONSENT_NOT_GRANTED: '该项授权当前未开启'
};

export function relationMessage(code: RelationErrorCode): string {
  return RELATION_ERROR_MESSAGES[code] || '操作未成功，请稍后重试';
}
