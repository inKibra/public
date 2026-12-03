import {
  clearImmediate,
  clearInterval,
  clearTimeout,
  setImmediate,
  setInterval,
  setTimeout,
} from 'node:timers';
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

type NativeAnimate = typeof Element.prototype.animate;

// A concrete URL keeps `window.location` valid for code that resolves relative
// URLs; tests that need a specific origin call `setTestDocumentUrl`.
if (typeof window === 'undefined') {
  GlobalRegistrator.register({ url: 'https://localhost/' });
}
// Keep the runner's clock in charge. Happy DOM batches zero-delay callbacks;
// restoring fake timers can discard its batch timer without clearing the batch,
// stranding subsequent callbacks (including Testing Library's async completion).
Object.assign(globalThis, {
  clearImmediate,
  clearInterval,
  clearTimeout,
  setImmediate,
  setInterval,
  setTimeout,
});
const canvases = new WeakMap<HTMLCanvasElement | OffscreenCanvas, Canvas>();
installDeterministicDom();

/**
 * Installs a deterministic `Element.prototype.animate`. Preserves the native
 * font set, or supplies a settled EventTarget-backed `document.fonts`.
 *
 * This module applies them on import, but a test file that registers happy-dom
 * itself afterwards replaces the DOM globals and discards them, which leaves
 * every Base UI popup stuck mid-transition. Such a file calls this from
 * `beforeEach` so the shims are present once every module body has run.
 * Idempotent.
 */
export function installDeterministicDom(): void {
  // Happy DOM has no canvas renderer. Use the real native 2D engine for text
  // measurement rather than inventing font metrics. This does not supply DOM
  // layout: browser geometry and visual contracts still belong to Playwright.
  const canvasContext = {
    configurable: true,
    writable: true,
    value(this: HTMLCanvasElement | OffscreenCanvas, contextId: string) {
      if (contextId !== '2d') return null;
      let canvas = canvases.get(this);
      if (!canvas) {
        canvas = createCanvas(this.width, this.height);
        canvases.set(this, canvas);
      }
      if (canvas.width !== this.width) canvas.width = this.width;
      if (canvas.height !== this.height) canvas.height = this.height;
      return canvas.getContext('2d');
    },
  };
  Object.defineProperty(
    HTMLCanvasElement.prototype,
    'getContext',
    canvasContext,
  );
  // Pretext prefers OffscreenCanvas when present; Happy DOM exposes that API
  // but, like its HTML canvas, supplies no rendering context.
  if (typeof OffscreenCanvas !== 'undefined') {
    Object.defineProperty(
      OffscreenCanvas.prototype,
      'getContext',
      canvasContext,
    );
  }
  if (!HTMLElement.prototype.getAnimations) {
    HTMLElement.prototype.getAnimations = () => [];
  }
  Element.prototype.animate = createDeterministicAnimate();
  const nativeFonts = document.fonts;
  if (typeof nativeFonts?.addEventListener === 'function') return;
  const settledFonts = new EventTarget();
  Object.defineProperties(settledFonts, {
    ready: { configurable: true, value: Promise.resolve() },
    status: { configurable: true, value: 'loaded' },
  });
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: settledFonts,
  });
}

/**
 * Happy DOM attaches its control object to `window` at runtime via
 * `GlobalRegistrator`, but its global type augmentation is not visible from
 * this package, so the shape is declared here. This module owns registration, so it
 * owns URL changes too — a test must never register happy-dom a second time.
 */
type HappyDomController = { setURL: (url: string) => void };

export function setTestDocumentUrl(url: string): void {
  const registeredWindow: { happyDOM?: HappyDomController } =
    window as unknown as { happyDOM?: HappyDomController };
  const controller = registeredWindow.happyDOM;
  if (!controller) {
    throw new Error(
      'happy-dom is not registered; import @inkibra/test-support/dom first.',
    );
  }
  controller.setURL(url);
}

function createDeterministicAnimate(): NativeAnimate {
  return function deterministicAnimate(
    this: Element,
    _keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ) {
    const element = this as HTMLElement;
    const duration =
      typeof options === 'number' ? options : Number(options?.duration ?? 0);
    const delay = typeof options === 'number' ? 0 : Number(options?.delay ?? 0);
    let storedTime: CSSNumberish | null = 0;

    const applyTime = (time: CSSNumberish | null) => {
      const numericTime = typeof time === 'number' ? time : Number(time ?? 0);
      const activeTime = Math.min(Math.max(numericTime - delay, 0), duration);
      const progress = duration > 0 ? activeTime / duration : 1;
      element.style.transform = `translateY(${Math.round(70 * (1 - progress))}px)`;
    };

    applyTime(storedTime);

    return {
      cancel: () => {
        storedTime = 0;
        applyTime(storedTime);
      },
      get currentTime() {
        return storedTime;
      },
      set currentTime(time: CSSNumberish | null) {
        storedTime = time;
        applyTime(time);
      },
      pause: () => undefined,
    } as Animation;
  } as NativeAnimate;
}
