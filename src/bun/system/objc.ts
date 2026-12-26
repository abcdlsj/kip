/**
 * Minimal Objective-C bridge for window tweaks Electrobun does not expose.
 * App code runs in a Bun worker while AppKit lives on the main thread, so
 * properties are applied with one KVC call performed on the main thread.
 *
 * Object pointers travel as u64 BigInts: tagged pointers (small NSNumbers,
 * short NSStrings) use the high bits and do not fit in a JS number.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

const LIBOBJC = "/usr/lib/libobjc.A.dylib";
const APPKIT = "/System/Library/Frameworks/AppKit.framework/AppKit";
type Id = bigint;
type Signature = { args: FFIType[]; returns: FFIType };
type MsgSend = (...args: unknown[]) => unknown;

let appKitLoaded = false;
function ensureAppKitLoaded(): void {
  if (appKitLoaded || process.platform !== "darwin") return;
  appKitLoaded = true;
  try {
    dlopen(APPKIT, { NSApplicationLoad: { args: [], returns: FFIType.bool } });
  } catch {
    // Already linked by Electrobun host binary.
  }
}

const runtime =
  process.platform === "darwin"
    ? dlopen(LIBOBJC, {
        objc_getClass: { args: [FFIType.cstring], returns: FFIType.u64 },
        sel_registerName: { args: [FFIType.cstring], returns: FFIType.u64 },
        objc_autoreleasePoolPush: { args: [], returns: FFIType.u64 },
        objc_autoreleasePoolPop: { args: [FFIType.u64], returns: FFIType.void },
      }).symbols
    : null;

// objc_msgSend must be called through a prototype that matches the method.
const senders = new Map<string, MsgSend>();
function msgSend(signature: Signature): MsgSend {
  const key = `${signature.args.join(",")}->${signature.returns}`;
  let sender = senders.get(key);
  if (!sender) {
    sender = dlopen(LIBOBJC, { objc_msgSend: signature }).symbols
      .objc_msgSend as MsgSend;
    senders.set(key, sender);
  }
  return sender;
}

const U = FFIType.u64;

function toId(value: unknown): Id {
  return typeof value === "bigint" ? value : BigInt(Number(value ?? 0));
}

function cstr(value: string): Buffer {
  return Buffer.from(`${value}\0`, "utf8");
}

function sel(name: string): Id {
  return toId(runtime!.sel_registerName(cstr(name)));
}

function cls(name: string): Id {
  return toId(runtime!.objc_getClass(cstr(name)));
}

function send(target: Id, selector: string, ...args: Id[]): Id {
  const sender = msgSend({ args: [U, U, ...args.map(() => U)], returns: U });
  return toId(sender(target, sel(selector), ...args));
}

function nsString(value: string): Id {
  const sender = msgSend({ args: [U, U, FFIType.cstring], returns: U });
  return toId(
    sender(cls("NSString"), sel("stringWithUTF8String:"), cstr(value)),
  );
}

function nsNumber(value: number): Id {
  const sender = msgSend({ args: [U, U, FFIType.i64], returns: U });
  return toId(
    sender(
      cls("NSNumber"),
      sel("numberWithLongLong:"),
      BigInt(Math.trunc(value)),
    ),
  );
}

/** Keep the autoreleased NSDictionary alive for one synchronous native call. */
export function withBooleanOption<T>(
  key: string,
  value: boolean,
  use: (options: bigint) => T,
): T {
  if (!runtime) throw new Error("Objective-C is unavailable");
  ensureAppKitLoaded();
  const pool = runtime.objc_autoreleasePoolPush();
  try {
    const number = msgSend({ args: [U, U, FFIType.bool], returns: U });
    const flag = toId(number(cls("NSNumber"), sel("numberWithBool:"), value));
    const options = send(
      cls("NSDictionary"),
      "dictionaryWithObject:forKey:",
      flag,
      nsString(key),
    );
    return use(options);
  } finally {
    runtime.objc_autoreleasePoolPop(pool);
  }
}

/** True when the pointer is an NSWindow (or subclass) instance. */
export function isNSWindow(window: unknown): boolean {
  if (!runtime || !window) return false;
  const nsWindow = cls("NSWindow");
  if (!nsWindow) return false;
  const sender = msgSend({ args: [U, U, U], returns: FFIType.bool });
  return Boolean(sender(toId(window), sel("isKindOfClass:"), nsWindow));
}

export interface WindowScalarProperties {
  level?: number;
  collectionBehavior?: number;
  hasShadow?: number;
  animationBehavior?: number;
  ignoresMouseEvents?: number;
  [key: string]: number | undefined;
}

