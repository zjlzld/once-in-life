// 全站非敏感配置：分类枚举与 CloudBase 环境占位说明（D-001、D-030）

const CATEGORIES = [
  { code: 'emotional', label: '匿名心事' },
  { code: 'onceInLife', label: '人生一次' }
];

const DEFAULT_CATEGORY = 'emotional';

// 环境占位说明：当前使用 wx.cloud.DYNAMIC_CURRENT_ENV，随小程序所在环境自动解析。
// 老板绑定 CloudBase 后如需显式指定环境，请在 app.js 的 wx.cloud.init 中改为老板配置的环境 ID；
// 严禁在前端代码、仓库或文档中写入任何凭据或用户隐私原文。
const CLOUD_ENV_PLACEHOLDER = 'DYNAMIC_CURRENT_ENV';
const CLOUD_ENV_NOTE = '当前使用动态环境；老板绑定 CloudBase 后可改用显式环境 ID';

function isCategoryCode(code) {
  return CATEGORIES.some(item => item.code === code);
}

function getCategoryLabel(code) {
  const hit = CATEGORIES.find(item => item.code === code);
  return hit ? hit.label : '';
}

module.exports = {
  CATEGORIES,
  DEFAULT_CATEGORY,
  CLOUD_ENV_PLACEHOLDER,
  CLOUD_ENV_NOTE,
  isCategoryCode,
  getCategoryLabel
};
