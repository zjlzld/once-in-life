/**
 * D3 发布页（FR-05/06/07/09/10~14、AC-02/AC-03/AC-04/AC-10）
 * 待联调点：
 * 1. contentPublish.submit / pollResult 遵循 §3.4 契约与统一响应信封 {code,message,data,requestId}。
 * 2. config.get 下发订阅模板与额度信息后启用订阅消息入口；D-031 订阅消息为主、轮询兜底。
 * 3. 拒绝类别码映射仅覆盖约定口径，后端实际类别字段对齐后补充，不展示任何原文。
 */
import { InteractionResult } from '../../utils/interaction';

type Category = 'emotional' | 'onceInLife';
type PublishStatus = 'editing' | 'submitting' | 'reviewing' | 'approved' | 'rejected'
  | 'timeout' | 'quotaExceeded' | 'inFlightLimit' | 'weakNetwork';

interface CloudEnvelope {
  ok: boolean;
  code: string | number;
  message: string;
  data: any;
  requestId: string;
}

interface PendingTask {
  taskId: string;
  clientRequestId: string;
  category: Category;
}

const MAX_TEXT_LENGTH = 500;
const DAILY_LIMIT = 5;
const PENDING_STORAGE_KEY = 'd3_pending_audit_task';
const MAX_POLL_ATTEMPTS = 6;

const REJECT_LABELS: Record<string, string> = {
  phone: '手机号',
  phone_number: '手机号',
  mobile: '手机号',
  real_name: '真实姓名或身份信息',
  name: '真实姓名或身份信息',
  identity: '真实姓名或身份信息',
  address: '住址',
  workplace: '单位',
  organization: '单位',
  company: '单位',
  minor: '未成年人',
  illegal: '违法违规内容',
  ethics: '有违人伦或公序良俗',
  risky: '其他不适宜内容'
};

const ERROR_TEXT: Record<string, string> = {
  CLOUD_UNAVAILABLE: '云服务未初始化，请稍后重试',
  NETWORK_ERROR: '网络异常，请稍后重试，不会重复扣减额度',
  INVALID_TEXT: '请填写 1 至 500 字的内容',
  INVALID_CATEGORY: '分类参数无效，请重新选择',
  SYSTEM_ERROR: '提交未成功，请稍后重试'
};

function toChineseMessage(code: string | number, raw?: string, fallback = '提交未成功，请稍后重试'): string {
  const mapped = ERROR_TEXT[String(code)];
  if (mapped) return mapped;
  if (raw && /[\u4e00-\u9fa5]/.test(raw)) return raw;
  return fallback;
}

/** 本地封装云函数调用，联调阶段替换为共享封装；遵循统一响应信封 {code,message,data,requestId} */
async function callCloud(name: string, action: string, payload: Record<string, any> = {}): Promise<CloudEnvelope> {
  try {
    if (!wx.cloud) {
      return { ok: false, code: 'CLOUD_UNAVAILABLE', message: ERROR_TEXT.CLOUD_UNAVAILABLE, data: null, requestId: '' };
    }
    const res = await wx.cloud.callFunction({ name, data: { action, ...payload } });
    const result = (res && res.result) || {};
    const code = result.code === 0 ? 0 : String(result.code || 'SYSTEM_ERROR');
    return {
      ok: code === 0,
      code,
      message: result.message || '',
      data: result.data || null,
      requestId: result.requestId || ''
    };
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: ERROR_TEXT.NETWORK_ERROR, data: null, requestId: '' };
  }
}

function makeClientRequestId(): string {
  return 'cr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
}

function buildRejectMessage(data: any): string {
  const categories = Array.isArray(data && data.categoryLabels)
    ? data.categoryLabels
    : (data && data.rejectCategory ? [data.rejectCategory] : []);
  const labels: string[] = [];
  for (let i = 0; i < categories.length; i += 1) {
    const raw = categories[i];
    if (typeof raw !== 'string') continue;
    const mapped = REJECT_LABELS[raw];
    if (mapped && labels.indexOf(mapped) < 0) {
      labels.push(mapped);
    } else if (/[\u4e00-\u9fa5]/.test(raw) && labels.indexOf(raw) < 0) {
      labels.push(raw);
    }
  }
  if (labels.length > 0) {
    return '内容涉及' + labels.join('、') + '信息，请修改后再提交';
  }
  return '内容涉及不适宜信息，请修改后再提交';
}

