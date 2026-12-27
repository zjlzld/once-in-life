/**
 * 按 viewer 实时计算分级关系标签（FR-24~27、FR-35~36、PRD §8）
 *
 * 规则：
 * - 仅「人生一次」非示例、非本人内容参与计算；
 * - viewer 与作者有效互认且双方同意标签展示、作者已授权昵称 →「互认 · <昵称>」；
 * - 作者未授权昵称，或 viewer 非互认方但作者存在至少一条有效互认关系 →「作者已互认」；
 * - 「匿名心事」、isSeed 示例、无有效关系边 → 不返回任何标签字段。
 *
 * 标签绝不写入 contents、缓存或公开导出；昵称明文仅在此响应阶段按 viewer 注入。
 */
import { COLLECTIONS } from './common';
import { detectSensitiveCategories } from './sensitive';

export const MUTUAL_TAG_PREFIX = '互认 · ';
export const NEUTRAL_TAG = '作者已互认';

export interface TaggableContent {
  _id: string;
  category: string;
  isSeed: boolean;
  authorOpenid?: string;
}

export function makePairKey(openidA: string, openidB: string): string {
  return openidA < openidB ? openidA + '|' + openidB : openidB + '|' + openidA;
}

function sideConsents(doc: any, openid: string): {
  bindConsent: boolean;
  tagConsent: boolean;
  nicknameConsent: boolean;
} {
  const isA = doc.aOpenid === openid;
  return {
    bindConsent: Boolean(isA ? doc.aBindConsent : doc.bBindConsent),
    tagConsent: Boolean(isA ? doc.aTagConsent : doc.bTagConsent),
    nicknameConsent: Boolean(isA ? doc.aNicknameConsent : doc.bNicknameConsent)
  };
}

function cleanNickname(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const nickname = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 20);
  if (!nickname || detectSensitiveCategories(nickname).length > 0) return '';
  return nickname;
}

/** 返回 contentId → tag 文本映射；仅包含应当注入标签的内容 */
export async function injectRelationTags(
  db: any,
  viewerOpenid: string,
  items: TaggableContent[]
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!viewerOpenid || !Array.isArray(items) || items.length === 0) return result;

  const candidates = items.filter((item) => item
    && item.category === 'onceInLife'
    && !item.isSeed
    && typeof item.authorOpenid === 'string'
    && item.authorOpenid.length > 0
    && item.authorOpenid !== viewerOpenid);
  if (candidates.length === 0) return result;

  const authorIds = Array.from(new Set(candidates.map((item) => item.authorOpenid as string)));
  const command = db.command || {};
  let rels: any[] = [];
  try {
    const authorCondition = typeof command.or === 'function'
      ? command.or(...authorIds.map((id: string) => command.or({ aOpenid: id }, { bOpenid: id })))
      : null;
    let query = db.collection(COLLECTIONS.RELATIONS).where({ status: 'active' });
    if (authorCondition) query = query.where(authorCondition);
    const res = await query.limit(500).get();
    rels = (res && res.data) || [];
  } catch (_err) {
    // 关系服务不可用时静默降级：不返回任何标签，不影响内容浏览（FR-27）
    return result;
  }

  let userMap = new Map<string, any>();
  try {
    const inCondition = typeof command.in === 'function'
      ? command.in(authorIds)
      : null;
    const query = inCondition
      ? db.collection(COLLECTIONS.USERS).where({ _id: inCondition }).limit(200)
      : db.collection(COLLECTIONS.USERS).limit(200);
    const res = await query.get();
    userMap = new Map((((res && res.data) || []) as any[])
      .filter((u) => u && typeof u._id === 'string')
      .map((u) => [u._id, u]));
  } catch (_err) {
    userMap = new Map();
  }

  for (const item of candidates) {
    const author = item.authorOpenid as string;
    const related = rels.filter((r) => r && (r.aOpenid === author || r.bOpenid === author)
      && r.aBindConsent && r.bBindConsent
      && sideConsents(r, author).tagConsent);
    if (related.length === 0) continue;

    const mutual = related.find((r) => makePairKey(r.aOpenid, r.bOpenid) === makePairKey(author, viewerOpenid));
    if (mutual && sideConsents(mutual, viewerOpenid).tagConsent) {
      const authorConsent = sideConsents(mutual, author).nicknameConsent;
      const user = userMap.get(author);
      const granted = user && user.nicknameConsent === true
        && (!user.privacyConsents || !user.privacyConsents.nickname || user.privacyConsents.nickname.granted !== false);
      const nickname = authorConsent && granted ? cleanNickname(user && user.nickname) : '';
      result.set(item._id, nickname ? MUTUAL_TAG_PREFIX + nickname : NEUTRAL_TAG);
    } else {
      // 第三方仅见指向作者的中性标签，不显示昵称、关系对象或关系数量
      result.set(item._id, NEUTRAL_TAG);
    }
  }

  return result;
}
