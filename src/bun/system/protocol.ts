/**
 * Custom URL scheme (`kip://`) parsing, Windows HKCU protocol registration,
 * and single-instance deep-link forwarding for platforms where the OS spawns a
 * second process on custom-scheme invocation.
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const KIP_URL_SCHEME = "kip";

export type KipDeepLink = {
  kind: "account-connect";
  serverUrl: string;
};

interface DeepLinkEndpoint {
  port: number;
  token: string;
  pid: number;
}

const ENDPOINT_FILENAME = "deep-link.json";

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

/**
 * Parses and validates a `kip://` deep link.
 *
 * Supported forms:
 * - `kip://account/connect?server=https%3A%2F%2Fid.example.com`
 * - `kip://connect?server=https%3A%2F%2Fid.example.com`
 *
 * Rejects non-https remote URLs (only localhost/loopback may use http://) and
 * URLs carrying embedded credentials.
 */
export function parseKipDeepLink(rawUrl: string): KipDeepLink | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol.toLowerCase() !== `${KIP_URL_SCHEME}:`) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  const isAccountConnect =
    (host === "account" && (path === "/connect" || path === "")) ||
    (host === "connect" && path === "");

  if (!isAccountConnect) return null;

  const rawServer = (parsed.searchParams.get("server") ?? "").trim();
  if (!rawServer) return null;

  let server: URL;
  try {
    server = new URL(rawServer);
  } catch {
    return null;
  }

  if (server.username || server.password) return null;
  if (server.protocol !== "https:") {
    if (server.protocol !== "http:" || !isLoopbackHost(server.hostname)) {
      return null;
    }
  }

  const normalized = `${server.origin}${server.pathname}`.replace(/\/+$/, "");
  return { kind: "account-connect", serverUrl: normalized };
}

/** Extracts the first `kip://` argument from process argv, if present. */
export function extractDeepLinkFromArgv(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const trimmed = arg.trim();
    if (/^kip:\/\//i.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Resolves the packaged Windows launcher (`bin/launcher.exe`) adjacent to
 * `bin/bun.exe`. Returns null when running in development mode so dev runs do
 * not overwrite the installed protocol handler in the Windows registry.
 */
export function resolveWindowsLauncherPath(
  execPath: string = process.execPath,
): string | null {
  const launcher = join(dirname(execPath), "launcher.exe");
  return existsSync(launcher) ? launcher : null;
}

/**
 * Best-effort HKCU registration of `kip://` on Windows (no admin rights needed).
 * Safe no-op on macOS/Linux (macOS registers via Info.plist `CFBundleURLTypes`).
 */
export function registerWindowsProtocolHandler(
  execPath: string = process.execPath,
): boolean {
  if (process.platform !== "win32") return false;
  const launcher = resolveWindowsLauncherPath(execPath);
  if (!launcher) return false;

  const baseKey = `HKCU\\Software\\Classes\\${KIP_URL_SCHEME}`;
  const commandKey = `${baseKey}\\shell\\open\\command`;
  const commands: string[][] = [
    ["reg", "add", baseKey, "/ve", "/t", "REG_SZ", "/d", "URL:Kip Protocol", "/f"],
    ["reg", "add", baseKey, "/v", "URL Protocol", "/t", "REG_SZ", "/d", "", "/f"],
    [
      "reg",
      "add",
      commandKey,
      "/ve",
      "/t",
      "REG_SZ",
      "/d",
      `"${launcher}" "%1"`,
      "/f",
    ],
  ];

  try {
    for (const cmd of commands) {
      const result = Bun.spawnSync(cmd, {
        stdout: "ignore",
        stderr: "ignore",
      });
      if (result.exitCode !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Attempts to forward a deep-link URL to an already-running Kip instance via
 * its local loopback endpoint. Returns true if the running instance accepted it.
 */
export async function forwardDeepLinkToRunningInstance(
  dataDir: string,
  rawUrl: string,
  timeoutMs = 800,
): Promise<boolean> {
  const endpointPath = join(dataDir, ENDPOINT_FILENAME);
  if (!existsSync(endpointPath)) return false;

  let endpoint: DeepLinkEndpoint;
  try {
    const parsed = JSON.parse(readFileSync(endpointPath, "utf8")) as Partial<DeepLinkEndpoint>;
    if (
      typeof parsed.port !== "number" ||
      parsed.port <= 0 ||
      typeof parsed.token !== "string" ||
      !parsed.token
    ) {
      return false;
    }
    endpoint = {
      port: parsed.port,
      token: parsed.token,
      pid: typeof parsed.pid === "number" ? parsed.pid : 0,
    };
  } catch {
    return false;
  }

  try {
    const resp = await fetch(`http://127.0.0.1:${endpoint.port}/open-url`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kip-token": endpoint.token,
      },
      body: JSON.stringify({ url: rawUrl }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export interface DeepLinkServerHandle {
  port: number;
  dispose: () => void;
}

/**
 * Starts a loopback-only authenticated listener so secondary Windows/Linux
 * launches invoked via `kip://` can hand off the URL to the active Kip window.
 */
export function startDeepLinkServer(
  dataDir: string,
  onUrl: (rawUrl: string) => void,
): DeepLinkServerHandle | null {
  const token = randomBytes(16).toString("hex");
  const endpointPath = join(dataDir, ENDPOINT_FILENAME);

  try {
    mkdirSync(dataDir, { recursive: true });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method !== "POST" || url.pathname !== "/open-url") {
          return new Response("Not found", { status: 404 });
        }
        if (req.headers.get("x-kip-token") !== token) {
          return new Response("Unauthorized", { status: 401 });
        }
        try {
          const body = (await req.json()) as { url?: unknown };
          if (typeof body.url !== "string" || !body.url.trim()) {
            return new Response("Bad request", { status: 400 });
          }
          onUrl(body.url);
          return Response.json({ ok: true });
        } catch {
          return new Response("Bad request", { status: 400 });
        }
      },
    });

    const port = server.port ?? 0;
    const payload: DeepLinkEndpoint = { port, token, pid: process.pid };
    writeFileSync(endpointPath, JSON.stringify(payload), { mode: 0o600 });

    return {
      port,
      dispose: () => {
        try {
          void server.stop(true);
        } catch {
          // Ignore stop errors on shutdown.
        }
        try {
          if (existsSync(endpointPath)) {
            const current = JSON.parse(
              readFileSync(endpointPath, "utf8"),
            ) as Partial<DeepLinkEndpoint>;
            if (current.token === token) {
              rmSync(endpointPath, { force: true });
            }
          }
        } catch {
          // Best-effort cleanup.
        }
      },
    };
  } catch {
    return null;
  }
}
