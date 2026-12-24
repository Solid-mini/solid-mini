declare const __bench: { count: number; update(value: number): void };
declare function Page(options: { onLoad(this: { setData(value: object): void }): void }): void;
Page({ onLoad() {
  this.setData({ rows: Array.from({ length: __bench.count }, (_, id) => ({ id, value: id })) });
  __bench.update = value => this.setData({ [`rows[${Math.floor(__bench.count / 2)}].value`]: value });
} });
