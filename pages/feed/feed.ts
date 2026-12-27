/**
 * D3 首页信息流（FR-01~04、FR-15~17、FR-22、FR-32~34、AC-01/AC-10）
 * 待联调点：
 * 1. contentFeed.list 已按 D1 的 offset/pageSize 与 items/hasMore 契约对齐，并兼容游标分页。
 * 2. config.get 的 updateType/highlights 字段由 D6 云端配置落地后生效。
 * 3. 本地预览占位数据仅在云服务未初始化时展示，联调时移除 LOCAL_PREVIEW_ITEMS。
 * 4. D5 已接入：contentFeed.list 按 viewer 实时注入 relationTag，仅「人生一次」非示例卡片渲染；
 *    关系互认弹层由 relation-modal 承担，与隐私政策 → 功能更新 → 关系确认 → 二次确认/结果提示优先级一致。
 */
import { InteractionResult, makeShareToken, recordShare, toggleLike } from '../../utils/interaction';

declare const setTimeout: (fn: () => void, ms: number) => any;

type Category = 'emotional' | 'onceInLife';
type ModalType = 'privacy' | 'update' | 'relation' | 'confirm' | 'result' | '';
type ActiveModal = Exclude<ModalType, ''>;

interface FeedCardItem {
  id: string;
  category: Category;
  text: string;
  isSeed: boolean;
  likeCount: number;
  liked: boolean;
  busyAction: string;
  relationTag?: string;
  relationTagLevel?: string;
}

interface CloudEnvelope {
  ok: boolean;
  code: string | number;
  message: string;
  data: any;
  requestId: string;
}

const PAGE_LIMIT = 20;

// 弹窗单实例阻断优先级：隐私政策 → 功能更新 → 关系确认/昵称授权 → 二次确认/结果提示
const MODAL_PRIORITY: Record<string, number> = {
  privacy: 4,
  update: 3,
  relation: 2,
  confirm: 1,
  result: 0
};

function modalPriority(type: string): number {
  return MODAL_PRIORITY[type] || 0;
}

const ERROR_TEXT: Record<string, string> = {
  CLOUD_UNAVAILABLE: '云服务未初始化，当前展示本地预览',
  NETWORK_ERROR: '网络异常，请稍后重试',
  INVALID_CATEGORY: '分类参数无效',
  CONTENT_UNAVAILABLE: '内容已删除或下架，将为你刷新列表',
  SYSTEM_ERROR: '加载失败，请稍后重试'
};

/** 本地预览占位文本，仅用于 Skyline 瀑布流布局自检，不代表任何线上内容或后端行为 */
const LOCAL_PREVIEW_ITEMS: FeedCardItem[] = [
  { id: 'preview_01', category: 'emotional', text: '把想说的话留在今天，不必急着解释给谁听。', isSeed: true, likeCount: 12, liked: false, busyAction: '' },
  { id: 'preview_02', category: 'emotional', text: '有些告别没有仪式，只是某一个平常的傍晚，忽然决定不再回头。', isSeed: true, likeCount: 8, liked: false, busyAction: '' },
  { id: 'preview_03', category: 'emotional', text: '那次没有说出口的话，后来变成了很长的一段沉默。', isSeed: true, likeCount: 23, liked: false, busyAction: '' },
  { id: 'preview_04', category: 'emotional', text: '公交车驶过熟悉的站台，我第一次没有下车。', isSeed: true, likeCount: 5, liked: false, busyAction: '' },
  { id: 'preview_05', category: 'onceInLife', text: '第一次独自坐上开往陌生城市的夜车，窗外的灯一盏一盏往后退，心里却慢慢安定下来。', isSeed: true, likeCount: 19, liked: false, busyAction: '' },
  { id: 'preview_06', category: 'onceInLife', text: '第一次把攒了很久的勇气用在一件小事上，才发现原来门槛一直在自己心里。', isSeed: false, likeCount: 3, liked: false, busyAction: '' },
  { id: 'preview_07', category: 'onceInLife', text: '第一次认真给自己做一顿饭，摆好碗筷时突然觉得，一个人也可以好好过日子。', isSeed: true, likeCount: 14, liked: false, busyAction: '' },
  { id: 'preview_08', category: 'onceInLife', text: '第一次在天亮前走完那条长长的路，回头看时，身后已经亮起了整条街。', isSeed: false, likeCount: 7, liked: false, busyAction: '' }
];

