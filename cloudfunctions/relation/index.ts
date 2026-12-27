/**
 * 《人生一次》关系确认云函数（前端直调，10s，统一信封 {code,message,data,requestId}）
 *
 * 入口：invite / pairCode / bind / unbind / saveNickname / revokeConsent / status
 * 合规红线（D-010/D-015/D-024/FR-23~27、FR-35~36）：
 * 1. 不采集手机号、通讯录、微信好友关系，不做概率性「可能认识」推断。
 * 2. A 生成邀请只写 pairCodes，绝不自动建边；仅 B 主动授权确认后由 bind 建立双向关系边。
 * 3. pairKey=min|max openid + 唯一索引防重边；边记录 aOpenid/bOpenid/status 与三类单独同意。
 * 4. 昵称仅来自 input type="nickname" 主动授权，保存前经 msgSecCheck(scene=1) 检测，可跳过、可撤回。
 * 5. 公开 contents 集合永不写 nickname 与关系标签；响应/日志绝不打印用户标识与昵称原文。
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
import {
  CONSENT_TYPES,
  ConsentType,
  PrivacyConsents,
  RELATION_STATUS,
  emptyPrivacyConsents,
  isActiveRelation,
  makeOpaqueRelationId,
  makePairCode,
  makePairKey,
  normalizeNickname,
  sideConsents
} from './lib/contract';
import {
  RELATION_ERROR_CODES,
  RelationErrorCode,
  relationMessage
} from './lib/errors';
import {
  NicknameSecCheckAdapter,
  defaultNicknameSecCheck
} from './lib/nicknameSecCheck';

const PAIR_CODE_TTL_MS = 10 * 60 * 1000; // 短时失效：10 分钟
const MAX_ACTIVE_CODES_PER_INVITER = 5;
const PAIR_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/;

export interface RelationDeps {
  db: any;
  getViewerOpenid: () => string;
  secCheck?: NicknameSecCheckAdapter;
  now?: () => number;
}

function relFail(code: RelationErrorCode, requestId: string): ApiResult {
  return fail(code, relationMessage(code), requestId);
}

function readPrivacyConsents(doc: any): PrivacyConsents {
  const merged = emptyPrivacyConsents();
  const raw = doc && doc.privacyConsents ? doc.privacyConsents : {};
  for (const key of CONSENT_TYPES) {
    if (raw[key] && typeof raw[key] === 'object') {
      merged[key] = {
        granted: Boolean(raw[key].granted),
        grantedAt: Number(raw[key].grantedAt || 0),
        revokedAt: Number(raw[key].revokedAt || 0)
      };
    }
  }
  return merged;
}

function consentChange(consents: PrivacyConsents, type: ConsentType, granted: boolean, now: number): void {
  const prev = consents[type];
  consents[type] = {
    granted,
    grantedAt: granted ? (prev.grantedAt || now) : prev.grantedAt,
    revokedAt: granted ? 0 : now
  };
}

async function getOrCreateUser(collection: any, openid: string, now: number): Promise<any> {
  const res = await collection.where({ _id: openid }).limit(1).get();
  if (res.data && res.data.length > 0) return res.data[0];
  const doc = {
    _id: openid,
    role: 'normal',
    nickname: '',
    nicknameConsent: false,
    privacyConsents: emptyPrivacyConsents(),
    createdAt: now,
    updatedAt: now
  };
  await collection.add({ data: doc });
  return doc;
}

/** 读取配对码并在事务/非事务集合上统一校验（不返回 inviterOpenid） */
async function readValidPairCode(
  collection: any,
  code: string,
  viewerOpenid: string,
  now: number
): Promise<{ doc: any } | { error: RelationErrorCode }> {
  if (!PAIR_CODE_PATTERN.test(code)) return { error: RELATION_ERROR_CODES.INVALID_PAIR_CODE };
  const res = await collection.where({ code }).limit(1).get();
  const doc = res.data && res.data[0];
  if (!doc || doc.revokedAt) return { error: RELATION_ERROR_CODES.INVALID_PAIR_CODE };
  if (doc.usedAt) return { error: RELATION_ERROR_CODES.PAIR_CODE_USED };
  if (Number(doc.expiresAt || 0) <= now) return { error: RELATION_ERROR_CODES.PAIR_CODE_EXPIRED };
  if (doc.inviterOpenid === viewerOpenid) return { error: RELATION_ERROR_CODES.SELF_INVITE_FORBIDDEN };
  return { doc };
}

