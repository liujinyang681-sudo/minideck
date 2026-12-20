Component({
  properties: {
    title: { type: String, value: '' },
    subtitle: { type: String, value: '' },
  },
  data: {
    clicks: 0,
  },
  methods: {
    handleTap() {
      const next = (this.data.clicks || 0) + 1;
      this.setData({ clicks: next });
      this.triggerEvent('cardtap', { clicks: next });
    },
  },
});
