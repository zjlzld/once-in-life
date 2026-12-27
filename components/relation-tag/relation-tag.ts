/**
 * 分级关系标签组件（FR-24~26、AC-06、D-015/D-024）
 * 仅按 tag 文本渲染：互认对象见「互认 · <昵称>」，第三方见中性「作者已互认」。
 * 本组件不持有作者标识，不缓存昵称；解除关系后由页面刷新即时移除。
 */

const NEUTRAL_TAG = '作者已互认';

function toDisplayTag(raw: string): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  if (!cleaned || /[\r\n]/.test(cleaned)) return '';
  return cleaned;
}

Component({
  properties: {
    tag: { type: String, value: '' },
    level: { type: String, value: '' }
  },

  data: {
    visibleTag: '',
    tagClass: 'relation-tag-neutral'
  },

  observers: {
    'tag, level': function (tag: string, level: string) {
      const visibleTag = toDisplayTag(tag);
      const mutual = level === 'mutual' || visibleTag.indexOf('互认 · ') === 0;
      const tagClass = mutual && visibleTag !== NEUTRAL_TAG
        ? 'relation-tag-mutual'
        : 'relation-tag-neutral';
      if (this.data.visibleTag !== visibleTag || this.data.tagClass !== tagClass) {
        this.setData({ visibleTag, tagClass });
      }
    }
  }
});