/**
 * 可注入依赖的工厂：云端默认使用 getWXContext().OPENID；
 * 本地冒烟注入模拟 db 与 viewer，不修改源码即可覆盖全部分支。
 */
export function createRelationService(deps: RelationDeps) {
  const db = deps.db;
  const now = deps.now || (() => Date.now());
  const secCheck = deps.secCheck || defaultNicknameSecCheck;

  async function handleInvite(event: any, viewerOpenid: string, requestId: string): Promise<ApiResult> {
    if (event?.bindConsent !== true) return relFail(RELATION_ERROR_CODES.BIND_CONSENT_REQUIRED, requestId);

    const timestamp = now();
    const codes = db.collection(COLLECTIONS.PAIR_CODES);
    const active = await codes.where({ inviterOpenid: viewerOpenid, usedAt: 0, revokedAt: 0 })
      .limit(MAX_ACTIVE_CODES_PER_INVITER + 1).get();
    const usable = ((active.data || []) as any[]).filter((x) => Number(x.expiresAt || 0) > timestamp);
    if (usable.length >= MAX_ACTIVE_CODES_PER_INVITER) {
      return fail('FORBIDDEN', '邀请过于频繁，请先使用已有邀请或稍后再试', requestId);
    }

    const code = makePairCode();
    const expiresAt = timestamp + PAIR_CODE_TTL_MS;
    const tagConsent = event?.tagConsent === true;
    await codes.add({
      data: {
        code,
        inviterOpenid: viewerOpenid,
        expiresAt,
        usedAt: 0,
        revokedAt: 0,
        bindConsent: true,
        tagConsent,
        createdAt: timestamp
      }
    });

    // 记录 A 对「关系建边」与「标签展示」的单独同意；此处不写 relations，不建边
    await db.runTransaction(async (tx: any) => {
      const user = await getOrCreateUser(tx.collection(COLLECTIONS.USERS), viewerOpenid, timestamp);
      const consents = readPrivacyConsents(user);
      consentChange(consents, 'bind', true, timestamp);
      // 单独同意只增不减：本次邀请未勾选标签展示时，不静默撤回既有授权
      if (tagConsent) consentChange(consents, 'tag', true, timestamp);
      await tx.collection(COLLECTIONS.USERS).doc(user._id).update({
        data: { privacyConsents: consents, nicknameConsent: Boolean(user.nickname && user.nicknameConsent), updatedAt: timestamp }
      });
    });

    return ok({
      code,
      expiresAt,
      invitePath: '/pages/feed/feed?inviteCode=' + code,
      actionText: '分享给朋友，对方主动授权确认后才会建立互认关系'
    }, requestId);
  }

  async function handlePairCode(event: any, viewerOpenid: string, requestId: string): Promise<ApiResult> {
    const code = typeof event?.code === 'string' ? event.code.trim().toUpperCase() : '';
    const checked = await readValidPairCode(db.collection(COLLECTIONS.PAIR_CODES), code, viewerOpenid, now());
    if ('error' in checked) return relFail(checked.error, requestId);
    // 不下发 inviterOpenid、不建边
    return ok({ valid: true, expiresAt: Number(checked.doc.expiresAt), message: '邀请有效，请主动确认是否建立互认关系' }, requestId);
  }

  async function handleBind(event: any, viewerOpenid: string, requestId: string): Promise<ApiResult> {
    // B 的主动确认与关系建边单独同意缺一不可（D-015/D-024/FR-23）
    if (event?.confirmBind !== true) return relFail(RELATION_ERROR_CODES.BIND_CONFIRM_REQUIRED, requestId);
    if (event?.bindConsent !== true) return relFail(RELATION_ERROR_CODES.BIND_CONSENT_REQUIRED, requestId);

    const code = typeof event?.code === 'string' ? event.code.trim().toUpperCase() : '';
    const tagConsent = event?.tagConsent === true;
    const timestamp = now();

    const result = await db.runTransaction(async (tx: any) => {
      const checked = await readValidPairCode(tx.collection(COLLECTIONS.PAIR_CODES), code, viewerOpenid, timestamp);
      if ('error' in checked) return { error: checked.error };

      const inviter = checked.doc.inviterOpenid as string;
      const pairKey = makePairKey(inviter, viewerOpenid);
      const relCol = tx.collection(COLLECTIONS.RELATIONS);
      const existingRes = await relCol.where({ pairKey }).limit(1).get();
      const existing = existingRes.data && existingRes.data[0];

      const usersCol = tx.collection(COLLECTIONS.USERS);
      const inviterUser = await getOrCreateUser(usersCol, inviter, timestamp);
      const viewerUser = await getOrCreateUser(usersCol, viewerOpenid, timestamp);
      const inviterNicknameOk = Boolean(inviterUser.nickname && inviterUser.nicknameConsent);
      const viewerNicknameOk = Boolean(viewerUser.nickname && viewerUser.nicknameConsent);

      let relationId: string;
      let alreadyBound = false;
      let boundAt = timestamp;

      if (existing && existing.status === RELATION_STATUS.ACTIVE && existing.aBindConsent && existing.bBindConsent) {
        // 重复邀请或重复确认命中同一 pairKey，返回既有关系，不新增重边
        relationId = existing._id;
        alreadyBound = true;
        boundAt = Number(existing.updatedAt || timestamp);
      } else {
        const isInviterA = inviter < viewerOpenid;
        const aOpenid = isInviterA ? inviter : viewerOpenid;
        const bOpenid = isInviterA ? viewerOpenid : inviter;
        const aTagConsent = isInviterA ? Boolean(checked.doc.tagConsent) : tagConsent;
        const bTagConsent = isInviterA ? tagConsent : Boolean(checked.doc.tagConsent);
        const aNicknameConsent = isInviterA ? inviterNicknameOk : viewerNicknameOk;
        const bNicknameConsent = isInviterA ? viewerNicknameOk : inviterNicknameOk;
        relationId = existing && existing._id ? existing._id : makeOpaqueRelationId();

        const relationDoc = {
          _id: relationId,
          pairKey,
          aOpenid,
          bOpenid,
          status: RELATION_STATUS.ACTIVE,
          aBindConsent: true,
          bBindConsent: true,
          aTagConsent,
          bTagConsent,
          aNicknameConsent,
          bNicknameConsent,
          createdAt: existing && existing.createdAt ? Number(existing.createdAt) : timestamp,
          updatedAt: timestamp,
          unboundAt: 0
        };
        if (existing) {
          await relCol.doc(existing._id).update({ data: relationDoc });
        } else {
          await relCol.add({ data: relationDoc });
        }
      }

      await tx.collection(COLLECTIONS.PAIR_CODES).doc(checked.doc._id).update({
        data: { usedAt: timestamp, usedRelationId: relationId }
      });

      const inviterConsents = readPrivacyConsents(inviterUser);
      consentChange(inviterConsents, 'bind', true, timestamp);
      if (checked.doc.tagConsent === true) consentChange(inviterConsents, 'tag', true, timestamp);
      await usersCol.doc(inviterUser._id).update({ data: { privacyConsents: inviterConsents, updatedAt: timestamp } });

      const viewerConsents = readPrivacyConsents(viewerUser);
      consentChange(viewerConsents, 'bind', true, timestamp);
      if (tagConsent) consentChange(viewerConsents, 'tag', true, timestamp);
      await usersCol.doc(viewerUser._id).update({ data: { privacyConsents: viewerConsents, updatedAt: timestamp } });

      return { relationId, alreadyBound, boundAt };
    });

    if ('error' in result) return relFail(result.error, requestId);
    // 只返回不透明 relationId，不返回 pairKey 与任何 openid
    return ok({ bound: true, alreadyBound: result.alreadyBound, relationId: result.relationId, boundAt: result.boundAt }, requestId);
  }

  async function unbindRelations(viewerOpenid: string, relationId: string, requestId: string): Promise<ApiResult> {
    const timestamp = now();
    const result = await db.runTransaction(async (tx: any) => {
      const relCol = tx.collection(COLLECTIONS.RELATIONS);
      let docs: any[] = [];
      if (relationId) {
        const found = await relCol.where({ _id: relationId, status: RELATION_STATUS.ACTIVE }).limit(1).get();
        docs = ((found.data || []) as any[]).filter((r) => r.aOpenid === viewerOpenid || r.bOpenid === viewerOpenid);
      } else {
        const a = await relCol.where({ aOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
        const b = await relCol.where({ bOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
        const map = new Map<string, any>();
        for (const r of [...(a.data || []), ...(b.data || [])]) map.set(r._id, r);
        docs = Array.from(map.values());
      }
      if (docs.length === 0) return { count: 0 };

      const ids: string[] = [];
      for (const doc of docs) {
        await relCol.doc(doc._id).update({
          data: {
            status: RELATION_STATUS.UNBOUND,
            aBindConsent: false,
            bBindConsent: false,
            aTagConsent: false,
            bTagConsent: false,
            aNicknameConsent: false,
            bNicknameConsent: false,
            unboundAt: timestamp,
            updatedAt: timestamp
          }
        });
        ids.push(doc._id);
      }

      // 清除派生凭据：该关系关联的配对码，以及双方尚未使用的邀请码即时失效
      const codes = tx.collection(COLLECTIONS.PAIR_CODES);
      for (const id of ids) {
        await codes.where({ usedRelationId: id }).update({ data: { revokedAt: timestamp } });
      }
      const owners = new Set<string>([viewerOpenid]);
      for (const doc of docs) {
        owners.add(doc.aOpenid === viewerOpenid ? doc.bOpenid : doc.aOpenid);
      }
      for (const owner of owners) {
        await codes.where({ inviterOpenid: owner, usedAt: 0, revokedAt: 0 })
          .update({ data: { revokedAt: timestamp } });
      }

      const usersCol = tx.collection(COLLECTIONS.USERS);
      const user = await getOrCreateUser(usersCol, viewerOpenid, timestamp);
      const consents = readPrivacyConsents(user);
      consentChange(consents, 'bind', false, timestamp);
      consentChange(consents, 'tag', false, timestamp);
      await usersCol.doc(user._id).update({ data: { privacyConsents: consents, updatedAt: timestamp } });
      return { count: ids.length };
    });

    if (result.count === 0) return relFail(RELATION_ERROR_CODES.RELATION_NOT_FOUND, requestId);
    return ok({ unbound: true, count: result.count }, requestId);
  }

  async function handleSaveNickname(event: any, viewerOpenid: string, requestId: string): Promise<ApiResult> {
    if (event?.nicknameConsent !== true) return relFail(RELATION_ERROR_CODES.NICKNAME_CONSENT_REQUIRED, requestId);
    const nickname = normalizeNickname(event?.nickname);
    if (!nickname || nickname.length > 20) return relFail(RELATION_ERROR_CODES.INVALID_NICKNAME, requestId);

    const checked = await secCheck({ openid: viewerOpenid, nickname, scene: 1 });
    if (!checked.pass) {
      // 拒绝保存，不写 users；仅返回中文错误码，不打印昵称原文
      return fail(checked.code || RELATION_ERROR_CODES.NICKNAME_SENSITIVE, checked.message || relationMessage(RELATION_ERROR_CODES.NICKNAME_SENSITIVE), requestId);
    }

    const timestamp = now();
    await db.runTransaction(async (tx: any) => {
      const usersCol = tx.collection(COLLECTIONS.USERS);
      const user = await getOrCreateUser(usersCol, viewerOpenid, timestamp);
      const consents = readPrivacyConsents(user);
      consentChange(consents, 'nickname', true, timestamp);
      await usersCol.doc(user._id).update({
        data: {
          nickname,
          nicknameConsent: true,
          nicknameCheckedAt: timestamp,
          nicknameCheckSource: checked.source,
          privacyConsents: consents,
          updatedAt: timestamp
        }
      });

      const relCol = tx.collection(COLLECTIONS.RELATIONS);
      const a = await relCol.where({ aOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
      const b = await relCol.where({ bOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
      const seen = new Set<string>();
      for (const r of [...(a.data || []), ...(b.data || [])]) {
        if (seen.has(r._id)) continue;
        seen.add(r._id);
        await relCol.doc(r._id).update({
          data: r.aOpenid === viewerOpenid
            ? { aNicknameConsent: true, updatedAt: timestamp }
            : { bNicknameConsent: true, updatedAt: timestamp }
        });
      }
    });

    // 仅向昵称本人回显自己的昵称；不得随公开集合下发
    return ok({ saved: true, nickname }, requestId);
  }

  async function handleRevokeConsent(event: any, viewerOpenid: string, requestId: string): Promise<ApiResult> {
    const consentType = String(event?.consentType || '');
    if (!CONSENT_TYPES.includes(consentType as ConsentType)) {
      return relFail(RELATION_ERROR_CODES.INVALID_CONSENT_TYPE, requestId);
    }
    const timestamp = now();

    if (consentType === 'bind') {
      const res = await unbindRelations(viewerOpenid, '', requestId);
      return res.code === 0 ? ok({ revoked: true, consentType: 'bind' }, requestId) : res;
    }

    await db.runTransaction(async (tx: any) => {
      const usersCol = tx.collection(COLLECTIONS.USERS);
      const user = await getOrCreateUser(usersCol, viewerOpenid, timestamp);
      const consents = readPrivacyConsents(user);
      if (!consents[consentType as ConsentType].granted) {
        // 幂等撤回：仍保证相关派生标记被清除
      }
      consentChange(consents, consentType as ConsentType, false, timestamp);
      const userPatch: Record<string, any> = { privacyConsents: consents, updatedAt: timestamp };
      if (consentType === 'nickname') {
        userPatch.nickname = '';
        userPatch.nicknameConsent = false;
        userPatch.nicknameCheckedAt = 0;
      }
      await usersCol.doc(user._id).update({ data: userPatch });

      const relCol = tx.collection(COLLECTIONS.RELATIONS);
      const a = await relCol.where({ aOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
      const b = await relCol.where({ bOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
      const seen = new Set<string>();
      for (const r of [...(a.data || []), ...(b.data || [])]) {
        if (seen.has(r._id)) continue;
        seen.add(r._id);
        const isA = r.aOpenid === viewerOpenid;
        const patch: Record<string, any> = { updatedAt: timestamp };
        if (consentType === 'nickname') {
          patch[isA ? 'aNicknameConsent' : 'bNicknameConsent'] = false;
        } else if (consentType === 'tag') {
          patch[isA ? 'aTagConsent' : 'bTagConsent'] = false;
        }
        await relCol.doc(r._id).update({ data: patch });
      }
    });

    return ok({ revoked: true, consentType }, requestId);
  }

  async function handleStatus(viewerOpenid: string, requestId: string): Promise<ApiResult> {
    const timestamp = now();
    const usersRes = await db.collection(COLLECTIONS.USERS).where({ _id: viewerOpenid }).limit(1).get();
    const user = usersRes.data && usersRes.data[0];
    const consents = readPrivacyConsents(user);
    const relCol = db.collection(COLLECTIONS.RELATIONS);
    const a = await relCol.where({ aOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
    const b = await relCol.where({ bOpenid: viewerOpenid, status: RELATION_STATUS.ACTIVE }).get();
    const seen = new Set<string>();
    const relations: Array<Record<string, any>> = [];
    for (const r of [...(a.data || []), ...(b.data || [])]) {
      if (seen.has(r._id) || !isActiveRelation(r)) continue;
      seen.add(r._id);
      const side = sideConsents(r, viewerOpenid);
      const peer = side.isA ? r.bOpenid : r.aOpenid;
      const peerSide = sideConsents(r, peer);
      relations.push({
        relationId: r._id,
        boundAt: Number(r.updatedAt || 0),
        myBindConsent: side.bindConsent,
        myTagConsent: side.tagConsent,
        myNicknameConsent: side.nicknameConsent,
        peerTagConsent: peerSide.tagConsent,
        peerNicknameConsent: peerSide.nicknameConsent
      });
    }
    return ok({
      nickname: Boolean(user && user.nicknameConsent) ? String(user.nickname || '') : '',
      consents,
      relations,
      checkedAt: timestamp
    }, requestId);
  }

  return {
    main: async (event: any): Promise<ApiResult> => {
      const requestId = makeRequestId();
      try {
        const viewerOpenid = String(deps.getViewerOpenid() || '');
        if (!viewerOpenid) return fail(ERROR_CODES.UNAUTHORIZED, ERROR_MESSAGES.UNAUTHORIZED, requestId);

        const action = typeof event?.action === 'string' ? event.action.trim() : '';
        if (!isNonEmptyString(action, 32)) {
          return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
        }
        switch (action) {
          case 'invite': return handleInvite(event, viewerOpenid, requestId);
          case 'pairCode': return handlePairCode(event, viewerOpenid, requestId);
          case 'bind': return handleBind(event, viewerOpenid, requestId);
          case 'unbind': {
            const relationId = typeof event?.relationId === 'string' ? event.relationId.trim() : '';
            return unbindRelations(viewerOpenid, relationId, requestId);
          }
          case 'saveNickname': return handleSaveNickname(event, viewerOpenid, requestId);
          case 'revokeConsent': return handleRevokeConsent(event, viewerOpenid, requestId);
          case 'status': return handleStatus(viewerOpenid, requestId);
          default: return fail(ERROR_CODES.INVALID_ACTION, ERROR_MESSAGES.INVALID_ACTION, requestId);
        }
      } catch (_err) {
        // 严禁打印用户标识、pairKey 与昵称原文
        return fail(ERROR_CODES.SYSTEM_ERROR, ERROR_MESSAGES.SYSTEM_ERROR, requestId);
      }
    }
  };
}

let cachedService: ReturnType<typeof createRelationService> | null = null;

function getDefaultService(): ReturnType<typeof createRelationService> {
  if (!cachedService) {
    const cloud = getSdk();
    cachedService = createRelationService({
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
