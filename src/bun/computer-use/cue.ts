/**
 * One-click `cue` Computer Use preset (`LURENYUANSHI/computer-use-everythings` /
 * `cue-mcp`) and macOS TCC permission boundary checks (Accessibility & Screen
 * Recording).
 *
 * Permission checks use synchronous, non-prompting native macOS APIs via
 * `bun:ffi` so querying status never pops an unexpected OS dialog.
 */
import { dlopen, FFIType } from "bun:ffi";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ComputerUsePermissions,
  CuePermission,
  CuePresetStatus,
  MacPermissionState,
  McpServerConfig,
} from "../../shared/types";
import type { McpManager } from "../mcp/manager";
import { getDataDir } from "../storage/db";
import { withBooleanOption } from "../system/objc";

export const CUE_SERVER_ID = "cue-computer-use";
export const CUE_REPO_URL =
  "https://github.com/LURENYUANSHI/computer-use-everythings";
export const CUE_DEFAULT_TIMEOUT_MS = 60_000;

// Cargo builds in release mode and installs into <root>/bin, where Kip looks
// even when a desktop launch doesn't inherit the user's shell PATH.
export function cueInstallHint(dataDir = getDataDir()): string {
  const root =
    dataDir === join(homedir(), ".kip")
      ? '"$HOME/.kip"'
      : process.platform === "win32"
        ? `'${dataDir.replaceAll("'", "''")}'`
        : `'${dataDir.replaceAll("'", "'\\''")}'`;
  return `cargo install --root ${root} --git ${CUE_REPO_URL} cue-mcp`;
}

const APP_SERVICES =
  "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices";
const CORE_GRAPHICS =
  "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics";

let axChecker: (() => boolean) | null | undefined;
let screenChecker: (() => boolean) | null | undefined;

function probeAccessibilityDarwin(): MacPermissionState {
  try {
    if (axChecker === undefined) {
      const lib = dlopen(APP_SERVICES, {
        AXIsProcessTrusted: { args: [], returns: FFIType.bool },
      });
      axChecker = () => Boolean(lib.symbols.AXIsProcessTrusted());
    }
    return axChecker ? (axChecker() ? "granted" : "denied") : "unknown";
  } catch {
    axChecker = null;
    return "unknown";
  }
}

function probeScreenRecordingDarwin(): MacPermissionState {
  try {
    if (screenChecker === undefined) {
      const lib = dlopen(CORE_GRAPHICS, {
        CGPreflightScreenCaptureAccess: { args: [], returns: FFIType.bool },
      });
      screenChecker = () =>
        Boolean(lib.symbols.CGPreflightScreenCaptureAccess());
    }
    return screenChecker ? (screenChecker() ? "granted" : "denied") : "unknown";
  } catch {
    screenChecker = null;
    return "unknown";
  }
}

export interface PermissionProbeOverrides {
  platform?: string;
  accessibility?: () => MacPermissionState;
  screenRecording?: () => MacPermissionState;
}

// Only a user click may call these APIs. A privacy pane alone may not list Kip
// until the process has actually asked macOS for the corresponding access.
function promptForAccess(permission: CuePermission): boolean {
  if (permission === "accessibility") {
    const lib = dlopen(APP_SERVICES, {
      AXIsProcessTrustedWithOptions: {
        args: [FFIType.u64],
        returns: FFIType.bool,
      },
    });
    try {
      return withBooleanOption("AXTrustedCheckOptionPrompt", true, (options) =>
        lib.symbols.AXIsProcessTrustedWithOptions(options),
      );
    } finally {
      lib.close();
    }
  }
  const lib = dlopen(CORE_GRAPHICS, {
    CGRequestScreenCaptureAccess: { args: [], returns: FFIType.bool },
  });
  try {
    return lib.symbols.CGRequestScreenCaptureAccess();
  } finally {
    lib.close();
  }
}

export function requestCuePermission(
  permission: CuePermission,
  openExternal: (url: string) => boolean,
  platform: NodeJS.Platform = process.platform,
  prompt = promptForAccess,
): void {
  if (platform !== "darwin")
    throw new Error("macOS permissions are unavailable.");
  if (permission !== "accessibility" && permission !== "screenRecording") {
    throw new Error("Unsupported cue permission.");
  }
  try {
    if (prompt(permission)) return;
  } catch {
    // A missing native symbol must not prevent manual access to the pane.
  }
  const pane =
    permission === "accessibility" ? "Accessibility" : "ScreenCapture";
  const url = `x-apple.systempreferences:com.apple.preference.security?Privacy_${pane}`;
  if (!openExternal(url)) {
    const label =
      permission === "accessibility"
        ? "Accessibility"
        : "Screen & System Audio Recording";
    throw new Error(
      `Open System Settings → Privacy & Security → ${label} and turn on Kip.`,
    );
  }
}

