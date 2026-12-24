import type { NativeAttributes } from '@solid-mini/solid-mini/jsx-runtime';
import type { Workspace, Loader } from './workspace.js';
declare module '@solid-mini/solid-mini/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements {
      'progress-card': NativeAttributes<{ done: number; total: number }>;
    }
  }
}
declare global {
  const wx: { navigateTo(options: { url: string }): Promise<unknown>; navigateBack(): Promise<unknown> };
  function App(options: Record<string, unknown>): void;
  function getApp(): { workspace?: Workspace; loadSuggestion: Loader };
  function setTimeout(callback: (...args: unknown[]) => void, milliseconds: number): unknown;
}
