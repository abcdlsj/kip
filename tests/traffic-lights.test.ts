import { describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { alignTrafficLightsOnMainThread } from "../src/bun/system/objc";

function parseRect(desc: string): { x: number; y: number; width: number; height: number } {
  const m = /\{\{\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\}\s*,\s*\{\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\}\}/.exec(desc);
  if (!m) throw new Error(`unexpected rect description: ${desc}`);
  return {
    x: Number(m[1]),
    y: Number(m[2]),
    width: Number(m[3]),
    height: Number(m[4]),
  };
}

describe("macOS traffic light alignment", () => {
  test("centers traffic lights on 52px header flush with top edge and preserves native pitch", () => {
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
    const send1 = ms([U, U, U], U);
    const sendInitWin = ms([U, U, F, F, F, F, U, U, FFIType.bool], U);
    const sendBool = ms([U, U, FFIType.bool], FFIType.void);
    const sendStr = ms([U, U, FFIType.cstring], U);
    const sendCStr = ms([U, U], FFIType.cstring);
    const kvc = (obj: bigint, k: string): string => {
      const ns = sendStr(cls("NSString"), sel("stringWithUTF8String:"), cstr(k)) as bigint;
      const v = send1(obj, sel("valueForKey:"), ns) as bigint;
      const d = send0(v, sel("description")) as bigint;
      return (sendCStr(d, sel("UTF8String")) as { toString(): string }).toString();
    };

    send0(cls("NSApplication"), sel("sharedApplication"));
    const raw = send0(cls("NSWindow"), sel("alloc")) as bigint;
    const mask = BigInt(1 | 2 | 4 | 8 | (1 << 15));
    const win = sendInitWin(
      raw,
      sel("initWithContentRect:styleMask:backing:defer:"),
      0,
      0,
      1180,
      780,
      mask,
      2n,
      false,
    ) as bigint;
    sendBool(win, sel("setTitlebarAppearsTransparent:"), true);
    send1(win, sel("setTitleVisibility:"), 1n);
    send0(win, sel("layoutIfNeeded"));

    expect(alignTrafficLightsOnMainThread(win, 52, 16)).toBe(true);

    const closeBtn = send1(win, sel("standardWindowButton:"), 0n) as bigint;
    const miniBtn = send1(win, sel("standardWindowButton:"), 1n) as bigint;
    const tb = send0(closeBtn, sel("superview")) as bigint;
    const container = send0(tb, sel("superview")) as bigint;
    const tf = send0(container, sel("superview")) as bigint;

    const cFrame = parseRect(kvc(container, "frame"));
    const tfBounds = parseRect(kvc(tf, "bounds"));
    const closeFrame = parseRect(kvc(closeBtn, "frame"));
    const miniFrame = parseRect(kvc(miniBtn, "frame"));

    expect(Math.abs(tfBounds.height - (cFrame.y + cFrame.height))).toBeLessThanOrEqual(0.5);
    expect(cFrame.height).toBeCloseTo(52, 1);

    const topFromContainer = cFrame.height - (closeFrame.y + closeFrame.height);
    const centerY = topFromContainer + closeFrame.height / 2;
    expect(Math.abs(centerY - 26)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(closeFrame.x - 16)).toBeLessThanOrEqual(0.5);

    const pitch = miniFrame.x - closeFrame.x;
    expect(pitch).toBeGreaterThanOrEqual(19);
    expect(pitch).toBeLessThanOrEqual(25);

    send0(win, sel("release"));
  });

  test("Sidebar and TopBar expose Electrobun drag-region classes and aligned 26px axis", () => {
    const root = join(import.meta.dir, "..");
    const sidebar = readFileSync(
      join(root, "src/webview/components/layout/Sidebar.tsx"),
      "utf8",
    );
    const topBar = readFileSync(
      join(root, "src/webview/components/layout/TopBar.tsx"),
      "utf8",
    );
    expect(sidebar).toContain("electrobun-webkit-app-region-drag");
    expect(sidebar).toContain("electrobun-webkit-app-region-no-drag");
    expect(sidebar).toContain("h-[52px]");
    expect(topBar).toContain("electrobun-webkit-app-region-drag");
    expect(topBar).toContain("electrobun-webkit-app-region-no-drag");
    expect(topBar).toContain("h-10");
    expect(topBar).toContain("pl-[86px]");
  });
});