function toChineseMessage(code: string | number, raw?: string, fallback = '操作未成功，请稍后重试'): string {
  const mapped = ERROR_TEXT[String(code)];
  if (mapped) return mapped;
  if (raw && /[\u4e00-\u9fa5]/.test(raw)) return raw;
  return fallback;
}

/** 本地封装云函数调用，待联调阶段替换为共享封装；遵循统一响应信封 {code,message,data,requestId} */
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

function normalizeItems(rawList: any[]): FeedCardItem[] {
  if (!Array.isArray(rawList)) return [];
  const result: FeedCardItem[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const raw = rawList[i] || {};
    const text = typeof raw.text === 'string' ? raw.text : '';
    if (!text.trim()) continue;
    const category: Category = raw.category === 'onceInLife' ? 'onceInLife' : 'emotional';
    const isSeed = Boolean(raw.isSeed);
    // 仅保留卡片渲染所需字段，绝不透传 authorOpenid 或 nickname 字段
    const rawTag = typeof raw.relationTag === 'string'
      ? raw.relationTag.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40)
      : '';
    const relationTag = category === 'onceInLife' && !isSeed && rawTag && !/[\r\n]/.test(rawTag)
      ? rawTag
      : '';
    result.push({
      id: String(raw.id || raw._id || raw.seedId || ('tmp_' + i)),
      category,
      text,
      isSeed,
      likeCount: Math.max(0, Number(raw.likeCount || 0)),
      liked: Boolean(raw.liked),
      busyAction: '',
      relationTag,
      relationTagLevel: relationTag ? (relationTag.indexOf('互认 · ') === 0 ? 'mutual' : 'neutral') : ''
    });
  }
  return result;
}

function estimateHeight(text: string): number {
  const lines = Math.max(1, Math.ceil(text.length / 12));
  return 140 + lines * 42;
}

