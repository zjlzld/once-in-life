/**
 * 关系确认与昵称主动授权弹层（FR-23~27、FR-35~36、D-015/D-016/D-024）
 * 支持：邀请/配对码确认、昵称主动授权与跳过、三类单独同意勾选与撤回入口。
 * 全中文、加载态与结果反馈；与首页单实例弹窗队列协同，不静默读取微信昵称。
 */

interface RelationEnvelope {
  ok: boolean;
  code: string | number;
  message: string;
  data: any;
}

const ERROR_TEXT: Record<string, string> = {
  CLOUD_UNAVAILABLE: '云服务未初始化，请稍后重试',
  NETWORK_ERROR: '网络异常，请稍后重试',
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
  FORBIDDEN: '当前账号无此操作权限',
  SYSTEM_ERROR: '操作未成功，请稍后重试'
};

function compareVersion(left: string, right: string): number {
  const a = String(left || '0').split('.');
  const b = String(right || '0').split('.');
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const x = Number(a[i] || 0);
    const y = Number(b[i] || 0);
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function supportsNicknameInput(): boolean {
  try {
    const info = wx.getSystemInfoSync();
    return compareVersion(String(info && info.SDKVersion || ''), '2.21.2') >= 0;
  } catch (_err) {
    return false;
  }
}

async function callRelation(action: string, payload: Record<string, any>): Promise<RelationEnvelope> {
  try {
    if (!wx.cloud) {
      return { ok: false, code: 'CLOUD_UNAVAILABLE', message: ERROR_TEXT.CLOUD_UNAVAILABLE, data: null };
    }
    const res = await wx.cloud.callFunction({ name: 'relation', data: { action, ...payload } });
    const result = (res && res.result) || {};
    const code = result.code === 0 ? 0 : String(result.code || 'SYSTEM_ERROR');
    return {
      ok: code === 0,
      code,
      message: ERROR_TEXT[String(code)] || result.message || ERROR_TEXT.SYSTEM_ERROR,
      data: result.data || null
    };
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: ERROR_TEXT.NETWORK_ERROR, data: null };
  }
}

function formatExpiry(ms: number): string {
  if (!ms) return '';
  const minutes = Math.max(1, Math.ceil((ms - Date.now()) / 60000));
  return '约 ' + minutes + ' 分钟后失效';
}

