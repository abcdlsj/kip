import { describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  framesEqual,
  NOTCH_ANIMATION_BEHAVIOR,
  resolveNotchWindowFrame,
  STATUS_WINDOW_LEVEL,
  syncWindowFrame,
  type NotchWindowFrame,
} from "../src/bun/system/notch-geometry";
import { setPropertiesOnMainThread } from "../src/bun/system/objc";

describe("Notch indicator and NSWindow scalar properties", () => {
  test("uses status window level 27 and NSWindowAnimationBehaviorNone", () => {
    expect(STATUS_WINDOW_LEVEL).toBe(27);
    expect(NOTCH_ANIMATION_BEHAVIOR).toBe(2);
  });

  test("setPropertiesOnMainThread sets animationBehavior, ignoresMouseEvents, level, and hasShadow on NSWindow", () => {
    if (process.platform !== "darwin") return;

    dlopen("/System/Library/Frameworks/AppKit.framework/AppKit", {
      NSApplicationLoad: { args: [], returns: FFIType.bool },
    });
    const objc = dlopen("/usr/lib/libobjc.A.dylib", {
      objc_getClass: { args: [FFIType.cstring], returns: FFIType.u64 },
      sel_registerName: { args: [FFIType.cstring], returns: FFIType.u64 },
    }).symbols;
    const U = FFIType.u64;
    const F = FFIType.f64;
    const cstr = (s: string) => Buffer.from(`${s}\0`);
    const cls = (n: string) => BigInt(objc.objc_getClass(cstr(n)));
    const sel = (n: string) => BigInt(objc.sel_registerName(cstr(n)));
    const ms = (args: FFIType[], returns: FFIType) =>
      dlopen("/usr/lib/libobjc.A.dylib", { objc_msgSend: { args, returns } })
        .symbols.objc_msgSend as (...a: unknown[]) => unknown;
    const send0 = ms([U, U], U);
    const sendBool0 = ms([U, U], FFIType.bool);
    const sendInitWin = ms([U, U, F, F, F, F, U, U, FFIType.bool], U);

    send0(cls("NSApplication"), sel("sharedApplication"));
    const raw = send0(cls("NSWindow"), sel("alloc")) as bigint;
    const win = sendInitWin(
      raw,
      sel("initWithContentRect:styleMask:backing:defer:"),
      0,
      0,
      250,
      38,
      0n,
      2n,
      false,
    ) as bigint;

    try {
      setPropertiesOnMainThread(win, {
        level: STATUS_WINDOW_LEVEL,
        hasShadow: 0,
        animationBehavior: NOTCH_ANIMATION_BEHAVIOR,
        ignoresMouseEvents: 1,
      });

      expect(Number(send0(win, sel("level")))).toBe(27);
      expect(Boolean(sendBool0(win, sel("hasShadow")))).toBe(false);
      expect(Number(send0(win, sel("animationBehavior")))).toBe(2);
      expect(Boolean(sendBool0(win, sel("ignoresMouseEvents")))).toBe(true);

      setPropertiesOnMainThread(win, {
        ignoresMouseEvents: 0,
        animationBehavior: undefined,
      });
      expect(Boolean(sendBool0(win, sel("ignoresMouseEvents")))).toBe(false);
      expect(Number(send0(win, sel("animationBehavior")))).toBe(2);
    } finally {
      send0(win, sel("release"));
    }
  });

  test("position frame helpers flip AppKit Y and deduplicate unchanged frames", () => {
    const frame = resolveNotchWindowFrame(
      { x: 631, y: 944, width: 250, height: 38, fromAppKit: true },
      982,
    );
    expect(frame).toEqual({ x: 631, y: 0, width: 250, height: 38 });
    expect(framesEqual(frame, { x: 631.2, y: 0, width: 250, height: 38 })).toBe(
      true,
    );
    expect(framesEqual(frame, { x: 632, y: 0, width: 250, height: 38 })).toBe(
      false,
    );

    const calls: NotchWindowFrame[] = [];
    const target = {
      setFrame(x: number, y: number, width: number, height: number) {
        calls.push({ x, y, width, height });
      },
    };

    // Cached initial frame matches next -> skips redundant setFrame.
    let cached: NotchWindowFrame | null = frame;
    cached = syncWindowFrame(target, cached, {
      x: 631,
      y: 0,
      width: 250,
      height: 38,
    });
    expect(calls).toHaveLength(0);

    // Geometry change (e.g., display switch) applies setFrame once and updates cache.
    const moved: NotchWindowFrame = { x: 835, y: 0, width: 250, height: 32 };
    cached = syncWindowFrame(target, cached, moved);
    expect(calls).toEqual([moved]);

    // Subsequent identical position() call is skipped again.
    cached = syncWindowFrame(target, cached, { ...moved });
    expect(calls).toHaveLength(1);
    expect(cached).toEqual(moved);
  });

  test("main and plugin HTML shells apply cached/system theme synchronously before first paint", () => {
    const root = join(import.meta.dir, "..");
    for (const rel of [
      "src/webview/index.html",
      "src/webview/plugins/gemini2api/index.html",
    ]) {
      const html = readFileSync(join(root, rel), "utf8");
      expect(html).not.toContain('data-theme="light"');
      expect(html).toContain('localStorage.getItem("kip.theme")');
      expect(html).toContain("(prefers-color-scheme: dark)");
      expect(html).toContain("document.documentElement.dataset.theme");
    }
  });
});
