import { createContext, createRoot, createSignal, DEV, getContext, getObserver, getOwner, onCleanup,
  runWithOwner, setContext } from '@solidjs/signals';
import { checkKey, unsafeNames } from './json.js';

export type MiniEvent<D = unknown> = {
  type: string;
  detail: D;
  currentTarget: { id?: string; dataset: Record<string, unknown> };
  target?: { id?: string; dataset: Record<string, unknown> };
};
export type Query = Record<string, string | undefined>;
export type Methods = Record<string, (...args: any[]) => unknown>;
export interface PageScrollOption {
  scrollTop: number;
}
export interface ShareAppMessageOption {
  from: 'button' | 'menu' | (string & {});
  target?: unknown;
  webViewUrl?: string;
}
export interface ShareAppMessageContent {
  title?: string;
  path?: string;
  imageUrl?: string;
  promise?: Promise<{ title?: string; path?: string; imageUrl?: string }>;
}
export interface ShareTimelineContent {
  title?: string;
  query?: string;
  imageUrl?: string;
}
export interface AddToFavoritesOption {
  webviewUrl?: string;
}
export interface AddToFavoritesContent {
  title?: string;
  imageUrl?: string;
  query?: string;
}
export interface ResizeOption {
  size: { windowWidth: number; windowHeight: number };
}
export interface TabItemTapOption {
  index: string;
  pagePath: string;
  text: string;
}
export interface SaveExitStateResult {
  data: unknown;
  expireTimeStamp?: number;
}
export interface PageConfig {
  /** Mount Page.onPageScroll (default false to avoid cross-thread scroll dispatch). */
  listenPageScroll?: boolean;
  /** Mount Page.onShareAppMessage (default false to avoid enabling share menu unexpectedly). */
  canShareToOthers?: boolean;
  /** Mount Page.onShareTimeline (default false to avoid enabling timeline sharing unexpectedly). */
  canShareToTimeline?: boolean;
}
export type ComponentRelation = Record<string, unknown>;
export interface Bindings {
  /** Native host methods installed on the instance. TSX hosts expose event relays here. */
  methods?: Methods;
}
/** Safe native host capabilities bound to the current Page/Component without setData/groupSetData. */
export interface HostContext {
  triggerEvent?(name: string, detail?: unknown, options?: { bubbles?: boolean; composed?: boolean; capturePhase?: boolean }): void;
  createSelectorQuery?(): unknown;
  createIntersectionObserver?(options?: Record<string, unknown>): unknown;
  createMediaQueryObserver?(): unknown;
  selectComponent?(selector: string): unknown;
  selectAllComponents?(selector: string): unknown[];
  selectOwnerComponent?(): unknown;
  getRelationNodes?(relationKey: string): unknown[];
  getTabBar?(): unknown;
  getPageId?(): string;
  animate?(selector: string, keyFrames: Record<string, unknown>[], duration: number, callback?: (() => void) | Record<string, unknown>): void;
  clearAnimation?(selector: string, options?: Record<string, unknown> | (() => void), callback?: () => void): void;
  getOpenerEventChannel?(): unknown;
}
export interface MiniInstance extends HostContext {
  data: Record<string, unknown>;
  properties?: Record<string, unknown>;
  setData(data: Record<string, unknown>, callback?: () => void): void;
  groupSetData?(callback: () => void): void;
}
type HookName =
  | 'load' | 'ready' | 'show' | 'hide' | 'unload' | 'attached' | 'detached'
  | 'pullDownRefresh' | 'reachBottom' | 'pageScroll' | 'shareAppMessage' | 'shareTimeline'
  | 'addToFavorites' | 'resize' | 'tabItemTap' | 'saveExitState' | 'routeDone'
  | 'move' | 'error';
