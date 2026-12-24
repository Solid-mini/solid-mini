import type { Element as SolidElement } from 'solid-js';
import type { MiniEvent } from './runtime.js';

/** Types only. The compiler must consume JSX before JavaScript is emitted. */
export namespace JSX {
  export type Element = SolidElement;
  export interface ElementChildrenAttribute { children: {} }
  type EventHandler = (event: MiniEvent) => unknown;
  type EventPair<Name extends string> = { [K in `on${Name}` | `catch${Name}`]?: EventHandler };
  export type Attributes = {
    children?: SolidElement;
    id?: string;
    class?: string;
    style?: string;
    slot?: string;
    hidden?: boolean;
    onTap?: EventHandler;
    catchTap?: EventHandler;
    onLongPress?: EventHandler;
    catchLongPress?: EventHandler;
    onInput?: EventHandler;
    catchInput?: EventHandler;
    onChange?: EventHandler;
    catchChange?: EventHandler;
    onConfirm?: EventHandler;
    catchConfirm?: EventHandler;
    onFocus?: EventHandler;
    catchFocus?: EventHandler;
    onBlur?: EventHandler;
    catchBlur?: EventHandler;
    onTouchStart?: EventHandler;
    catchTouchStart?: EventHandler;
    onTouchMove?: EventHandler;
    catchTouchMove?: EventHandler;
    onTouchEnd?: EventHandler;
    catchTouchEnd?: EventHandler;
    onTouchCancel?: EventHandler;
    catchTouchCancel?: EventHandler;
    onScroll?: EventHandler;
    catchScroll?: EventHandler;
    onScrollToUpper?: EventHandler;
    catchScrollToUpper?: EventHandler;
    onScrollToLower?: EventHandler;
    catchScrollToLower?: EventHandler;
    [name: `data-${string}`]: string | number | boolean | undefined;
  };
  export interface IntrinsicElements {
    view: Attributes & { 'hover-class'?: string; 'hover-stop-propagation'?: boolean; 'hover-start-time'?: number; 'hover-stay-time'?: number };
    text: Attributes & { selectable?: boolean; 'user-select'?: boolean; space?: string; decode?: boolean };
    button: Attributes & {
      disabled?: boolean; loading?: boolean; type?: string; size?: string; plain?: boolean;
      'form-type'?: string; 'open-type'?: string; 'hover-class'?: string;
    } & EventPair<
      'GetPhoneNumber' | 'AgreePrivacyAuthorization' | 'GetRealtimePhoneNumber' |
      'GetUserInfo' | 'Contact' | 'OpenSetting' | 'LaunchApp' | 'ChooseAvatar' | 'Error'
    >;
    input: Attributes & {
      value?: string | number; placeholder?: string; 'placeholder-class'?: string; 'cursor-spacing'?: number;
      type?: string; password?: boolean; disabled?: boolean; maxlength?: number; focus?: boolean;
      'confirm-type'?: string; name?: string;
    };
    textarea: Attributes & {
      value?: string; placeholder?: string; 'placeholder-class'?: string; 'cursor-spacing'?: number;
      disabled?: boolean; maxlength?: number; 'auto-height'?: boolean; focus?: boolean; fixed?: boolean; name?: string;
    };
    image: Attributes & {
      src?: string; mode?: string; 'lazy-load'?: boolean; 'show-menu-by-longpress'?: boolean;
    } & EventPair<'Load' | 'Error'>;
    'scroll-view': Attributes & {
      'scroll-y'?: boolean; 'scroll-x'?: boolean; 'scroll-top'?: number | string; 'scroll-left'?: number | string;
      'scroll-into-view'?: string; 'scroll-with-animation'?: boolean; 'enable-flex'?: boolean; enhanced?: boolean;
      'show-scrollbar'?: boolean; 'lower-threshold'?: number; 'upper-threshold'?: number;
    };
    form: Attributes & { onSubmit?: EventHandler; catchSubmit?: EventHandler; onReset?: EventHandler; catchReset?: EventHandler };
    picker: Attributes & {
      mode?: string; range?: unknown[]; 'range-key'?: string; value?: unknown; disabled?: boolean;
      start?: string; end?: string; fields?: string; name?: string;
      onCancel?: EventHandler; catchCancel?: EventHandler;
    };
    'picker-view': Attributes & { value?: number[]; 'indicator-style'?: string; 'indicator-class'?: string; 'mask-style'?: string; 'mask-class'?: string };
    'picker-view-column': Attributes;
    swiper: Attributes & {
      'indicator-dots'?: boolean; 'indicator-color'?: string; 'indicator-active-color'?: string;
      autoplay?: boolean; current?: number; interval?: number; duration?: number; circular?: boolean; vertical?: boolean;
    } & EventPair<'Transition' | 'AnimationFinish'>;
    'swiper-item': Attributes & { 'item-id'?: string };
    navigator: Attributes & {
      url?: string; 'open-type'?: string; delta?: number; target?: string; 'hover-class'?: string;
    } & EventPair<'Success' | 'Fail' | 'Complete'>;
    switch: Attributes & { checked?: boolean; disabled?: boolean; type?: string; color?: string; name?: string };
    checkbox: Attributes & { value?: string; disabled?: boolean; checked?: boolean; color?: string };
    'checkbox-group': Attributes & { name?: string };
    radio: Attributes & { value?: string; checked?: boolean; disabled?: boolean; color?: string };
    'radio-group': Attributes & { name?: string };
    slider: Attributes & {
      min?: number; max?: number; step?: number; disabled?: boolean; value?: number;
      color?: string; 'selected-color'?: string; 'active-color'?: string; 'background-color'?: string;
      'show-value'?: boolean; name?: string; onChanging?: EventHandler; catchChanging?: EventHandler;
    };
    progress: Attributes & {
      percent?: number; 'show-info'?: boolean; 'border-radius'?: number | string; 'stroke-width'?: number | string;
      color?: string; 'active-color'?: string; 'background-color'?: string; active?: boolean;
    };
    label: Attributes & { for?: string };
    'rich-text': Attributes & { nodes?: unknown; space?: string };
    canvas: Attributes & { type?: string; 'canvas-id'?: string; 'disable-scroll'?: boolean } & EventPair<'Error'>;
    video: Attributes & {
      src?: string; poster?: string; controls?: boolean; autoplay?: boolean; loop?: boolean; muted?: boolean;
      'object-fit'?: string;
    } & EventPair<'Play' | 'Pause' | 'Ended' | 'TimeUpdate' | 'Error'>;
    'web-view': Attributes & { src?: string } & EventPair<'Message' | 'Load' | 'Error'>;
    'cover-view': Attributes & { 'scroll-top'?: number | string };
    'cover-image': Attributes & { src?: string } & EventPair<'Load' | 'Error'>;
    'movable-area': Attributes & { 'scale-area'?: boolean };
    'movable-view': Attributes & {
      direction?: string; inertia?: boolean; 'out-of-bounds'?: boolean; x?: number | string; y?: number | string;
      disabled?: boolean; scale?: boolean; 'scale-min'?: number; 'scale-max'?: number; 'scale-value'?: number;
    };
    'page-container': Attributes & {
      show?: boolean; duration?: number; 'z-index'?: number; overlay?: boolean; position?: string; round?: boolean;
      'close-on-slide-down'?: boolean; 'overlay-style'?: string; 'custom-style'?: string;
    } & EventPair<'Enter' | 'Leave' | 'AfterEnter' | 'AfterLeave'>;
    'root-portal': Attributes & { enable?: boolean };
    block: { children?: SolidElement; slot?: string };
    slot: { name?: string };
  }
}

type UpperLetter =
  | 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L' | 'M'
  | 'N' | 'O' | 'P' | 'Q' | 'R' | 'S' | 'T' | 'U' | 'V' | 'W' | 'X' | 'Y' | 'Z';

/** Extend IntrinsicElements with an explicit registered native component tag. */
export type NativeAttributes<Props = {}> = JSX.Attributes & Props & {
  [event: `on${UpperLetter}${string}`]: ((event: MiniEvent) => unknown) | undefined;
  [event: `catch${UpperLetter}${string}`]: ((event: MiniEvent) => unknown) | undefined;
};
