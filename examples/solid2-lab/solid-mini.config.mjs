export default {
  outdir: 'miniprogram',
  appEntry: 'src/app.ts',
  style: 'src/app.wxss',
  app: { window: {
    navigationBarTitleText: 'Solid 2 · 实验室',
    navigationBarBackgroundColor: '#eee9df',
    navigationBarTextStyle: 'black',
    backgroundColor: '#eee9df',
  } },
  pages: { 'pages/home/index': { entry: 'src/home.tsx' } },
};
