import type { SolidMiniPlugin } from './tailwind.js';

export declare class CompileError extends Error {
  location?: { file?: string; line?: number; column?: number };
  constructor(file: unknown, node: unknown, message: string);
}

export declare const RUNTIME_BANNER: string;
export declare const runtimeModules: RegExp;
export declare const blockedRuntimeModules: RegExp;
export declare const blockedRuntimeError: string;

export declare function runtimeConditions(options?: {
  development?: boolean;
  observe?: boolean;
}): string[];

export interface CompileModuleOptions {
  filename?: string;
  sourcePath?: string;
  page?: boolean;
  component?: boolean;
  allowSlots?: boolean;
  nativeContext?: boolean;
  nativeComponents?: Record<string, string>;
  componentOptions?: string;
  pageOptions?: string;
  nativeProperties?: string[];
  diagnostics?: boolean;
  sourcemap?: boolean;
  inlineSourceMap?: boolean;
}

export interface CompileModuleResult {
  code: string;
  templates: string[];
  templateDefs: Array<{ name: string; body: string }>;
  map?: unknown;
  wxml: string;
  nativeRoot?: string;
  nativeState?: Record<string, unknown>;
  eager: boolean;
  entryTemplate?: string;
  typeInputs: string[];
  recursion: unknown;
  usedNativeComponents: string[];
}

export declare function compileModule(source: string, options?: CompileModuleOptions): CompileModuleResult;

export interface BuildRuntimeOptions {
  outfile: string;
  minify?: boolean;
  development?: boolean;
  observe?: boolean;
  exports?: string[];
}

export interface BuildRuntimeResult {
  file: string;
  inputs: string[];
}

export declare function buildRuntime(options: BuildRuntimeOptions): Promise<BuildRuntimeResult>;

export interface BuildPageOptions {
  entry: string;
  outdir: string;
  minify?: boolean;
  sourcemap?: boolean;
  development?: boolean;
  observe?: boolean;
  runtime?: BuildRuntimeResult;
  kind?: 'page' | 'component';
  properties?: Record<string, unknown>;
  options?: Record<string, unknown>;
  behaviors?: string[];
  externalClasses?: string[];
  relations?: Record<string, unknown>;
  listenPageScroll?: boolean;
  canShareToOthers?: boolean;
  canShareToTimeline?: boolean;
  config?: Record<string, unknown>;
  name?: string;
  route?: string;
  root?: string;
  define?: Record<string, string>;
}

export interface BuildPageResult {
  javascript: string;
  wxml: string;
  runtime: string;
  modules: string[];
  inputs: string[];
  runtimeInputs: string[];
}

export declare function buildPage(options: BuildPageOptions): Promise<BuildPageResult>;
export declare function buildComponent(options: Omit<BuildPageOptions, 'kind'>): Promise<BuildPageResult>;

export interface AssetEntry {
  from: string;
  to?: string;
}

export interface SubPackageConfig {
  root: string;
  pages: string[];
  independent?: boolean;
  [key: string]: unknown;
}

export interface AppConfig {
  root?: string;
  outdir?: string;
  appEntry?: string;
  style?: string;
  minify?: boolean;
  sourcemap?: boolean;
  development?: boolean;
  observe?: boolean;
  define?: Record<string, string>;
  assets?: Array<string | AssetEntry>;
  plugins?: SolidMiniPlugin[];
  app?: {
    pages?: string[];
    subPackages?: SubPackageConfig[];
    usingComponents?: Record<string, string>;
    [key: string]: unknown;
  };
  pages: Record<string, {
    entry: string;
    style?: string;
    listenPageScroll?: boolean;
    canShareToOthers?: boolean;
    canShareToTimeline?: boolean;
    config?: Record<string, unknown>;
  }>;
  components?: Record<string, {
    entry: string;
    style?: string;
    properties?: Record<string, unknown>;
    options?: Record<string, unknown>;
    behaviors?: string[];
    externalClasses?: string[];
    relations?: Record<string, unknown>;
    config?: Record<string, unknown>;
  }>;
}

export interface BuildAppResult {
  outdir: string;
  entries: Record<string, BuildPageResult>;
  runtime: string;
  chunks: string[];
  runtimeInputs: string[];
  inputs: string[];
  files: Record<string, string>;
}

export declare function buildApp(config: AppConfig): Promise<BuildAppResult>;

export interface WatchAppOptions {
  interval?: number;
  watchFiles?: string[];
  onBuild?: (result: BuildAppResult) => void | Promise<void>;
  onError?: (error: unknown) => void | Promise<void>;
}

export declare function watchApp(
  configuration: AppConfig | (() => AppConfig | Promise<AppConfig>),
  options?: WatchAppOptions,
): Promise<{ close(): Promise<void> }>;

export declare function loadConfig(filename: string): Promise<AppConfig>;