Page({
  data: {
    category: 'emotional' as Category,
    showRelationSlot: false,
    items: [] as FeedCardItem[],
    leftItems: [] as FeedCardItem[],
    rightItems: [] as FeedCardItem[],
    initialLoading: true,
    empty: false,
    pageLoading: false,
    pageError: false,
    end: false,
    offline: false,
    localPreview: false,
    hasMore: true,
    cursor: '',
    offset: 0,
    reportVisible: false,
    reportContentId: '',
    activeModal: '' as ModalType,
    updateHighlights: [] as string[],
    updating: false,
    resultTitle: '',
    resultMessage: '',
    lastSharedId: '',
    relationVisible: false,
    relationMode: 'manage',
    relationCode: '',
    pendingInviteCode: ''
  },

  requestSeq: 0,
  pendingModals: [] as ActiveModal[],
  pendingModalPayload: {} as Record<string, any>,
  featureUpdateAllowed: false,
  updateShown: false,
  updateHasUpdate: false,
  updateManager: null as any,
  networkListener: null as any,

  onLoad(options: any) {
    const cat = options && options.category;
    if (cat === 'emotional' || cat === 'onceInLife') {
      this.setData({ category: cat as Category, showRelationSlot: cat === 'onceInLife' });
    }
    this.syncGlobalCategory();
    this.watchNetwork();
    this.loadConfig();
    this.setupUpdateManager();
    this.loadList(true);
    const inviteCode = options && (options.inviteCode || options.relationCode);
    if (typeof inviteCode === 'string' && /^[A-HJ-NP-Z2-9]{8}$/.test(inviteCode.toUpperCase())) {
      this.requestModal('relation', { mode: 'confirm', code: inviteCode.toUpperCase() });
    }
  },

  onUnload() {
    if (this.networkListener && wx.offNetworkStatusChange) {
      wx.offNetworkStatusChange(this.networkListener);
      this.networkListener = null;
    }
  },

  onPullDownRefresh() {
    this.loadList(true).finally(() => {
      wx.stopPullDownRefresh();
    });
  },

  onReachBottom() {
    this.loadList(false);
  },

  onShareAppMessage() {
    const id = this.data.lastSharedId ? '&contentId=' + this.data.lastSharedId : '';
    const invite = this.data.pendingInviteCode ? '&inviteCode=' + this.data.pendingInviteCode : '';
    return {
      title: '人生一次',
      path: '/pages/feed/feed?category=' + this.data.category + id + invite
    };
  },

  syncGlobalCategory() {
    try {
      const app = getApp();
      if (app && app.globalData) {
        app.globalData.currentCategory = this.data.category;
      }
    } catch (_err) {
      // 宿主未提供 globalData 时不影响页面独立运行
    }
  },

  toast(title: string) {
    wx.showToast({ title, icon: 'none', duration: 2000 });
  },

  watchNetwork() {
    wx.getNetworkType({
      success: (res: any) => {
        const offline = res.networkType === 'none';
        this.setData({ offline });
        if (!offline) {
          this.loadList(true);
        }
      },
      fail: () => {
        // 网络状态不可知时继续走正常加载与错误态
      }
    });
    if (wx.onNetworkStatusChange) {
      this.networkListener = (res: any) => {
        const offline = !res.isConnected;
        if (offline !== this.data.offline) {
          this.setData({ offline });
          if (!offline) {
            this.toast('网络已恢复，正在重新加载');
            this.loadList(true);
          }
        }
      };
      wx.onNetworkStatusChange(this.networkListener);
    }
  },

  async loadConfig() {
    const res = await callCloud('config', 'get');
    if (!res.ok || !res.data) return;
    const data = res.data;
    const notice = data.updateNotice || null;
    const updateType = (notice && notice.updateType) || data.updateType || '';
    const rawHighlights = (notice && notice.highlights) || data.highlights || [];
    const highlights = Array.isArray(rawHighlights)
      ? rawHighlights.filter((x: any) => typeof x === 'string' && /[\u4e00-\u9fa5]/.test(x)).slice(0, 6)
      : [];
    this.featureUpdateAllowed = updateType === 'feature';
    if (this.featureUpdateAllowed && !this.updateShown) {
      this.requestModal('update', highlights.length > 0 ? highlights : ['新增功能与体验优化']);
    }
  },

  setupUpdateManager() {
    if (!wx.getUpdateManager) return;
    try {
      const manager = wx.getUpdateManager();
      this.updateManager = manager;
      manager.onCheckForUpdate((res: any) => {
        this.updateHasUpdate = Boolean(res && res.hasUpdate);
      });
      manager.onUpdateReady(() => {
        // FR-32：仅云端配置为功能更新时弹窗；修复类更新静默完成（FR-33）
        if (this.featureUpdateAllowed && this.updateHasUpdate && !this.updateShown) {
          this.requestModal('update', this.data.updateHighlights);
        }
      });
    } catch (_err) {
      // 基础库不支持时静默降级
    }
  },

  requestModal(type: ActiveModal, payload?: any) {
    const current = String(this.data.activeModal || '');
    if (current) {
      const activePriority = modalPriority(current);
      if (modalPriority(type) <= activePriority) {
        if (this.pendingModals.indexOf(type) < 0) this.pendingModals.push(type);
        if (payload) this.pendingModalPayload[type] = payload;
        return;
      }
      this.pendingModals.unshift(current as ActiveModal);
    }
    // 弹窗单实例：新弹层出现时关闭举报弹层
    const patch: Record<string, any> = { activeModal: type };
    if (this.data.reportVisible) {
      patch.reportVisible = false;
      patch.reportContentId = '';
    }
    if (type === 'update') {
      this.updateShown = true;
      patch.updateHighlights = Array.isArray(payload) && payload.length > 0 ? payload : ['新增功能与体验优化'];
      patch.updating = false;
    }
    if (type === 'result') {
      patch.resultTitle = (payload && payload.title) || '操作提示';
      patch.resultMessage = (payload && payload.message) || '操作已完成';
    }
    if (type === 'relation') {
      const config = payload || this.pendingModalPayload.relation || { mode: 'manage' };
      patch.relationVisible = true;
      patch.relationMode = config.mode === 'confirm' ? 'confirm'
        : (config.mode === 'invite' ? 'invite'
          : (config.mode === 'nickname' ? 'nickname' : 'manage'));
      patch.relationCode = typeof config.code === 'string' ? config.code : '';
      delete this.pendingModalPayload.relation;
    }
    this.setData(patch);
  },

  flushPendingModals() {
    if (this.pendingModals.length === 0) return;
    this.pendingModals.sort((a: ActiveModal, b: ActiveModal) => modalPriority(b) - modalPriority(a));
    const next = this.pendingModals.shift();
    if (next) {
      this.requestModal(next, this.pendingModalPayload[next]);
    }
  },

  onCloseModal() {
    if (this.data.updating) return;
    this.setData({ activeModal: '', updating: false, relationVisible: false });
    this.flushPendingModals();
  },

  onStopPropagation() {},

  onConfirmUpdate() {
    if (this.data.updating) return;
    const manager = this.updateManager;
    if (!manager || typeof manager.applyUpdate !== 'function') {
      this.toast('更新能力待联调，请稍后重试');
      return;
    }
    this.setData({ updating: true });
    try {
      manager.applyUpdate();
      this.toast('正在更新，即将重启');
    } catch (_err) {
      this.setData({ updating: false });
      this.toast('更新未成功，请稍后重试');
    }
  },

  onCheckUpdate() {
    if (this.featureUpdateAllowed && !this.updateShown) {
      this.requestModal('update', this.data.updateHighlights);
      return;
    }
    this.toast('当前已是最新版本');
  },

  onSwitchCategory(e: any) {
    const cat = e.currentTarget.dataset.category;
    if (cat !== 'emotional' && cat !== 'onceInLife') return;
    if (cat === this.data.category) return;
    this.setData({
      category: cat as Category,
      showRelationSlot: cat === 'onceInLife',
      localPreview: false
    });
    this.syncGlobalCategory();
    this.loadList(true);
  },

  onGoPublish() {
    wx.navigateTo({
      url: '/pages/publish/publish?category=' + this.data.category,
      fail: () => this.toast('页面暂不可用，请稍后重试')
    });
  },

  applyColumns(items: FeedCardItem[]) {
    const left: FeedCardItem[] = [];
    const right: FeedCardItem[] = [];
    let leftHeight = 0;
    let rightHeight = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const height = estimateHeight(item.text);
      if (leftHeight <= rightHeight) {
        left.push(item);
        leftHeight += height;
      } else {
        right.push(item);
        rightHeight += height;
      }
    }
    this.setData({ leftItems: left, rightItems: right });
  },

  applyPreview() {
    const preview = LOCAL_PREVIEW_ITEMS.filter((x) => x.category === this.data.category)
      .map((x) => ({ ...x, busyAction: '' }));
    this.setData({
      items: preview,
      localPreview: true,
      initialLoading: false,
      pageLoading: false,
      pageError: false,
      empty: false,
      end: true,
      hasMore: false
    });
    this.applyColumns(preview);
  },

  async loadList(reset: boolean) {
    if (this.data.offline) {
      this.setData({ initialLoading: false, pageLoading: false, pageError: false });
      return;
    }
    if (reset) {
      this.requestSeq += 1;
      this.setData({
        initialLoading: true,
        empty: false,
        pageLoading: false,
        pageError: false,
        end: false,
        hasMore: true,
        cursor: '',
        offset: 0,
        items: [],
        leftItems: [],
        rightItems: [],
        localPreview: false
      });
    } else {
      if (!this.data.hasMore || this.data.pageLoading || this.data.pageError || this.data.initialLoading) return;
      this.setData({ pageLoading: true, pageError: false });
    }
    const seq = this.requestSeq;
    // 兼容 D1 contentFeed.list 的 offset/pageSize 分页与游标分页两种契约
    const payload: Record<string, any> = { category: this.data.category, pageSize: PAGE_LIMIT };
    if (reset) {
      payload.offset = 0;
    } else if (this.data.cursor) {
      payload.cursor = this.data.cursor;
      payload.offset = this.data.offset;
    } else {
      payload.offset = this.data.offset;
    }
    const res = await callCloud('contentFeed', 'list', payload);
    if (seq !== this.requestSeq) return;

    if (!res.ok) {
      if (res.code === 'CLOUD_UNAVAILABLE') {
        this.applyPreview();
        return;
      }
      if (reset) {
        this.setData({ initialLoading: false, empty: true, pageError: true, end: false });
        this.toast(toChineseMessage(res.code, res.message, '加载失败，请稍后重试'));
      } else {
        this.setData({ pageLoading: false, pageError: true });
        this.toast(toChineseMessage(res.code, res.message, '加载更多失败，请重试'));
      }
      return;
    }

    const data = res.data || {};
    const batch = normalizeItems(data.items || data.list || []);
    const nextCursor = typeof data.nextCursor === 'string'
      ? data.nextCursor
      : (typeof data.cursor === 'string' ? data.cursor : '');
    const hasMore = typeof data.hasMore === 'boolean' ? data.hasMore : batch.length >= PAGE_LIMIT;
    const merged = reset ? batch : this.data.items.concat(batch);
    const nextOffset = typeof data.offset === 'number'
      ? data.offset + batch.length
      : (reset ? batch.length : this.data.offset + batch.length);
    const canContinue = hasMore && (Boolean(nextCursor) || batch.length > 0);

    this.setData({
      initialLoading: false,
      pageLoading: false,
      pageError: false,
      items: merged,
      cursor: nextCursor,
      offset: nextOffset,
      hasMore: canContinue,
      end: merged.length > 0 && !canContinue,
      empty: merged.length === 0
    });
    this.applyColumns(merged);
  },

  onRetryPage() {
    this.setData({ pageError: false });
    this.loadList(false);
  },

  onRetryOffline() {
    wx.getNetworkType({
      success: (res: any) => {
        if (res.networkType === 'none') {
          this.toast('网络仍未连接，请稍后重试');
          return;
        }
        this.setData({ offline: false });
        this.loadList(true);
      },
      fail: () => this.toast('网络状态获取失败，请稍后重试')
    });
  },

  setBusy(contentId: string, action: string): number {
    const idx = this.data.items.findIndex((x: FeedCardItem) => x.id === contentId);
    if (idx < 0) return -1;
    this.setData({ ['items[' + idx + '].busyAction']: action });
    this.applyColumns(this.data.items);
    return idx;
  },

  clearBusy(contentId: string) {
    const idx = this.data.items.findIndex((x: FeedCardItem) => x.id === contentId);
    if (idx < 0) return;
    this.setData({ ['items[' + idx + '].busyAction']: '' });
    this.applyColumns(this.data.items);
  },

  patchItem(contentId: string, patch: Record<string, any>) {
    const idx = this.data.items.findIndex((x: FeedCardItem) => x.id === contentId);
    if (idx < 0) return;
    const update: Record<string, any> = {};
    Object.keys(patch).forEach((key) => {
      if (patch[key] !== undefined) update['items[' + idx + '].' + key] = patch[key];
    });
    if (Object.keys(update).length > 0) {
      this.setData(update);
      this.applyColumns(this.data.items);
    }
  },

  async onCardLike(e: any) {
    const contentId = e.detail && e.detail.contentId;
    const liked = Boolean(e.detail && e.detail.liked);
    if (this.setBusy(contentId, 'like') < 0) return;
    const res: InteractionResult<any> = await toggleLike(contentId, liked);
    this.clearBusy(contentId);
    if (res.ok) {
      const data = res.data || {};
      const nextLiked = typeof data.liked === 'boolean' ? data.liked : !liked;
      this.patchItem(contentId, {
        liked: nextLiked,
        likeCount: typeof data.likeCount === 'number' ? data.likeCount : undefined
      });
      this.toast(nextLiked ? '已点赞' : '已取消点赞');
    } else if (res.code === 'CONTENT_UNAVAILABLE') {
      this.requestModal('result', { title: '内容已失效', message: '内容已删除或下架，将为你刷新列表' });
      this.loadList(true);
    } else {
      this.toast(res.message);
    }
  },

  async onCardShare(e: any) {
    const contentId = e.detail && e.detail.contentId;
    if (this.setBusy(contentId, 'share') < 0) return;
    this.setData({ lastSharedId: contentId });
    // FR-19：发起分享即计一次转发，不依赖不可达的分享成功回调
    const res: InteractionResult<any> = await recordShare(contentId, makeShareToken());
    this.clearBusy(contentId);
    if (res.ok) {
      this.toast('已记录转发');
    } else if (res.code === 'CONTENT_UNAVAILABLE') {
      this.requestModal('result', { title: '内容已失效', message: '内容已删除或下架，将为你刷新列表' });
      this.loadList(true);
    } else {
      this.toast(res.message);
    }
  },

  onCardReport(e: any) {
    if (this.data.activeModal || this.data.reportVisible) {
      this.toast('请先完成当前弹窗');
      return;
    }
    const contentId = e.detail && e.detail.contentId;
    if (this.setBusy(contentId, 'report') < 0) return;
    this.setData({ reportVisible: true, reportContentId: contentId });
    // 弹层已打开，释放卡片按钮加载态；提交中由 report-modal 自身展示
    setTimeout(() => this.clearBusy(contentId), 200);
  },

  onReportClose() {
    this.setData({ reportVisible: false, reportContentId: '' });
  },

  onReportSuccess() {
    this.setData({ reportVisible: false, reportContentId: '' });
    this.toast('举报已提交，我们会尽快核实');
  },

  onContentUnavailable() {
    this.setData({ reportVisible: false, reportContentId: '' });
    this.requestModal('result', { title: '内容已失效', message: '内容已删除或下架，将为你刷新列表' });
    this.loadList(true);
  },

  onOpenRelation() {
    if (this.data.activeModal || this.data.reportVisible) {
      this.toast('请先完成当前弹窗');
      return;
    }
    this.requestModal('relation', { mode: 'manage' });
  },

  onRelationClose() {
    this.setData({ activeModal: '', relationVisible: false, relationCode: '' });
    this.flushPendingModals();
  },

  onRelationInviteCreated(e: any) {
    const code = e && e.detail && typeof e.detail.code === 'string' ? e.detail.code : '';
    if (code) this.setData({ pendingInviteCode: code });
  },

  onRelationBindSuccess() {
    this.setData({ pendingInviteCode: '', relationCode: '' });
    this.toast('互认关系已建立，正在刷新标签');
    this.loadList(true);
  },

  onRelationUnbindSuccess() {
    this.toast('互认关系已解除，标签已隐藏');
    this.loadList(true);
  },

  onRelationNicknameUpdated() {
    this.toast('昵称已保存');
    this.loadList(true);
  },

  onRelationConsentRevoked() {
    this.toast('对应授权已撤回');
    this.loadList(true);
  }
});