/**
 * Sets scalar properties on an AppKit object from the main thread and waits
 * for it, e.g. `{ level: 27, hasShadow: 0, animationBehavior: 2, ignoresMouseEvents: 1 }`.
 * Keys must be KVC-compliant (invoking `setLevel:`, `setAnimationBehavior:`, `setIgnoresMouseEvents:`, etc.).
 */
export function setPropertiesOnMainThread(
  target: unknown,
  values: WindowScalarProperties,
): void {
  if (!runtime || !target) return;
  ensureAppKitLoaded();
  const entries = Object.entries(values).filter(
    (entry): entry is [string, number] => entry[1] !== undefined,
  );
  if (entries.length === 0) return;
  const pool = runtime.objc_autoreleasePoolPush();
  try {
    const dictionary = send(cls("NSMutableDictionary"), "dictionary");
    for (const [key, value] of entries) {
      send(dictionary, "setObject:forKey:", nsNumber(value), nsString(key));
    }
    const sender = msgSend({
      args: [U, U, U, U, FFIType.bool],
      returns: FFIType.void,
    });
    sender(
      toId(target),
      sel("performSelectorOnMainThread:withObject:waitUntilDone:"),
      sel("setValuesForKeysWithDictionary:"),
      dictionary,
      true,
    );
  } finally {
    runtime.objc_autoreleasePoolPop(pool);
  }
}

export interface AppKitRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenNotchInfo {
  frame: AppKitRect;
  visibleFrame: AppKitRect;
  safeAreaTop: number;
  auxLeft: AppKitRect | null;
  auxRight: AppKitRect | null;
}

function respondsTo(target: Id, selectorName: string): boolean {
  if (!target) return false;
  const sender = msgSend({ args: [U, U, U], returns: FFIType.bool });
  return Boolean(sender(target, sel("respondsToSelector:"), sel(selectorName)));
}

function nsStringToJs(str: Id): string | null {
  if (!str) return null;
  const sender = msgSend({ args: [U, U], returns: FFIType.cstring });
  const raw = sender(str, sel("UTF8String")) as { toString(): string } | null;
  return raw ? raw.toString() : null;
}

function kvcDescription(target: Id, key: string): string | null {
  if (!target || !respondsTo(target, key)) return null;
  const value = send(target, "valueForKey:", nsString(key));
  if (!value) return null;
  const desc = send(value, "description");
  return nsStringToJs(desc);
}

function parseRect(description: string | null): AppKitRect | null {
  if (!description) return null;
  const match =
    /\{\{\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\}\s*,\s*\{\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\}\}/.exec(
      description,
    );
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  const width = Number(match[3]);
  const height = Number(match[4]);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  return { x, y, width, height };
}

