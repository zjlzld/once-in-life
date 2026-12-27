// 《人生一次》小程序入口：仅初始化 CloudBase 与存放非敏感全局配置
App({
  globalData: {
    // 只放非敏感配置，禁止存放 openid、token、用户隐私原文与涉敏内容
    defaultCategory: 'emotional',
    cloudEnvMode: 'DYNAMIC_CURRENT_ENV'
  },

  onLaunch() {
    if (!wx.cloud) {
      return;
    }
    // 老板绑定 CloudBase 环境后，可改用显式环境 ID：
    // wx.cloud.init({ env: '在此填写老板配置的 CloudBase 环境 ID', traceUser: false })
    wx.cloud.init({ env: wx.cloud.DYNAMIC_CURRENT_ENV, traceUser: false });
  }
});