type Hook = (...args: any[]) => unknown;
interface Scope {
  kind: 'page' | 'component';
  host: MiniInstance;
  hooks: Map<HookName, Hook[]>;
  pageConfig?: PageConfig;
  safeContext?: HostContext;
  disposed?: boolean;
  /** Renderer checks that follow a native property change without a computation. */
  props?: Set<() => void>;
  /** The host's root owner; set once setup starts. */
  owner?: ReturnType<typeof getOwner>;
}
interface State {
  scope: Scope;
  dispose(): void;
  updateProps?: (props: Record<string, unknown>) => void;
}
export interface RuntimeOptions {
  /** Receives asynchronous renderer / setData errors. Default: console.error. */
  onError?: (error: unknown) => void;
}
let currentScope: Scope | undefined;
const hostContext = createContext<Scope | undefined>(undefined);
const inheritedScope = () => (getOwner() ? getContext(hostContext) : undefined) ?? currentScope;
const states = new WeakMap<MiniInstance, State>();
const reservedMethods = new Set([
  'data', 'properties', 'setData', 'onLoad', 'onReady', 'onShow', 'onHide', 'onUnload',
  'onPullDownRefresh', 'onReachBottom', 'onPageScroll', 'onShareAppMessage', 'onShareTimeline',
  'onAddToFavorites', 'onResize', 'onTabItemTap', 'onSaveExitState', 'onRouteDone',
  'triggerEvent', 'createSelectorQuery', 'createIntersectionObserver', 'createMediaQueryObserver',
  'selectComponent', 'selectAllComponents', 'selectOwnerComponent', 'getRelationNodes',
  'getTabBar', 'getPageId', 'groupSetData', 'animate', 'clearAnimation', 'getOpenerEventChannel',
]);
const gatedPageHooks: Partial<Record<HookName, keyof PageConfig>> = {
  pageScroll: 'listenPageScroll',
  shareAppMessage: 'canShareToOthers',
  shareTimeline: 'canShareToTimeline',
};
const returnHooks = new Set<HookName>(['shareAppMessage', 'shareTimeline', 'addToFavorites', 'saveExitState']);
const safeHostMethods = [
  'triggerEvent',
  'createSelectorQuery',
  'createIntersectionObserver',
  'createMediaQueryObserver',
  'selectComponent',
  'selectAllComponents',
  'selectOwnerComponent',
  'getRelationNodes',
  'getTabBar',
  'getPageId',
  'animate',
  'clearAnimation',
  'getOpenerEventChannel',
] as const;

const isContainer = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
/** Structural equality of plain native property data. Any other object may have changed in place. */
function sameData(a: unknown, b: unknown, seen = new Set<object>()): boolean {
  if (Object.is(a, b)) return a === null || typeof a !== 'object';
  if (!isContainer(a) || !isContainer(b) || Array.isArray(a) !== Array.isArray(b)) return false;
  if (seen.has(a)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  seen.add(a);
  try {
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(b, key) || !sameData(a[key], b[key], seen)) return false;
    }
    return true;
  } finally {
    seen.delete(a);
  }
}
function copyData(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (!isContainer(value)) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const result: unknown[] = new Array(value.length);
    seen.set(value, result);
    for (let i = 0; i < value.length; i++) result[i] = copyData(value[i], seen);
    return result;
  }
  const result: Record<string, unknown> = Object.create(null);
  seen.set(value, result);
  for (const key of Object.keys(value)) result[key] = copyData(value[key], seen);
  return result;
}

function mount(
  host: MiniInstance,
  kind: Scope['kind'],
  setup: () => Bindings | void,
  createProps?: () => State['updateProps'],
  pageConfig?: PageConfig,
): void {
  states.get(host)?.dispose();
  const scope: Scope = { kind, host, hooks: new Map(), pageConfig };
  let disposeRoot = () => {};
  let updateProps: State['updateProps'];
  const methods = new Map<string, { installed: Hook; prior: PropertyDescriptor | undefined }>();
  let disposed = false;
  const state: State = {
    scope,
    dispose() {
      if (disposed) return;
      disposed = true;
      scope.disposed = true;
      try { disposeRoot(); }
      finally {
        // Newest first: removing the last-added member keeps the host's shape fast.
        for (const [key, saved] of [...methods].reverse()) {
          if ((host as unknown as Methods)[key] !== saved.installed) continue;
          if (saved.prior) Object.defineProperty(host, key, saved.prior);
          else delete (host as unknown as Methods)[key];
        }
        if (states.get(host) === state) states.delete(host);
      }
    },
  };
  states.set(host, state);
  try {
    // A page/component must not become a child of an unrelated render owner.
    runWithOwner(null, () => createRoot(dispose => {
      disposeRoot = dispose;
      setContext(hostContext, scope);
      scope.owner = getOwner();
      updateProps = createProps?.();
      state.updateProps = updateProps;
      const previous = currentScope;
      let bindings: Bindings | void;
      currentScope = scope;
      try { bindings = setup(); }
      finally { currentScope = previous; }
      for (const [key, method] of Object.entries(bindings?.methods ?? {})) {
        checkKey(key);
        if (reservedMethods.has(key) || key in host) {
          throw new TypeError(`Method shadows an existing binding or native member: ${key}`);
        }
        if (typeof method !== 'function') throw new TypeError(`methods.${key} must be a function`);
        const installed = function (this: MiniInstance, ...args: unknown[]) {
          if (disposed) return;
          return runWithOwner(null, () => method.apply(host, args));
        };
        methods.set(key, { installed, prior: Object.getOwnPropertyDescriptor(host, key) });
        Object.defineProperty(host, key, { value: installed, configurable: true, writable: true });
      }
    }));
  } catch (error) {
    state.dispose();
    throw error;
  }
}

