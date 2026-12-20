/**
 * wxa.setup.js：在 App.onLaunch 之前执行（完整复原原项目的 defineSetup 模式）。
 * 支持：seedStorage 预置登录态/缓存、mockApi 覆盖原生接口、interceptRequest 拦截 wx.request。
 */
defineSetup(({ seedStorage, interceptRequest }) => {
  seedStorage({
    setupInjected: true,
    userToken: 'demo_token_2026',
  });

  interceptRequest('/api/profile', () => ({
    statusCode: 200,
    data: {
      code: 0,
      user: {
        name: 'WXA 工程师',
        role: 'MiniProgram Developer',
        verified: true,
      },
      serverTime: new Date().toISOString(),
    },
  }));

  console.log('[wxa.setup.js] defineSetup 已完成 Storage 预置与 /api/profile 拦截');
});
