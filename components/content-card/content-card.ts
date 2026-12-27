/**
 * 信息流内容卡片（FR-01/03/18~20/24~26、D5 关系标签接入）
 * 约束：不持有作者标识字段、不缓存昵称、不存储涉敏原文；
 * 关系标签按 contentFeed.list 的 viewer 实时计算结果注入，匿名与示例永不打标。
 */

export interface FeedCardItem {
  id: string;
  category: string;
  text: string;
  isSeed: boolean;
  likeCount: number;
  shareCount?: number;
  liked?: boolean;
  busyAction?: string;
  relationTag?: string;
  relationTagLevel?: string;
}

function safeTag(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  return cleaned && !/[\r\n]/.test(cleaned) ? cleaned : '';
}

Component({
  properties: {
    item: { type: Object, value: {} as FeedCardItem },
    liked: { type: Boolean, value: false },
    showRelationSlot: { type: Boolean, value: false },
    busy: { type: String, value: '' }
  },

  data: {
    canShowRelationSlot: false,
    relationTag: '',
    relationTagLevel: ''
  },

  observers: {
    'showRelationSlot, item': function (showRelationSlot: boolean, item: FeedCardItem) {
      // 仅「人生一次」非示例卡片展示关系标签；匿名与示例永不打标（FR-25、D-019）
      const allowed = Boolean(showRelationSlot) && Boolean(item)
        && item.category === 'onceInLife'
        && !item.isSeed;
      const tag = allowed ? safeTag(item && item.relationTag) : '';
      const level = tag.indexOf('互认 · ') === 0 ? 'mutual' : 'neutral';
      if (this.data.canShowRelationSlot !== allowed
        || this.data.relationTag !== tag
        || this.data.relationTagLevel !== level) {
        this.setData({ canShowRelationSlot: allowed, relationTag: tag, relationTagLevel: level });
      }
    }
  },

  methods: {
    onLike() {
      const item = this.data.item as FeedCardItem;
      if (this.data.busy || !item || !item.id) return;
      this.triggerEvent('like', {
        contentId: item.id,
        liked: Boolean(this.data.liked),
        isSeed: Boolean(item.isSeed)
      });
    },

    onShare() {
      const item = this.data.item as FeedCardItem;
      if (this.data.busy || !item || !item.id) return;
      this.triggerEvent('share', {
        contentId: item.id,
        isSeed: Boolean(item.isSeed)
      });
    },

    onReport() {
      const item = this.data.item as FeedCardItem;
      if (this.data.busy || !item || !item.id) return;
      this.triggerEvent('report', {
        contentId: item.id,
        isSeed: Boolean(item.isSeed)
      });
    }
  }
});