function emit(host: MiniInstance, name: HookName, ...args: unknown[]): void {
  const scope = states.get(host)?.scope;
  if (!scope || scope.disposed) return;
  const live = scope.hooks.get(name);
  if (!live || !live.length) return;
  for (const hook of [...live]) {
    if (scope.disposed || !live.includes(hook)) continue;
    runWithOwner(null, () => hook.apply(host, args));
  }
}
function emitFirst<T>(host: MiniInstance, name: HookName, fallback: () => T, ...args: unknown[]): T {
  const scope = states.get(host)?.scope;
  if (!scope || scope.disposed) return fallback();
  const list = scope.hooks.get(name);
  if (!list || !list.length) return fallback();
  const result = runWithOwner(null, () => list[0]!.apply(host, args));
  return result === undefined ? fallback() : (result as T);
}
function hook(name: HookName, callback: Hook, kind?: Scope['kind']): void {
  const scope = inheritedScope();
  const label = `on${name[0]!.toUpperCase()}${name.slice(1)}`;
  if (!scope || (kind && scope.kind !== kind)) {
    throw new Error(`${label} must be registered synchronously in ${kind ?? 'page/component'} setup`);
  }
  if (scope.disposed) return;
  const list = scope.hooks.get(name) ?? [];
  if (DEV) {
    const flag = scope.kind === 'page' ? gatedPageHooks[name] : undefined;
    if (flag && scope.pageConfig?.[flag] !== true) {
      console.warn(
        `[solid-mini] ${label} was registered, but PageConfig.${flag} is not enabled; WeChat will not trigger this hook.`,
      );
    }
    if (returnHooks.has(name) && list.length > 0) {
      console.warn(
        `[solid-mini] ${label} was registered more than once on the same page; only the first registered callback's return value will be used.`,
      );
    }
  }
  list.push(callback);
  scope.hooks.set(name, list);
  // Hooks of the host's own owner end with the scope itself.
  const owner = getOwner();
  if (owner && owner !== scope.owner) onCleanup(() => {
    const index = list.indexOf(callback);
    if (index !== -1) list.splice(index, 1);
  });
}

