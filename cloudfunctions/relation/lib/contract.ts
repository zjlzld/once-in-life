/**
 * 关系契约与工具（D-010/D-015/D-024/FR-23~27、§3.2/§3.4）
 * pairKey 规范化为 min|max openid，配合唯一索引 uk_pairKey 防重边；
 * 所有返回给前端的标识均为不透明 relationId，绝不外泄 pairKey 或 openid 明文。
 */

declare function require(id: string): any;

export const RELATION_STATUS = {
  ACTIVE: 'active',
  UNBOUND: 'unbound'
} as const;

export type ConsentType = 'bind' | 'nickname' | 'tag';
export const CONSENT_TYPES: readonly ConsentType[] = ['bind', 'nickname', 'tag'];

export interface PrivacyConsentRecord {
  granted: boolean;
  grantedAt: number;
  revokedAt: number;
}

export interface PrivacyConsents {
  bind: PrivacyConsentRecord;
  nickname: PrivacyConsentRecord;
  tag: PrivacyConsentRecord;
}

export function makePairKey(openidA: string, openidB: string): string {
  return openidA < openidB ? openidA + '|' + openidB : openidB + '|' + openidA;
}

export function makeOpaqueRelationId(): string {
  let rand = '';
  try {
    const crypto = require('crypto');
    rand = crypto.randomBytes(8).toString('hex');
  } catch (_err) {
    rand = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  }
  return 'rel_' + Date.now().toString(36) + '_' + rand;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function makePairCode(): string {
  let out = '';
  try {
    const crypto = require('crypto');
    const bytes = crypto.randomBytes(8);
    for (let i = 0; i < 8; i += 1) {
      out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
  } catch (_err) {
    for (let i = 0; i < 8; i += 1) {
      out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
  }
  return out;
}

export function normalizeNickname(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 20);
}

export function isActiveRelation(doc: any): boolean {
  return Boolean(doc && doc.status === RELATION_STATUS.ACTIVE
    && typeof doc.aOpenid === 'string'
    && typeof doc.bOpenid === 'string');
}

export function sideConsents(doc: any, openid: string): {
  isA: boolean;
  bindConsent: boolean;
  nicknameConsent: boolean;
  tagConsent: boolean;
} {
  const isA = doc.aOpenid === openid;
  return {
    isA,
    bindConsent: Boolean(isA ? doc.aBindConsent : doc.bBindConsent),
    nicknameConsent: Boolean(isA ? doc.aNicknameConsent : doc.bNicknameConsent),
    tagConsent: Boolean(isA ? doc.aTagConsent : doc.bTagConsent)
  };
}

export function emptyPrivacyConsents(): PrivacyConsents {
  const zero = { granted: false, grantedAt: 0, revokedAt: 0 };
  return {
    bind: { ...zero },
    nickname: { ...zero },
    tag: { ...zero }
  };
}
