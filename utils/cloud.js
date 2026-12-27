// 云函数统一调用封装：统一信封 {code,message,data,requestId} 与全中文错误码映射

const ERROR_TEXT = {
  UNAUTHORIZED: '请先登录后再操作',
  FORBIDDEN: '当前账号无此操作权限',
  INVALID_ACTION: '不支持的操作',
  SYSTEM_ERROR: '操作未成功，请稍后重试',
  NETWORK_ERROR: '网络异常，请稍后重试',
  CLOUD_NOT_INITIALIZED: '云服务未初始化，请稍后重试',
  INVALID_CONTENT_ID: '内容标识无效',
  INVALID_SHARE_TOKEN: '分享标识无效',
  INVALID_REPORT_REASON: '请选择举报理由',
  INVALID_REPORT_DETAIL: '补充说明不能超过 200 字',
  SENSITIVE_DETAIL: '补充说明包含涉敏信息，请删除后再提交',
  CONTENT_UNAVAILABLE: '内容已删除或下架，请刷新列表',
  REPORT_DUPLICATED: '你已举报过这条内容',
  COMMENT_DISABLED: '评论功能暂未开放',
  COMMENT_NOT_IMPLEMENTED: '评论功能尚未开放',
  INVALID_CONFIG_KEY: '配置项名称无效',
  INVALID_CONFIG_VALUE: '配置取值无效',
  INVALID_SEED_PACKAGE: '示例内容包无效',
  INVALID_SEED_ITEM: '示例内容条目无效',
  INVALID_CATEGORY: '内容分类无效',
  INVALID_PAGE_SIZE: '每页条数无效',
  INVALID_OFFSET: '分页起点无效'
};

/**
 * 统一调用云函数
 * @param {string} name 云函数名
 * @param {string} action 入口动作
 * @param {object} payload 业务入参
 * @returns {Promise<{ok:boolean,code:string|number,message:string,data:any,requestId:string}>}
 */
async function callCloud(name, action, payload = {}) {
  try {
    if (!wx.cloud) {
      return {
        ok: false,
        code: 'CLOUD_NOT_INITIALIZED',
        message: ERROR_TEXT.CLOUD_NOT_INITIALIZED,
        data: null,
        requestId: ''
      };
    }
    const res = await wx.cloud.callFunction({
      name,
      data: { action, ...payload }
    });
    const result = res && res.result ? res.result : {};
    const code = result.code === 0 ? 0 : String(result.code || 'SYSTEM_ERROR');
    // 涉敏拦截仅透传类别标签（无原文），其余错误统一中文映射
    const message = code === 0
      ? '操作成功'
      : (code === 'SENSITIVE_DETAIL'
        && Array.isArray(result.data && result.data.categoryLabels)
        && result.data.categoryLabels.length > 0
        ? `补充说明包含${result.data.categoryLabels.join('、')}信息，请删除后再提交`
        : (ERROR_TEXT[code] || result.message || ERROR_TEXT.SYSTEM_ERROR));
    return {
      ok: code === 0,
      code,
      message,
      data: result.data || null,
      requestId: result.requestId || ''
    };
  } catch (_err) {
    // 弱网或云函数超时：不输出内部异常细节
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message: ERROR_TEXT.NETWORK_ERROR,
      data: null,
      requestId: ''
    };
  }
}

module.exports = {
  ERROR_TEXT,
  callCloud
};
