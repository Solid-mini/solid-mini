export interface DemoApi {
  load(version: number, fail: boolean): Promise<string>;
  save(value: number, fail: boolean): Promise<void>;
  panel(name: string): Promise<string>;
}

function wait<T>(value: T, milliseconds: number, fail = false): Promise<T> {
  return new Promise((resolve, reject) => {
    setTimeout(() => fail ? reject(new Error('模拟网络暂时不可用')) : resolve(value), milliseconds);
  });
}

export const api: DemoApi = {
  load: (version, fail) => wait(`第 ${version + 1} 次响应：今天也适合做点新东西。`, 900, fail),
  save: (_value, fail) => wait(undefined, 1100, fail),
  panel: name => wait(`${name}已就绪`, name === '慢卡片' ? 1800 : 450),
};
