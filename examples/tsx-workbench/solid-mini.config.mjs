export default {
  outdir: 'miniprogram', appEntry: 'src/app.ts', style: 'src/app.wxss',
  app: { window: { navigationBarTitleText: '点滴 · 项目工作台', navigationBarBackgroundColor: '#f6f2e8', navigationBarTextStyle: 'black' } },
  pages: {
    'pages/home/index': { entry: 'src/home.tsx', config: {
      usingComponents: { 'progress-card': '/components/progress/index' },
    } },
    'pages/detail/index': { entry: 'src/detail.tsx', config: { navigationBarTitleText: '项目概览' } },
  },
  components: {
    'components/progress/index': { entry: 'src/progress.tsx', style: 'src/progress.wxss',
      properties: { done: Number, total: Number },
      options: { multipleSlots: true, styleIsolation: 'isolated' },
    },
  },
};
