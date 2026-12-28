export interface SolidMiniBuildStartContext {
  root: string;
  outdir: string;
  minify: boolean;
  development: boolean;
}

export interface SolidMiniBuildStartResult {
  emitFiles?: Record<string, string | Uint8Array>;
  watchFiles?: string[];
}

export interface SolidMiniTransformWxmlContext {
  file: string;
  minify: boolean;
  root: string;
}

export interface SolidMiniTransformJsContext {
  file: string;
  isRuntime: boolean;
  minify: boolean;
  root: string;
}

export interface SolidMiniTransformStyleContext {
  file: string;
  minify: boolean;
  root: string;
}

export interface SolidMiniPlugin {
  name?: string;
  buildStart?(ctx: SolidMiniBuildStartContext): void | SolidMiniBuildStartResult | Promise<void | SolidMiniBuildStartResult>;
  transformWxml?(code: string, ctx: SolidMiniTransformWxmlContext): string | Promise<string>;
  transformJs?(code: string, ctx: SolidMiniTransformJsContext): string | Promise<string>;
  transformStyle?(code: string, ctx: SolidMiniTransformStyleContext): string | Promise<string>;
}

export type TailwindContentConfig = string[] | { files: string[] };

export interface TailwindPluginOptions {
  /** Entry CSS file relative to project root (default: 'src/app.css'). */
  entry?: string;
  /** Legacy JS Tailwind config file relative to project root, or `false` to skip (default: auto-detects tailwind.config.{cjs,js,mjs}); injected into the entry CSS as `@config` unless the CSS already declares one. */
  config?: string | false;
  /** Override Tailwind v4 source globs, injected as `@source` / `@source not` directives relative to root (defaults to `['src/**\/*.{ts,tsx}']`). */
  content?: TailwindContentConfig;
  /** Convert rem units to rpx via weapp-tailwindcss (default: true). */
  rem2rpx?: boolean | Record<string, unknown>;
  /** Convert lowercase px lengths to rpx (true = 1:1 for 750 designWidth, number = multiplier; preserves uppercase PX; default: false). */
  px2rpx?: boolean | number;
  /** Output WXSS file path relative to outdir (default: 'app.wxss'). */
  outFile?: string;
  /** Minify generated WXSS (default: matches build config `minify`). */
  minify?: boolean;
  /** Skip transforming `vendor/solid-mini.js` runtime bundles (default: true). */
  skipRuntime?: boolean;
}

export declare function tailwind(options?: TailwindPluginOptions): SolidMiniPlugin;
export declare function extractClassNames(css: string): Set<string>;
export declare function minifyCss(css: string): string;
export declare function transformPxToRpx(value: string, ratio?: number): string;
