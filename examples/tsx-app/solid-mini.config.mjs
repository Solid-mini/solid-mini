export default {
  outdir: 'miniprogram',
  appEntry: 'src/app.ts',
  style: 'src/app.wxss',
  app: {
    pages: ['pages/home/index', 'pages/about/index'],
    window: { navigationBarTitleText: 'Solid Mini · 组件', navigationBarBackgroundColor: '#f6f2e8', navigationBarTextStyle: 'black' },
  },
  pages: {
    'pages/home/index': { entry: 'src/home.tsx', style: 'src/home.wxss', config: {
      usingComponents: { 'native-counter': '/components/counter/index' },
    } },
    'pages/about/index': { entry: 'src/about.tsx', style: 'src/home.wxss', config: {
      navigationBarTitleText: '第二个页面',
      usingComponents: { 'native-counter': '/components/counter/index' },
    } },
  },
  components: {
    'components/counter/index': { entry: 'src/counter.tsx', style: 'src/counter.wxss',
      properties: { value: Number, settings: { type: Object, value: { step: 1 } } },
      options: { multipleSlots: true, styleIsolation: 'isolated' },
    },
  },
};
