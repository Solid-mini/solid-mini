import { createEffect, createSignal, DEV, getOwner, onCleanup, runWithOwner, untrack, type Accessor } from '@solidjs/signals';

const marker = Symbol('solid-mini.global-context');
const registry = new Map<string, GlobalContext<unknown>>();

interface GlobalContextStore<T> {
  readonly defaultValue: T;
  readonly read: Accessor<T>;
  readonly write: (value: T, force?: boolean) => void;
  activeProvider: symbol | undefined;
  activeRead: Accessor<T> | undefined;
  synced: boolean;
  readUnsynced: boolean;
  readingUnsynced: boolean;
}

export interface GlobalContext<T> {
  readonly defaultValue: T;
  readonly key?: string;
  /** @internal */
  readonly [marker]: GlobalContextStore<T>;
}

/**
 * Creates a cross-component reactive context backed by a Solid signal.
 * Pass a stable `key` when the context module is imported by separately bundled
 * entries (pages/components) so they share one store via the shared runtime.
 */
export function createGlobalContext<T>(defaultValue: T, key?: string): GlobalContext<T> {
  if (key !== undefined) {
    if (typeof key !== 'string' || !key) {
      throw new TypeError('createGlobalContext key must be a non-empty string');
    }
    const existing = registry.get(key);
    if (existing) {
      if (DEV && !Object.is(existing.defaultValue, defaultValue)) {
        console.warn(
          `[solid-mini] GlobalContext key "${key}" already exists with a different defaultValue; returning the existing context.`,
        );
      }
      return existing as GlobalContext<T>;
    }
  }
  const [getBox, setBox] = runWithOwner(null, () =>
    createSignal<{ value: T; force: boolean }>(
      { value: defaultValue, force: false },
      { equals: (prev, next) => !next.force && Object.is(prev.value, next.value), ownedWrite: true },
    ),
  );
  const store: GlobalContextStore<T> = {
    defaultValue,
    read: () => {
      const box = getBox();
      if (store.activeRead && !store.synced && !store.readingUnsynced) {
        store.readingUnsynced = true;
        try {
          const initial = untrack(store.activeRead);
          store.readUnsynced = true;
          return initial;
        } catch {
          return box.value;
        } finally {
          store.readingUnsynced = false;
        }
      }
      return box.value;
    },
    write: (value, force = false) => { setBox({ value, force }); },
    activeProvider: undefined,
    activeRead: undefined,
    synced: false,
    readUnsynced: false,
    readingUnsynced: false,
  };
  const context: GlobalContext<T> = Object.freeze(
    key !== undefined ? { defaultValue, key, [marker]: store } : { defaultValue, [marker]: store },
  );
  if (key !== undefined) registry.set(key, context as GlobalContext<unknown>);
  return context;
}

/** Consumes a global context as a fine-grained Accessor, or registers the current owner as its active provider. */
export function useGlobalContext<T>(context: GlobalContext<T>): Accessor<T>;
export function useGlobalContext<T>(context: GlobalContext<T>, source: T | Accessor<T>): Accessor<T>;
export function useGlobalContext<T>(context: GlobalContext<T>, ...args: [] | [T | Accessor<T>]): Accessor<T> {
  if (!context || typeof context !== 'object' || !(marker in context)) {
    throw new TypeError('useGlobalContext requires a context created by createGlobalContext');
  }
  const store = context[marker];
  if (args.length === 0) return store.read;
  const owner = getOwner();
  if (!owner) {
    throw new Error('useGlobalContext provider must be called synchronously inside a reactive owner');
  }
  if (store.activeProvider !== undefined) {
    if (DEV) {
      console.warn(
        '[solid-mini] Multiple active providers detected for a GlobalContext; ignoring conflicting provider writes.',
      );
    }
    return store.read;
  }
  const provider = Symbol('solid-mini.global-context.provider');
  const source = args[0] as T | Accessor<T>;
  const readSource: Accessor<T> = typeof source === 'function'
    ? (source as Accessor<T>)
    : () => source;
  store.activeProvider = provider;
  store.activeRead = readSource;
  store.synced = false;
  store.readUnsynced = false;
  createEffect(() => {
    try {
      return readSource();
    } catch (err) {
      if (store.activeProvider === provider && !store.synced && store.readUnsynced) {
        store.readUnsynced = false;
        runWithOwner(null, () => store.write(store.defaultValue, true));
      }
      throw err;
    }
  }, next => {
    if (store.activeProvider !== provider) return;
    const forceSync = !store.synced && store.readUnsynced;
    store.synced = true;
    store.readUnsynced = false;
    store.write(next, forceSync);
  });
  onCleanup(() => {
    if (store.activeProvider !== provider) return;
    const forceRevert = !store.synced && store.readUnsynced;
    store.activeProvider = undefined;
    store.activeRead = undefined;
    store.synced = false;
    store.readUnsynced = false;
    runWithOwner(null, () => store.write(store.defaultValue, forceRevert));
  });
  return store.read;
}