function extractQuota(data: any): { remaining: number | null; resetHint: string } {
  const quota = data && data.quota;
  let remaining = null as number | null;
  if (quota && typeof quota.remaining === 'number') {
    remaining = quota.remaining;
  } else if (typeof (data && data.quotaRemaining) === 'number') {
    remaining = data.quotaRemaining;
  }
  let resetHint = '次日 00:00 后重置，可再次提交';
  const resetAt = quota && (quota.resetAt || quota.resetTime);
  if (typeof resetAt === 'string' && /[\u4e00-\u9fa5]/.test(resetAt)) {
    resetHint = resetAt;
  } else if (typeof resetAt === 'number' && resetAt > 0) {
    const date = new Date(resetAt);
    if (!isNaN(date.getTime())) {
      const pad = (n: number) => (n < 10 ? '0' + n : String(n));
      resetHint = '将于 ' + date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ' 重置';
    }
  }
  return { remaining, resetHint };
}

Page({
  data: {
    category: 'emotional' as Category,
    text: '',
    textLength: 0,
    maxLength: MAX_TEXT_LENGTH,
    dailyLimit: DAILY_LIMIT,
    status: 'editing' as PublishStatus,
    canSubmit: false,
    quotaRemaining: null as number | null,
    quotaResetHint: '次日 00:00 后重置，可再次提交',
    feedbackText: '',
    reviewMessage: '内容已提交，审核通过后才会公开',
    rejectMessage: '',
    taskId: '',
    polling: false,
    subscribing: false,
    subscribeTemplateId: ''
  },

  clientRequestId: '',
  pollAttempts: 0,
  pendingTask: null as PendingTask | null,

  onLoad(options: any) {
    let category: Category = 'emotional';
    const fromOptions = options && options.category;
    if (fromOptions === 'emotional' || fromOptions === 'onceInLife') {
      category = fromOptions;
    } else {
      try {
        const app = getApp();
        const globalCategory = app && app.globalData && (
          app.globalData.currentCategory
          || app.globalData.browseCategory
          || app.globalData.defaultCategory
        );
        if (globalCategory === 'emotional' || globalCategory === 'onceInLife') {
          category = globalCategory;
        }
      } catch (_err) {
        // 宿主未提供 globalData 时回退默认分类
      }
    }
    this.setData({ category });
    this.syncGlobalCategory();
    this.restorePendingTask();
    this.loadConfig();
  },

  onShow() {
    // D-031 兜底：未订阅或弱网时，进入小程序轮询在途审核单据
    if (this.data.status === 'reviewing' || this.pendingTask) {
      this.pollResult(false);
    }
  },

  syncGlobalCategory() {
    try {
      const app = getApp();
      if (app && app.globalData) {
        app.globalData.currentCategory = this.data.category;
      }
    } catch (_err) {
      // 忽略
    }
  },

  toast(title: string) {
    wx.showToast({ title, icon: 'none', duration: 2000 });
  },

  async loadConfig() {
    const res = await callCloud('config', 'get');
    if (!res.ok || !res.data) return;
    const data = res.data;
    const templateId = data.subscribeTemplateId
      || (data.updateNotice && data.updateNotice.subscribeTemplateId)
      || '';
    const quota = extractQuota(data);
    this.setData({
      subscribeTemplateId: typeof templateId === 'string' ? templateId : '',
      quotaRemaining: quota.remaining
    });
  },

  savePendingTask() {
    if (!this.data.taskId && !this.clientRequestId) return;
    const task: PendingTask = {
      taskId: this.data.taskId || '',
      clientRequestId: this.clientRequestId,
      category: this.data.category
    };
    this.pendingTask = task;
    try {
      // 仅存单据标识，不存任何正文原文
      wx.setStorageSync(PENDING_STORAGE_KEY, task);
    } catch (_err) {
      // 存储不可用时仍保留内存态
    }
  },

  clearPendingTask() {
    this.pendingTask = null;
    this.clientRequestId = '';
    this.pollAttempts = 0;
    try {
      wx.removeStorageSync(PENDING_STORAGE_KEY);
    } catch (_err) {
      // 忽略
    }
  },

  restorePendingTask() {
    try {
      const saved = wx.getStorageSync(PENDING_STORAGE_KEY) as PendingTask | null;
      if (!saved || typeof saved !== 'object') return;
      if (!saved.taskId && !saved.clientRequestId) return;
      this.pendingTask = saved;
      this.clientRequestId = saved.clientRequestId || '';
      this.setData({
        taskId: saved.taskId || '',
        status: 'reviewing',
        reviewMessage: '内容已提交，审核通过后才会公开'
      });
    } catch (_err) {
      // 忽略
    }
  },

  onSelectCategory(e: any) {
    const cat = e.currentTarget.dataset.category;
    if (cat !== 'emotional' && cat !== 'onceInLife') return;
    if (this.data.status === 'submitting' || this.data.status === 'reviewing') {
      this.toast('审核中暂不可切换分类');
      return;
    }
    if (cat === this.data.category) return;
    this.setData({ category: cat as Category });
    this.syncGlobalCategory();
    this.toast(cat === 'emotional' ? '已切换为匿名心事' : '已切换为人生一次');
  },

  onInputText(e: any) {
    const raw = e.detail && typeof e.detail.value === 'string' ? e.detail.value : '';
    const text = raw.slice(0, MAX_TEXT_LENGTH);
    this.setData({
      text,
      textLength: text.length,
      canSubmit: text.trim().length > 0 && text.trim().length <= MAX_TEXT_LENGTH
    });
  },

  async onSubmit() {
    if (this.data.status === 'submitting') return;
    const trimmed = this.data.text.trim();
    if (!trimmed) {
      this.toast('请先写下想说的话');
      return;
    }
    if (trimmed.length > MAX_TEXT_LENGTH) {
      this.toast('内容不能超过 500 字，请精简后再提交');
      return;
    }
    // 幂等键：同一次提交（含弱网重试）复用同一 clientRequestId，防止重复预扣（FR-14a）
    if (!this.clientRequestId) {
      this.clientRequestId = makeClientRequestId();
    }
    this.setData({
      status: 'submitting',
      canSubmit: false,
      feedbackText: '',
      rejectMessage: ''
    });
    const res = await callCloud('contentPublish', 'submit', {
      category: this.data.category,
      text: trimmed,
      clientRequestId: this.clientRequestId
    });
    if (res.ok) {
      const data = res.data || {};
      const quota = extractQuota(data);
      this.setData({
        status: 'reviewing',
        taskId: String(data.taskId || ''),
        quotaRemaining: quota.remaining,
        reviewMessage: '内容已提交，审核通过后才会公开'
      });
      this.savePendingTask();
      this.toast('已提交，正在审核');
      return;
    }

    const code = String(res.code);
    const quota = extractQuota(res.data);
    if (code === 'QUOTA_EXCEEDED' || code === 'DAILY_QUOTA_EXCEEDED' || code === 'QUOTA_LIMIT_REACHED') {
      this.setData({
        status: 'quotaExceeded',
        quotaRemaining: quota.remaining,
        quotaResetHint: quota.resetHint,
        canSubmit: false
      });
      this.toast('今日发布次数已用完');
      return;
    }
    if (code === 'IN_FLIGHT_LIMIT' || code === 'MAX_IN_FLIGHT' || code === 'AUDIT_IN_PROGRESS') {
      this.setData({ status: 'inFlightLimit', canSubmit: false });
      this.toast('已有内容正在审核，请稍后再提交');
      return;
    }
    if (code === 'AUDIT_TIMEOUT' || code === 'AUDIT_UNAVAILABLE') {
      this.clearPendingTask();
      this.setData({ status: 'timeout', canSubmit: false });
      this.toast('审核暂不可用，请稍后再试');
      return;
    }
    if (code === 'SENSITIVE_TEXT' || code === 'CONTENT_REJECTED') {
      this.clearPendingTask();
      this.setData({
        status: 'rejected',
        rejectMessage: buildRejectMessage(res.data),
        canSubmit: false
      });
      this.toast('审核未通过');
      return;
    }
    const message = toChineseMessage(res.code, res.message, '网络异常，请稍后重试，不会重复扣减额度');
    this.setData({
      status: 'weakNetwork',
      feedbackText: message,
      canSubmit: true
    });
    this.toast(message);
  },

  /** D-031 轮询兜底预留调用点：订阅消息为主，进入小程序/手动刷新时查询在途单据 */
  async pollResult(manual: boolean) {
    if (this.data.polling) return;
    if (this.pollAttempts >= MAX_POLL_ATTEMPTS && !manual) return;
    const taskId = this.data.taskId || (this.pendingTask && this.pendingTask.taskId) || '';
    const clientRequestId = this.clientRequestId || (this.pendingTask && this.pendingTask.clientRequestId) || '';
    if (!taskId && !clientRequestId) {
      if (manual) this.toast('暂无在途审核单据');
      return;
    }
    this.pollAttempts += 1;
    this.setData({ polling: true });
    const payload: Record<string, any> = {};
    if (taskId) payload.taskId = taskId;
    if (clientRequestId) payload.clientRequestId = clientRequestId;
    const res = await callCloud('contentPublish', 'pollResult', payload);
    this.setData({ polling: false });
    if (!res.ok) {
      if (manual) this.toast(toChineseMessage(res.code, res.message, '查询失败，请稍后重试'));
      return;
    }
    this.applyAuditResult(res.data || {}, manual);
  },

  applyAuditResult(data: any, manual: boolean) {
    const status = String(data.status || '');
    const quota = extractQuota(data);
    if (status === 'APPROVED') {
      this.clearPendingTask();
      this.setData({ status: 'approved', quotaRemaining: quota.remaining, canSubmit: false });
      this.toast('审核通过，内容已公开');
      return;
    }
    if (status === 'REJECTED') {
      this.clearPendingTask();
      this.setData({
        status: 'rejected',
        rejectMessage: buildRejectMessage(data),
        quotaRemaining: quota.remaining,
        canSubmit: false
      });
      this.toast('审核未通过');
      return;
    }
    if (status === 'TIMEOUT') {
      this.clearPendingTask();
      this.setData({ status: 'timeout', quotaRemaining: quota.remaining, canSubmit: false });
      this.toast('审核暂不可用，请稍后再试');
      return;
    }
    // PENDING / AUTO_AUDITING / MANUAL_REVIEW 前端统一保持「审核中」（FR-14）
    const reviewMessage = status === 'MANUAL_REVIEW'
      ? '内容正在人工复核，请耐心等待，审核通过后才会公开'
      : '内容已提交，审核通过后才会公开';
    this.setData({ status: 'reviewing', reviewMessage, quotaRemaining: quota.remaining });
    if (manual) {
      // 手动刷新时给出明确结果反馈
      this.toast('仍在审核中，请稍后再查询');
    }
  },

  onPollResult() {
    this.pollResult(true);
  },

  onSubscribe() {
    if (this.data.subscribing) return;
    const templateId = this.data.subscribeTemplateId;
    if (!templateId || !wx.requestSubscribeMessage) {
      this.toast('暂未配置订阅通知，进入小程序将自动查询审核结果');
      return;
    }
    this.setData({ subscribing: true });
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: (res: any) => {
        const accepted = res && res[templateId] === 'accept';
        this.toast(accepted ? '订阅成功，审核结果将通知你' : '未订阅成功，进入小程序将自动查询审核结果');
      },
      fail: () => this.toast('订阅未成功，进入小程序将自动查询审核结果'),
      complete: () => this.setData({ subscribing: false })
    });
  },

  onResetEdit() {
    this.clearPendingTask();
    this.setData({
      status: 'editing',
      canSubmit: this.data.text.trim().length > 0,
      feedbackText: '',
      rejectMessage: '',
      reviewMessage: '内容已提交，审核通过后才会公开'
    });
  },

  onBackFeed() {
    wx.navigateBack({
      fail: () => {
        wx.redirectTo({
          url: '/pages/feed/feed?category=' + this.data.category,
          fail: () => this.toast('页面暂不可用，请稍后重试')
        });
      }
    });
  }
});