/** Renderer entry points restore the host scope when a deferred child mounts. */
export function captureHostScope(): <T>(run: () => T) => T {
  const scope = inheritedScope();
  if (!scope) throw new Error('A renderer must mount inside a page/component');
  return run => {
    const previous = currentScope;
    currentScope = scope;
    try { return run(); }
    finally { currentScope = previous; }
  };
}
/** Internal: run after each effective native property change; returns its removal. */
export function onNativeProps(run: () => void): () => void {
  const scope = inheritedScope();
  if (!scope) throw new Error('A renderer must mount inside a page/component');
  if (scope.disposed) return () => {};
  (scope.props ??= new Set()).add(run);
  return () => { scope.props!.delete(run); };
}
export const onLoad = (fn: (query: Query) => unknown): void => hook('load', fn, 'page');
export const onReady = (fn: () => unknown): void => hook('ready', fn);
export const onShow = (fn: () => unknown): void => hook('show', fn);
export const onHide = (fn: () => unknown): void => hook('hide', fn);
export const onUnload = (fn: () => unknown): void => hook('unload', fn, 'page');
export const onPullDownRefresh = (fn: () => unknown): void => hook('pullDownRefresh', fn, 'page');
export const onReachBottom = (fn: () => unknown): void => hook('reachBottom', fn, 'page');
export const onPageScroll = (fn: (option: PageScrollOption) => unknown): void => hook('pageScroll', fn, 'page');
export const onShareAppMessage = (fn: (option: ShareAppMessageOption) => ShareAppMessageContent | void): void => hook('shareAppMessage', fn, 'page');
export const onShareTimeline = (fn: () => ShareTimelineContent | void): void => hook('shareTimeline', fn, 'page');
export const onAddToFavorites = (fn: (option: AddToFavoritesOption) => AddToFavoritesContent | void): void => hook('addToFavorites', fn, 'page');
export const onResize = (fn: (option: ResizeOption) => unknown): void => hook('resize', fn);
export const onTabItemTap = (fn: (option: TabItemTapOption) => unknown): void => hook('tabItemTap', fn, 'page');
export const onSaveExitState = (fn: () => SaveExitStateResult | void): void => hook('saveExitState', fn, 'page');
export const onRouteDone = (fn: () => unknown): void => hook('routeDone', fn);
export const onAttached = (fn: () => unknown): void => hook('attached', fn, 'component');
export const onDetached = (fn: () => unknown): void => hook('detached', fn, 'component');
export const onMove = (fn: () => unknown): void => hook('move', fn, 'component');
export const onError = (fn: (error: unknown) => unknown): void => hook('error', fn, 'component');
export function useInstance(): MiniInstance {
  const scope = inheritedScope();
  if (!scope) throw new Error('useInstance must be called synchronously in setup');
  return scope.host;
}
/** Returns a safe host context with native methods bound to the host, excluding setData/groupSetData. */
export function useHostContext(): HostContext {
  const scope = inheritedScope();
  if (!scope) throw new Error('useHostContext must be called synchronously in setup');
  if (scope.safeContext) return scope.safeContext;
  const host = scope.host as unknown as Record<string, unknown>;
  const context: Record<string, unknown> = {};
  for (const key of safeHostMethods) {
    const member = host[key];
    if (typeof member === 'function') {
      context[key] = (...args: unknown[]) => {
        if (scope.disposed) return undefined;
        return member.apply(scope.host, args);
      };
    }
  }
  return (scope.safeContext = Object.freeze(context) as HostContext);
}

declare const Page: (options: Record<string, unknown>) => unknown;
declare const Component: (options: Record<string, unknown>) => unknown;

/** Registers a native WeChat Page host. TSX pages enter through mountPage. */
export function definePage(setup: (query: Query) => Bindings | void, config: PageConfig = {}): void {
  if (typeof Page !== 'function') throw new Error('WeChat Page global is unavailable');
  const pageConfig: PageConfig = {
    listenPageScroll: config.listenPageScroll === true,
    canShareToOthers: config.canShareToOthers === true,
    canShareToTimeline: config.canShareToTimeline === true,
  };
  const definition: Record<string, unknown> = {
    data: {},
    onLoad(this: MiniInstance, query: Query) {
      mount(this, 'page', () => setup(query), undefined, pageConfig);
      try { emit(this, 'load', query); }
      catch (error) { states.get(this)?.dispose(); throw error; }
    },
    onReady(this: MiniInstance) { emit(this, 'ready'); },
    onShow(this: MiniInstance) { emit(this, 'show'); },
    onHide(this: MiniInstance) { emit(this, 'hide'); },
    onUnload(this: MiniInstance) {
      try { emit(this, 'unload'); }
      finally { states.get(this)?.dispose(); }
    },
    onPullDownRefresh(this: MiniInstance) { emit(this, 'pullDownRefresh'); },
    onReachBottom(this: MiniInstance) { emit(this, 'reachBottom'); },
    onAddToFavorites(this: MiniInstance, option: AddToFavoritesOption) {
      return emitFirst(this, 'addToFavorites', () => ({}), option);
    },
    onResize(this: MiniInstance, option: ResizeOption) { emit(this, 'resize', option); },
    onTabItemTap(this: MiniInstance, option: TabItemTapOption) { emit(this, 'tabItemTap', option); },
    onSaveExitState(this: MiniInstance) {
      return emitFirst(this, 'saveExitState', () => ({ data: undefined }));
    },
    onRouteDone(this: MiniInstance) { emit(this, 'routeDone'); },
  };
  if (pageConfig.listenPageScroll) {
    definition.onPageScroll = function (this: MiniInstance, option: PageScrollOption) {
      emit(this, 'pageScroll', option);
    };
  }
  if (pageConfig.canShareToOthers) {
    definition.onShareAppMessage = function (this: MiniInstance, option: ShareAppMessageOption) {
      return emitFirst(this, 'shareAppMessage', () => ({}), option);
    };
  }
  if (pageConfig.canShareToTimeline) {
    definition.onShareTimeline = function (this: MiniInstance) {
      return emitFirst(this, 'shareTimeline', () => ({}));
    };
  }
  Page(definition);
}

