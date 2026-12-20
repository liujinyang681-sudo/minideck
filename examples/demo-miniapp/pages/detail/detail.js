Page({
  data: {
    from: '',
    count: '0',
    stackDepth: 1,
  },
  onLoad(options) {
    this.setData({
      from: options.from || 'unknown',
      count: options.count || '0',
      stackDepth: getCurrentPages().length,
    });
  },
  goBack() {
    wx.navigateBack({ delta: 1 });
  },
});
