import type { NativeAttributes } from '@solid-mini/solid-mini/jsx-runtime';
declare module '@solid-mini/solid-mini/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements {
      'native-counter': NativeAttributes<{ value: number; settings: { step: number } }>;
    }
  }
}
declare global {
  const wx: { navigateTo(options: { url: string }): void; navigateBack(): void };
  function App(options: Record<string, unknown>): void;
  function getApp(): { events: string[]; __benchmarkBuild?: string };
}