type PropertyType = StringConstructor | NumberConstructor | BooleanConstructor | ArrayConstructor | ObjectConstructor | null;
export type PropertyDeclaration = PropertyType | { type: PropertyType; value?: unknown; optionalTypes?: PropertyType[] };
type PropertyValue<P> = P extends { type: infer T } ? PropertyValue<T>
  : P extends StringConstructor ? string
  : P extends NumberConstructor ? number
  : P extends BooleanConstructor ? boolean
  : P extends ArrayConstructor ? unknown[]
  : P extends ObjectConstructor ? Record<string, unknown>
  : unknown;
export type ComponentProps<P> = { readonly [K in keyof P]: PropertyValue<P[K]> };
export interface ComponentOptions<P extends Record<string, PropertyDeclaration>> extends RuntimeOptions {
  properties?: P;
  options?: Record<string, unknown>;
  behaviors?: string[];
  externalClasses?: string[];
  relations?: Record<string, ComponentRelation>;
  /** Compiler-declared initial native data. */
  data?: Record<string, unknown>;
  setup: (props: ComponentProps<P>) => Bindings | void;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
/** Native options copied away from the caller's objects; unsafe keys still throw, callbacks stay references. */
function copyNativeOption(value: unknown, label: string, seen = new Set<object>()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError(`${label} cannot contain circular references`);
    seen.add(value);
    const result = value.map((item, index) => copyNativeOption(item, `${label}[${index}]`, seen));
    seen.delete(value);
    return result;
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) throw new TypeError(`${label} cannot contain circular references`);
    seen.add(value);
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (unsafeNames.has(key)) throw new TypeError(`Unsafe component option key in ${label}: ${key}`);
      result[key] = copyNativeOption(item, `${label}.${key}`, seen);
    }
    seen.delete(value);
    return result;
  }
  return value;
}
/** Native property observers feed a signal; setup runs once per attached instance. */
export function defineComponent<P extends Record<string, PropertyDeclaration> = {}>(options: ComponentOptions<P>): void {
  if (typeof Component !== 'function') throw new Error('WeChat Component global is unavailable');
  let behaviors: string[] | undefined;
  if (options.behaviors !== undefined) {
    if (!Array.isArray(options.behaviors) || options.behaviors.some(item => typeof item !== 'string')) {
      throw new TypeError('Component behaviors must be an array of strings');
    }
    behaviors = [...options.behaviors];
  }
  let externalClasses: string[] | undefined;
  if (options.externalClasses !== undefined) {
    if (!Array.isArray(options.externalClasses) || options.externalClasses.some(item => typeof item !== 'string')) {
      throw new TypeError('Component externalClasses must be an array of strings');
    }
    externalClasses = [...options.externalClasses];
  }
  let relations: Record<string, ComponentRelation> | undefined;
  if (options.relations !== undefined) {
    if (!isPlainRecord(options.relations)) {
      throw new TypeError('Component relations must be a plain object');
    }
    relations = {};
    for (const [target, relation] of Object.entries(options.relations)) {
      if (unsafeNames.has(target)) throw new TypeError(`Unsafe component relation key: ${target}`);
      if (!isPlainRecord(relation)) throw new TypeError(`Component relations[${JSON.stringify(target)}] must be a plain object`);
      relations[target] = copyNativeOption(relation, `relations[${JSON.stringify(target)}]`) as ComponentRelation;
    }
  }
  let componentOptions: Record<string, unknown> | undefined;
  if (options.options !== undefined) {
    if (!isPlainRecord(options.options)) {
      throw new TypeError('Component options must be a plain object');
    }
    componentOptions = copyNativeOption(options.options, 'options') as Record<string, unknown>;
  }
  const declarations = (options.properties ?? {}) as Record<string, PropertyDeclaration>;
  const propertyNames = Object.keys(declarations);
  for (const key of propertyNames) checkKey(key);
  const isScalarProperty = (declaration: PropertyDeclaration | undefined): boolean => {
    const types = declaration && typeof declaration === 'object'
      ? [declaration.type, ...(declaration.optionalTypes ?? [])] : [declaration];
    return types.length > 0 && types.every(type => type === String || type === Number || type === Boolean);
  };
  const scalarProperties = new Set(propertyNames.filter(key => isScalarProperty(declarations[key])));
  const observe = function (this: MiniInstance) {
    const state = states.get(this);
    if (!state || state.scope.disposed) return;
    state.updateProps?.(this.properties!);
  };
  Component({
    data: { ...options.data },
    properties: declarations,
    options: componentOptions,
    ...(behaviors !== undefined ? { behaviors } : {}),
    ...(externalClasses !== undefined ? { externalClasses } : {}),
    ...(relations !== undefined ? { relations } : {}),
    // Scalar properties only need their top-level path; containers keep deep wildcards.
    observers: propertyNames.length ? Object.fromEntries(propertyNames.map(key =>
      [scalarProperties.has(key) ? key : `${key}.**`, observe])) : {},
    lifetimes: {
      attached(this: MiniInstance) {
        let props: ComponentProps<P>;
        mount(this, 'component', () => options.setup(props), () => {
          // Most instances only read properties outside tracking (WXML draws them):
          // a property gets its signal, and the equality check that guards it, on
          // its first tracked read. One signal per property keeps dependents of
          // one property still when another changes.
          let signals: Record<string, ReturnType<typeof createSignal<{ value: unknown }>>> | undefined;
          let seen: Record<string, unknown>;
          const getters = Object.create(null);
          for (const key of propertyNames) {
            Object.defineProperty(getters, key, { enumerable: true, get: () => {
              let signal = signals?.[key];
              if (!signal) {
                if (!getObserver()) return this.properties![key];
                signals ??= (seen = Object.create(null), Object.create(null));
                seen[key] = copyData(this.properties![key]);
                signal = signals![key] = runWithOwner(null, () => createSignal({ value: this.properties![key] }));
              }
              return signal[0]().value;
            } });
          }
          props = getters;
          return next => {
            const scope = states.get(this)?.scope;
            if (!scope || scope.disposed) return;
            const listeners = scope.props;
            if (!signals && !listeners) return;
            runWithOwner(null, () => {
              for (const key in signals) {
                // Native re-sets object properties on every parent update; equal data is not a change.
                if (scalarProperties.has(key)) {
                  if (Object.is(next[key], seen[key])) continue;
                  seen[key] = next[key];
                } else {
                  if (sameData(next[key], seen[key])) continue;
                  seen[key] = copyData(next[key]);
                }
                signals![key]![1]({ value: next[key] });
              }
              if (listeners) for (const listener of listeners) listener();
            });
          };
        });
        try { emit(this, 'attached'); }
        catch (error) { states.get(this)?.dispose(); throw error; }
      },
      ready(this: MiniInstance) { emit(this, 'ready'); },
      moved(this: MiniInstance) { emit(this, 'move'); },
      detached(this: MiniInstance) {
        try { emit(this, 'detached'); }
        finally { states.get(this)?.dispose(); }
      },
      error(this: MiniInstance, error: unknown) { emit(this, 'error', error); },
    },
    pageLifetimes: {
      show(this: MiniInstance) { emit(this, 'show'); },
      hide(this: MiniInstance) { emit(this, 'hide'); },
      resize(this: MiniInstance, option: ResizeOption) { emit(this, 'resize', option); },
      routeDone(this: MiniInstance) { emit(this, 'routeDone'); },
    },
  });
}
