/**
 * Pure notch indicator window constants and frame math, kept separate from
 * Electrobun imports so unit tests can verify geometry without booting the host runtime.
 */

/** Above menu bar status items (kCGStatusWindowLevel = 25, +2 = 27). */
export const STATUS_WINDOW_LEVEL = 27;
/** NSWindowAnimationBehaviorNone: suppress implicit macOS window zoom/fade on show/hide. */
export const NOTCH_ANIMATION_BEHAVIOR = 2;

export interface NotchPlacement {
  x: number;
  /** Target bottom-left Y in AppKit screen coordinates (when fromAppKit is true), or top-left Y otherwise. */
  y: number;
  width: number;
  height: number;
  fromAppKit: boolean;
}

export interface NotchWindowFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function resolveNotchWindowFrame(
  placement: NotchPlacement,
  refScreenHeight: number | null,
): NotchWindowFrame {
  let electrobunY = placement.y;
  if (placement.fromAppKit) {
    electrobunY =
      refScreenHeight !== null
        ? Math.round(refScreenHeight - placement.y - placement.height)
        : 0;
  }
  return {
    x: Math.round(placement.x),
    y: Math.round(electrobunY),
    width: Math.round(placement.width),
    height: Math.round(placement.height),
  };
}

export function framesEqual(
  a: NotchWindowFrame | null,
  b: NotchWindowFrame,
): boolean {
  if (!a) return false;
  return (
    Math.abs(a.x - b.x) <= 0.5 &&
    Math.abs(a.y - b.y) <= 0.5 &&
    Math.abs(a.width - b.width) <= 0.5 &&
    Math.abs(a.height - b.height) <= 0.5
  );
}

/**
 * Applies `nextFrame` only when it differs from `lastFrame`, avoiding redundant
 * WindowServer frame updates on repeated show/position calls.
 */
export function syncWindowFrame(
  target: {
    setFrame: (x: number, y: number, width: number, height: number) => void;
  },
  lastFrame: NotchWindowFrame | null,
  nextFrame: NotchWindowFrame,
): NotchWindowFrame {
  if (framesEqual(lastFrame, nextFrame)) return lastFrame!;
  target.setFrame(nextFrame.x, nextFrame.y, nextFrame.width, nextFrame.height);
  return nextFrame;
}
