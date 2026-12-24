import {
  createComponent, createContext, merge, useContext,
  Errored as SolidErrored, Loading as SolidLoading, Reveal as SolidReveal,
  type Element,
} from 'solid-js';
import {
  createErrorBoundary as solidErrorBoundary, createLoadingBoundary as solidLoadingBoundary,
  createRevealOrder as solidRevealOrder, getOwner, onCleanup,
} from '@solidjs/signals';

const BoundaryRead = createContext(false);
// No owner can be inside a boundary while none is mounted: skip the context walk.
let activeBoundaries = 0;
export const readsBoundary = () => activeBoundaries > 0 && !!getOwner() && useContext(BoundaryRead);
export const activeBoundaryCount = () => activeBoundaries;

function assertAcyclicChildren(value: unknown, seen = new Set<unknown>()): void {
  if (!Array.isArray(value)) return;
  if (seen.has(value)) throw new TypeError('Circular data binding');
  seen.add(value);
  for (let i = 0; i < value.length; i++) assertAcyclicChildren(value[i], seen);
  seen.delete(value);
}

function boundaryChildren<T>(read: () => T): T {
  const hasOwner = !!getOwner();
  if (hasOwner) activeBoundaries++;
  let released = !hasOwner;
  const release = () => { if (!released) { released = true; activeBoundaries--; } };
  try {
    if (hasOwner) onCleanup(release);
    return createComponent(BoundaryRead, {
      value: true,
      get children() {
        const value = read();
        assertAcyclicChildren(value);
        return value as Element;
      },
    }) as T;
  } catch (error) {
    release();
    throw error;
  }
}

function adapt<P extends { children?: unknown }>(component: (props: P) => Element, props: P): Element {
  return createComponent(component, merge(props, {
    get children() { return boundaryChildren(() => props.children); },
  }) as P);
}

export const Errored: typeof SolidErrored = props => adapt(SolidErrored, props);
export const Loading: typeof SolidLoading = props => adapt(SolidLoading, props);
export const Reveal: typeof SolidReveal = props => adapt(SolidReveal, props);
export const createErrorBoundary: typeof solidErrorBoundary = (read, fallback) =>
  solidErrorBoundary(() => boundaryChildren(read), fallback);
export const createLoadingBoundary: typeof solidLoadingBoundary = (read, fallback, options) =>
  solidLoadingBoundary(() => boundaryChildren(read), fallback, options);
export const createRevealOrder: typeof solidRevealOrder = (read, options) =>
  solidRevealOrder(() => boundaryChildren(read), options);