/**
 * Checks OS permissions required for host-level Computer Use without popping
 * intrusive OS prompts.
 */
export function checkComputerUsePermissions(
  overrides: PermissionProbeOverrides = {},
): ComputerUsePermissions {
  const platform = overrides.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      platform,
      accessibility: "not_applicable",
      screenRecording: "not_applicable",
      guidance: [],
    };
  }

  const accessibility = overrides.accessibility
    ? overrides.accessibility()
    : probeAccessibilityDarwin();
  const screenRecording = overrides.screenRecording
    ? overrides.screenRecording()
    : probeScreenRecordingDarwin();

  const guidance: string[] = [];
  if (accessibility === "denied") {
    guidance.push(
      "Grant Accessibility permission in System Settings -> Privacy & Security -> Accessibility for Kip (and cue-mcp) to inspect UI elements and send input.",
    );
  }
  if (screenRecording === "denied") {
    guidance.push(
      "Grant Screen Recording permission in System Settings -> Privacy & Security -> Screen & System Audio Recording for screenshots and visual verification.",
    );
  }

  return {
    platform,
    accessibility,
    screenRecording,
    guidance,
  };
}

/** Resolves the `cue-mcp` binary path from explicit override, env, `~/.kip/bin`, or PATH. */
export function detectCueBinary(options: {
  explicitPath?: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  which?: (bin: string) => string | null;
} = {}): string | null {
  const candidates: string[] = [];
  if (options.explicitPath?.trim()) {
    candidates.push(options.explicitPath.trim());
  }
  const envBin = (options.env ?? process.env).KIP_CUE_MCP_BIN?.trim();
  if (envBin) {
    candidates.push(envBin);
  }
  const dataDir = options.dataDir ?? getDataDir();
  const ext = process.platform === "win32" ? ".exe" : "";
  candidates.push(join(dataDir, "bin", `cue-mcp${ext}`));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  const whichFn = options.which ?? ((bin: string) => Bun.which(bin));
  return whichFn("cue-mcp") ?? null;
}

export function buildCueServerConfig(options: {
  enabled: boolean;
  binaryPath?: string;
  args?: string[];
  timeoutMs?: number;
}): McpServerConfig {
  const command = options.binaryPath?.trim() || "cue-mcp";
  return {
    id: CUE_SERVER_ID,
    name: "cue Computer Use",
    transport: "stdio",
    enabled: options.enabled,
    command,
    args: options.args ?? [],
    timeoutMs: options.timeoutMs ?? CUE_DEFAULT_TIMEOUT_MS,
    preset: "cue",
    highRisk: true,
  };
}

export function getCuePresetStatus(
  mcpManager: McpManager,
  options: {
    dataDir?: string;
    permissionOverrides?: PermissionProbeOverrides;
  } = {},
): CuePresetStatus {
  const existing = mcpManager.getConfig(CUE_SERVER_ID);
  const detected = detectCueBinary({
    explicitPath: existing?.command,
    dataDir: options.dataDir,
  });
  const binaryPath = detected ?? existing?.command ?? null;
  const binaryFound = detected !== null;

  return {
    enabled: Boolean(existing?.enabled),
    configured: Boolean(existing),
    serverId: CUE_SERVER_ID,
    binaryPath,
    binaryFound,
    repoUrl: CUE_REPO_URL,
    permissions: checkComputerUsePermissions(options.permissionOverrides),
    installHint: cueInstallHint(options.dataDir),
  };
}

export async function setCuePresetEnabled(
  mcpManager: McpManager,
  input: { enabled: boolean; binaryPath?: string; args?: string[] },
  options: {
    dataDir?: string;
    permissionOverrides?: PermissionProbeOverrides;
  } = {},
): Promise<CuePresetStatus> {
  const existing = mcpManager.getConfig(CUE_SERVER_ID);
  const detected = detectCueBinary({
    explicitPath: input.binaryPath ?? existing?.command,
    dataDir: options.dataDir,
  });
  const resolvedCommand =
    input.binaryPath?.trim() || detected || existing?.command || "cue-mcp";

  const nextConfig = buildCueServerConfig({
    enabled: input.enabled,
    binaryPath: resolvedCommand,
    args: input.args ?? existing?.args ?? [],
    timeoutMs: existing?.timeoutMs ?? CUE_DEFAULT_TIMEOUT_MS,
  });

  await mcpManager.saveServer(nextConfig);
  return getCuePresetStatus(mcpManager, options);
}