Component({
  properties: {
    visible: { type: Boolean, value: false },
    mode: { type: String, value: 'manage' },
    code: { type: String, value: '' }
  },

  data: {
    titleText: '关系互认与授权管理',
    step: 'consent',
    bindConsent: false,
    tagConsent: false,
    nicknameConsent: false,
    nicknameInput: '',
    nicknameSaved: false,
    inviteCode: '',
    inviteExpiryText: '',
    codeValidated: false,
    codeMessage: '',
    submitting: false,
    errorText: '',
    feedbackText: '',
    statusLoaded: false,
    myNickname: '',
    relationCount: 0,
    relationList: [] as Array<Record<string, any>>,
    consentSummary: [],
    revokeTarget: '',
    revokeRelationId: '',
    revokeTitle: '',
    revokeDesc: '',
    canUseNicknameInput: true,
    sdkFallbackTip: ''
  },

  observers: {
    'step, mode, revokeTitle': function (step: string, mode: string, revokeTitle: string) {
      const titles: Record<string, string> = {
        consent: mode === 'confirm' ? '确认建立互认关系' : '生成专属邀请',
        inviteResult: '邀请已生成',
        nickname: '主动授权昵称',
        revokeConfirm: revokeTitle || '确认撤回授权'
      };
      const titleText = titles[step] || '关系互认与授权管理';
      if (this.data.titleText !== titleText) this.setData({ titleText });
    },

    'visible, mode, code': function (visible: boolean, mode: string, code: string) {
      if (!visible) return;
      const canUse = supportsNicknameInput();
      const patch: Record<string, any> = {
        canUseNicknameInput: canUse,
        sdkFallbackTip: canUse ? '' : '当前微信版本较低，请手动输入昵称或跳过昵称授权',
        errorText: '',
        feedbackText: '',
        submitting: false,
        nicknameInput: '',
        nicknameSaved: false,
        codeValidated: false,
        codeMessage: '',
        inviteCode: '',
        inviteExpiryText: ''
      };
      if (mode === 'confirm') {
        patch.step = 'consent';
      } else if (mode === 'invite') {
        patch.step = 'consent';
      } else if (mode === 'nickname') {
        patch.step = 'nickname';
      } else {
        patch.step = 'manage';
      }
      this.setData(patch);
      if (mode === 'confirm' && code) (this as any).validateCode();
      if (mode === 'manage') (this as any).loadStatus();
    }
  },

  methods: {
    onStopPropagation() {},

    onClose() {
      if (this.data.submitting) return;
      this.setData({ visible: false, errorText: '', feedbackText: '' });
      this.triggerEvent('close');
    },

    onToggleConsent(e: any) {
      if (this.data.submitting) return;
      const key = e.currentTarget.dataset.key;
      if (key !== 'bindConsent' && key !== 'tagConsent' && key !== 'nicknameConsent') return;
      const patch: Record<string, any> = { [key]: !this.data[key], errorText: '' };
      this.setData(patch);
    },

    onInputNickname(e: any) {
      const value = e.detail && typeof e.detail.value === 'string' ? e.detail.value : '';
      this.setData({ nicknameInput: value.slice(0, 20), errorText: '' });
    },

    async validateCode() {
      const code = String(this.data.code || '').trim().toUpperCase();
      if (!code) {
        this.setData({ codeValidated: false, codeMessage: '邀请码为空，请重新打开分享链接' });
        return;
      }
      const res = await callRelation('pairCode', { code });
      if (!res.ok) {
        this.setData({ codeValidated: false, codeMessage: res.message });
        return;
      }
      this.setData({
        codeValidated: true,
        codeMessage: (res.data && res.data.message) || '邀请有效，请主动确认是否建立互认关系'
      });
    },

    async onGenerateInvite() {
      if (this.data.submitting) return;
      if (!this.data.bindConsent) {
        this.setData({ errorText: '请先勾选同意「关系建边」单独同意' });
        return;
      }
      this.setData({ submitting: true, errorText: '', feedbackText: '' });
      const res = await callRelation('invite', {
        bindConsent: true,
        tagConsent: this.data.tagConsent
      });
      this.setData({ submitting: false });
      if (!res.ok) {
        this.setData({ errorText: res.message });
        return;
      }
      const data = res.data || {};
      this.setData({
        step: 'inviteResult',
        inviteCode: String(data.code || ''),
        inviteExpiryText: formatExpiry(Number(data.expiresAt || 0)),
        feedbackText: '邀请已生成，对方主动授权确认后才会建立互认关系'
      });
      this.triggerEvent('invite-created', { code: data.code || '' });
    },

    onCopyCode() {
      const code = this.data.inviteCode;
      if (!code) return;
      wx.setClipboardData({
        data: code,
        success: () => this.setData({ feedbackText: '邀请码已复制，可发送给朋友' }),
        fail: () => this.setData({ feedbackText: '复制未成功，请手动记下邀请码' })
      });
    },

    async saveNickname(): Promise<boolean> {
      const nickname = String(this.data.nicknameInput || '').trim();
      if (!nickname) {
        this.setData({ errorText: '请先输入或选择昵称，也可以点击跳过' });
        return false;
      }
      if (!this.data.nicknameConsent) {
        this.setData({ errorText: '请先勾选同意「昵称授权」单独同意' });
        return false;
      }
      const res = await callRelation('saveNickname', {
        nickname,
        nicknameConsent: true
      });
      if (!res.ok) {
        this.setData({ errorText: res.message });
        return false;
      }
      this.setData({ nicknameSaved: true, errorText: '', feedbackText: '昵称已保存，可随时撤回' });
      return true;
    },

    async onSaveNickname() {
      if (this.data.submitting) return;
      this.setData({ submitting: true, errorText: '', feedbackText: '' });
      const okSaved = await (this as any).saveNickname();
      this.setData({ submitting: false });
      if (okSaved) {
        this.triggerEvent('nickname-updated');
        if (this.data.mode === 'nickname') {
          this.setData({ step: 'manage' });
          (this as any).loadStatus();
        }
      }
    },

    async onSkipNickname() {
      if (this.data.submitting) return;
      if (this.data.mode === 'confirm') {
        await (this as any).doBind();
      } else {
        this.setData({ visible: false, errorText: '', feedbackText: '' });
        this.triggerEvent('close');
      }
    },

    async onConfirmBind() {
      if (this.data.submitting) return;
      if (!this.data.bindConsent) {
        this.setData({ errorText: '请先勾选同意「关系建边」单独同意' });
        return;
      }
      if (!this.data.codeValidated) {
        await (this as any).validateCode();
        if (!this.data.codeValidated) return;
      }
      const nickname = String(this.data.nicknameInput || '').trim();
      if (nickname && this.data.nicknameConsent) {
        this.setData({ submitting: true, errorText: '', feedbackText: '' });
        const okSaved = await (this as any).saveNickname();
        if (!okSaved) {
          this.setData({ submitting: false });
          return;
        }
      }
      await (this as any).doBind();
    },

    async doBind() {
      if (this.data.submitting) return;
      this.setData({ submitting: true, errorText: '', feedbackText: '' });
      const res = await callRelation('bind', {
        code: String(this.data.code || '').trim().toUpperCase(),
        confirmBind: true,
        bindConsent: true,
        tagConsent: this.data.tagConsent
      });
      this.setData({ submitting: false });
      if (!res.ok) {
        this.setData({ errorText: res.message });
        return;
      }
      const already = Boolean(res.data && res.data.alreadyBound);
      this.setData({
        feedbackText: already ? '你们已建立互认关系，已为你刷新标签' : '互认关系已建立，已为你刷新标签'
      });
      this.triggerEvent('bind-success', { alreadyBound: already });
    },

    async loadStatus() {
      this.setData({ submitting: true, errorText: '' });
      const res = await callRelation('status', {});
      this.setData({ submitting: false });
      if (!res.ok) {
        this.setData({ errorText: res.message, statusLoaded: false });
        return;
      }
      const data = res.data || {};
      const consents = data.consents || {};
      const summary: string[] = [];
      summary.push('关系建边：' + (consents.bind && consents.bind.granted ? '已同意' : '未开启'));
      summary.push('昵称授权：' + (consents.nickname && consents.nickname.granted ? '已同意' : '未开启'));
      summary.push('标签展示：' + (consents.tag && consents.tag.granted ? '已同意' : '未开启'));
      this.setData({
        statusLoaded: true,
        myNickname: String(data.nickname || ''),
        relationList: Array.isArray(data.relations) ? data.relations : [],
        relationCount: Array.isArray(data.relations) ? data.relations.length : 0,
        consentSummary: summary
      });
    },

    onStartInvite() {
      this.setData({ step: 'consent', errorText: '', feedbackText: '', inviteCode: '', codeValidated: false });
    },

    onStartNickname() {
      this.setData({ step: 'nickname', errorText: '', feedbackText: '' });
    },

    onAskRevoke(e: any) {
      const target = String(e.currentTarget.dataset.target || '');
      const relationId = String(e.currentTarget.dataset.id || '');
      const titles: Record<string, string> = {
        nickname: '撤回昵称授权？',
        tag: '撤回标签展示同意？',
        bind: '解除全部互认关系？',
        one: '解除这段互认关系？'
      };
      const descs: Record<string, string> = {
        nickname: '撤回后清除已授权昵称，互认标签降级为「作者已互认」，不影响历史内容。',
        tag: '撤回后不再向你或他人展示相关关系标签，不影响已建立的关系。',
        bind: '解除后双方关系标签即时隐藏，并清除邀请凭据，可重新邀请确认。',
        one: '解除后双方关系标签即时隐藏，并清除邀请凭据。'
      };
      if (!titles[target]) return;
      this.setData({
        step: 'revokeConfirm',
        revokeTarget: target,
        revokeRelationId: relationId,
        revokeTitle: titles[target],
        revokeDesc: descs[target],
        errorText: ''
      });
    },

    onCancelRevoke() {
      this.setData({ step: 'manage', errorText: '' });
      (this as any).loadStatus();
    },

    async onConfirmRevoke() {
      if (this.data.submitting) return;
      const target = this.data.revokeTarget;
      this.setData({ submitting: true, errorText: '', feedbackText: '' });
      let res: RelationEnvelope;
      if (target === 'bind' || target === 'one') {
        res = await callRelation('unbind', target === 'one' ? { relationId: this.data.revokeRelationId } : {});
      } else {
        res = await callRelation('revokeConsent', { consentType: target });
      }
      this.setData({ submitting: false });
      if (!res.ok) {
        this.setData({ errorText: res.message });
        return;
      }
      this.setData({
        step: 'manage',
        feedbackText: target === 'bind' || target === 'one' ? '互认关系已解除，标签已隐藏' : '对应授权已撤回'
      });
      this.triggerEvent(target === 'bind' || target === 'one' ? 'unbind-success' : 'consent-revoked', { target });
      (this as any).loadStatus();
    }
  }
});
