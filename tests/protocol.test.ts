import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractDeepLinkFromArgv,
  forwardDeepLinkToRunningInstance,
  parseKipDeepLink,
  resolveWindowsLauncherPath,
  startDeepLinkServer,
} from "../src/bun/system/protocol";

describe("kip:// custom URL scheme protocol", () => {
  test("parses valid account connect deep links and normalizes trailing slash", () => {
    expect(
      parseKipDeepLink(
        "kip://account/connect?server=https%3A%2F%2Fid.example.com%2F",
      ),
    ).toEqual({
      kind: "account-connect",
      serverUrl: "https://id.example.com",
    });

    expect(
      parseKipDeepLink("kip://connect?server=https://id.example.com/sub/"),
    ).toEqual({
      kind: "account-connect",
      serverUrl: "https://id.example.com/sub",
    });

    expect(
      parseKipDeepLink("kip://account/connect?server=http://127.0.0.1:8787"),
    ).toEqual({
      kind: "account-connect",
      serverUrl: "http://127.0.0.1:8787",
    });
  });

  test("rejects malformed, non-https remote, or credential-bearing URLs", () => {
    expect(parseKipDeepLink("")).toBeNull();
    expect(parseKipDeepLink("https://id.example.com")).toBeNull();
    expect(parseKipDeepLink("kip://unknown/path?server=https://id.example.com")).toBeNull();
    expect(parseKipDeepLink("kip://account/connect")).toBeNull();
    expect(
      parseKipDeepLink("kip://account/connect?server=http://id.example.com"),
    ).toBeNull();
    expect(
      parseKipDeepLink(
        "kip://account/connect?server=https://user:pass@id.example.com",
      ),
    ).toBeNull();
  });

  test("extracts first kip:// URL from argv", () => {
    expect(
      extractDeepLinkFromArgv([
        "launcher.exe",
        "--flag",
        "kip://account/connect?server=https://id.example.com",
      ]),
    ).toBe("kip://account/connect?server=https://id.example.com");
    expect(extractDeepLinkFromArgv(["launcher.exe", "https://example.com"])).toBeNull();
  });

  test("resolves Windows launcher.exe adjacent to execPath only when present", () => {
    const dir = mkdtempSync(join(tmpdir(), "kip-launcher-"));
    try {
      const fakeBun = join(dir, "bun.exe");
      writeFileSync(fakeBun, "");
      expect(resolveWindowsLauncherPath(fakeBun)).toBeNull();

      const fakeLauncher = join(dir, "launcher.exe");
      writeFileSync(fakeLauncher, "");
      expect(resolveWindowsLauncherPath(fakeBun)).toBe(fakeLauncher);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("forwards deep links over authenticated loopback server and cleans up endpoint", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kip-dl-"));
    const received: string[] = [];
    const handle = startDeepLinkServer(dir, (url) => received.push(url));
    expect(handle).not.toBeNull();

    try {
      const endpointPath = join(dir, "deep-link.json");
      expect(existsSync(endpointPath)).toBe(true);

      // Wrong token must be rejected
      const unauth = await fetch(`http://127.0.0.1:${handle!.port}/open-url`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kip-token": "wrong-token",
        },
        body: JSON.stringify({
          url: "kip://account/connect?server=https://id.example.com",
        }),
      });
      expect(unauth.status).toBe(401);

      // Valid forwarder delivers URL
      const ok = await forwardDeepLinkToRunningInstance(
        dir,
        "kip://account/connect?server=https://id.example.com",
      );
      expect(ok).toBe(true);
      expect(received).toEqual([
        "kip://account/connect?server=https://id.example.com",
      ]);

      handle!.dispose();
      expect(existsSync(endpointPath)).toBe(false);
    } finally {
      handle?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
