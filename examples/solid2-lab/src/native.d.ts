import type { DemoApi } from './api.js';

declare global {
  function App(options: { api: DemoApi }): void;
  function getApp(): { api: DemoApi };
  function setTimeout(callback: () => void, milliseconds: number): unknown;
}