function parseEdgeTop(description: string | null): number {
  if (!description) return 0;
  const match = /\{\s*([-\d.]+)\s*,/.exec(description);
  const top = match ? Number(match[1]) : 0;
  return Number.isFinite(top) ? top : 0;
}

/**
 * Reads AppKit NSScreen geometry (including exact hardware notch metrics from
 * safeAreaInsets and auxiliaryTopLeft/RightArea) without struct-return FFI.
 */
export function getMacScreens(): ScreenNotchInfo[] {
  if (!runtime) return [];
  const pool = runtime.objc_autoreleasePoolPush();
  try {
    const nsScreen = cls("NSScreen");
    if (!nsScreen) return [];
    const screens = send(nsScreen, "screens");
    if (!screens) return [];
    const count = Number(send(screens, "count"));
    const result: ScreenNotchInfo[] = [];
    for (let i = 0; i < count; i += 1) {
      const screen = send(screens, "objectAtIndex:", BigInt(i));
      const frame = parseRect(kvcDescription(screen, "frame"));
      const visibleFrame = parseRect(kvcDescription(screen, "visibleFrame"));
      if (!frame || !visibleFrame) continue;
      const safeAreaTop = parseEdgeTop(
        kvcDescription(screen, "safeAreaInsets"),
      );
      const auxLeft = parseRect(kvcDescription(screen, "auxiliaryTopLeftArea"));
      const auxRight = parseRect(
        kvcDescription(screen, "auxiliaryTopRightArea"),
      );
      result.push({ frame, visibleFrame, safeAreaTop, auxLeft, auxRight });
    }
    return result;
  } catch {
    return [];
  } finally {
    runtime.objc_autoreleasePoolPop(pool);
  }
}

/**
 * Returns the AppKit frame height of the screen Electrobun's setWindowFrame
 * will use to flip Y (`window.screen ?? NSScreen.mainScreen`).
 */
export function getWindowReferenceScreenHeight(
  windowPtr: unknown,
): number | null {
  if (!runtime) return null;
  const pool = runtime.objc_autoreleasePoolPush();
  try {
    let screen = windowPtr ? send(toId(windowPtr), "screen") : 0n;
    if (!screen) {
      const nsScreen = cls("NSScreen");
      if (nsScreen) screen = send(nsScreen, "mainScreen");
    }
    const frame = parseRect(kvcDescription(screen, "frame"));
    return frame ? frame.height : null;
  } catch {
    return null;
  } finally {
    runtime.objc_autoreleasePoolPop(pool);
  }
}

function setViewFrameOnMainThread(
  view: Id,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const setFrameSel = sel("setFrame:");
  const sig = send(view, "methodSignatureForSelector:", setFrameSel);
  if (!sig) return;
  const inv = send(cls("NSInvocation"), "invocationWithMethodSignature:", sig);
  if (!inv) return;
  send(inv, "setTarget:", view);
  send(inv, "setSelector:", setFrameSel);
  const rectBuf = new Float64Array([x, y, width, height]);
  const setArg = msgSend({
    args: [U, U, FFIType.ptr, FFIType.i64],
    returns: FFIType.void,
  });
  setArg(inv, sel("setArgument:atIndex:"), ptr(rectBuf), 2n);
  send(inv, "retainArguments");
  const perform = msgSend({
    args: [U, U, U, U, FFIType.bool],
    returns: FFIType.void,
  });
  perform(
    inv,
    sel("performSelectorOnMainThread:withObject:waitUntilDone:"),
    sel("invoke"),
    0n,
    true,
  );
}

const NS_WINDOW_STYLE_MASK_TITLED = 1n;
const NS_WINDOW_STYLE_MASK_FULL_SCREEN = 1n << 14n;

/**
 * Aligns native macOS traffic lights vertically on `headerHeight` at `leftInset`
 * without attaching an NSToolbar (which inflates window corners on macOS 26 Tahoe)
 * and without Electrobun's relative `trafficLightOffset` delta/28pt clamp.
 */
export function alignTrafficLightsOnMainThread(
  windowPtr: unknown,
  headerHeight: number,
  leftInset: number,
): boolean {
  if (!runtime || !windowPtr) return false;
  ensureAppKitLoaded();
  const pool = runtime.objc_autoreleasePoolPush();
  try {
    const win = toId(windowPtr);
    if (!win || !isNSWindow(win)) return false;
    const styleMask = send(win, "styleMask");
    if ((styleMask & NS_WINDOW_STYLE_MASK_TITLED) === 0n) return false;
    if ((styleMask & NS_WINDOW_STYLE_MASK_FULL_SCREEN) !== 0n) return false;

    const closeBtn = send(win, "standardWindowButton:", 0n);
    const miniBtn = send(win, "standardWindowButton:", 1n);
    const zoomBtn = send(win, "standardWindowButton:", 2n);
    if (!closeBtn || !miniBtn || !zoomBtn) return false;

    const titlebarView = send(closeBtn, "superview");
    const container = titlebarView ? send(titlebarView, "superview") : 0n;
    const themeFrame = container ? send(container, "superview") : 0n;
    if (!titlebarView || !container || !themeFrame) return false;

    const cFrame = parseRect(kvcDescription(container, "frame"));
    const tfBounds = parseRect(kvcDescription(themeFrame, "bounds"));
    const closeFrame = parseRect(kvcDescription(closeBtn, "frame"));
    const miniFrame = parseRect(kvcDescription(miniBtn, "frame"));
    if (!cFrame || !tfBounds || !closeFrame || !miniFrame) return false;
    if (cFrame.height <= 0 || closeFrame.height <= 0) return false;

    const targetOriginY = tfBounds.height - headerHeight;
    if (
      Math.abs(cFrame.y - targetOriginY) > 0.5 ||
      Math.abs(cFrame.height - headerHeight) > 0.5
    ) {
      setViewFrameOnMainThread(
        container,
        cFrame.x,
        targetOriginY,
        cFrame.width,
        headerHeight,
      );
    }

    const tbBounds = parseRect(kvcDescription(titlebarView, "bounds"));
    if (!tbBounds) return false;
    const topInset = Math.round((headerHeight - closeFrame.height) / 2);
    const targetY = Math.round(tbBounds.height - topInset - closeFrame.height);
    const rawPitch = miniFrame.x - closeFrame.x;
    const pitch = rawPitch > 0 ? rawPitch : 20;

    const buttons: Id[] = [closeBtn, miniBtn, zoomBtn];
    for (let i = 0; i < buttons.length; i += 1) {
      const btn = buttons[i];
      if (!btn) continue;
      const bf = parseRect(kvcDescription(btn, "frame"));
      if (!bf) continue;
      const targetX = leftInset + pitch * i;
      if (Math.abs(bf.x - targetX) > 0.5 || Math.abs(bf.y - targetY) > 0.5) {
        setViewFrameOnMainThread(btn, targetX, targetY, bf.width, bf.height);
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    runtime.objc_autoreleasePoolPop(pool);
  }
}
