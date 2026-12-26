import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ToolInterceptor } from "../src/bun/agent/tool-interceptor";
import { classifyExternalTool } from "../src/bun/agent/tool-policy";
import {
  attachToolPolicyMeta,
  type AnyToolDefinition,
} from "../src/bun/agent/tool-registry";
import {
  CUE_REPO_URL,
  CUE_SERVER_ID,
  checkComputerUsePermissions,
  cueInstallHint,
  detectCueBinary,
  getCuePresetStatus,
  requestCuePermission,
  setCuePresetEnabled,
} from "../src/bun/computer-use/cue";
import { McpManager } from "../src/bun/mcp/manager";
import type { ToolApprovalPayload } from "../src/shared/types";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kip-cue-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cue Computer Use preset & permission boundary", () => {
  test.each([
    ["accessibility", "Accessibility"],
    ["screenRecording", "ScreenCapture"],
  ] as const)("requests only %s and opens its privacy pane", (key, pane) => {
    const calls: string[] = [];
    requestCuePermission(
      key,
      (url) => {
        calls.push(url);
        return true;
      },
      "darwin",
      (permission) => {
        calls.push(permission);
        return false;
      },
    );
    expect(calls).toEqual([
      key,
      `x-apple.systempreferences:com.apple.preference.security?Privacy_${pane}`,
    ]);
  });

  test("does not navigate after direct approval or invoke macOS for invalid requests", () => {
    let prompts = 0;
    let opened = 0;
    const approve = () => {
      prompts++;
      return true;
    };
    const open = () => {
      opened++;
      return true;
    };
    requestCuePermission("screenRecording", open, "darwin", approve);
    expect(() =>
      requestCuePermission("accessibility", open, "linux", approve),
    ).toThrow();
    expect(() =>
      requestCuePermission("other" as never, open, "darwin", approve),
    ).toThrow();
    expect(prompts).toBe(1);
    expect(opened).toBe(0);
  });

  test("falls back to Settings if the native request is unavailable", () => {
    const unavailable = () => {
      throw new Error("missing symbol");
    };
    let opened = "";
    requestCuePermission(
      "accessibility",
      (url) => {
        opened = url;
        return true;
      },
      "darwin",
      unavailable,
    );
    expect(opened).toEndWith("?Privacy_Accessibility");
    expect(() =>
      requestCuePermission(
        "screenRecording",
        () => false,
        "darwin",
        unavailable,
      ),
    ).toThrow("Screen & System Audio Recording");
  });

  test("reports macOS Accessibility and Screen Recording guidance when denied", () => {
    const denied = checkComputerUsePermissions({
      platform: "darwin",
      accessibility: () => "denied",
      screenRecording: () => "denied",
    });
    expect(denied.accessibility).toBe("denied");
    expect(denied.screenRecording).toBe("denied");
    expect(denied.guidance).toHaveLength(2);
    expect(denied.guidance[0]).toContain("Accessibility");
    expect(denied.guidance[1]).toContain("Screen Recording");

    const granted = checkComputerUsePermissions({
      platform: "darwin",
      accessibility: () => "granted",
      screenRecording: () => "granted",
    });
    expect(granted.guidance).toHaveLength(0);

    const linux = checkComputerUsePermissions({ platform: "linux" });
    expect(linux.accessibility).toBe("not_applicable");
    expect(linux.screenRecording).toBe("not_applicable");
  });

  test("the copied command installs cue-mcp in Kip's binary directory", () => {
    expect(cueInstallHint(join(homedir(), ".kip"))).toBe(
      `cargo install --root "$HOME/.kip" --git ${CUE_REPO_URL} cue-mcp`,
    );
    const dir = join(makeTempDir(), "Kip data");
    expect(cueInstallHint(dir)).toBe(
      `cargo install --root '${dir}' --git ${CUE_REPO_URL} cue-mcp`,
    );
  });

  test("detects cue-mcp binary from dataDir/bin, env, or PATH", () => {
    const dir = makeTempDir();
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const fakeBin = join(
      binDir,
      process.platform === "win32" ? "cue-mcp.exe" : "cue-mcp",
    );
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });

    expect(detectCueBinary({ dataDir: dir, env: {}, which: () => null })).toBe(
      fakeBin,
    );
    expect(
      detectCueBinary({
        explicitPath: "cue-mcp",
        dataDir: dir,
        env: {},
        which: () => null,
      }),
    ).toBe(fakeBin);
    expect(
      detectCueBinary({
        explicitPath: join(dir, "missing"),
        dataDir: dir,
        env: {},
      }),
    ).toBeNull();
    expect(
      detectCueBinary({
        dataDir: makeTempDir(),
        env: {},
        which: () => fakeBin,
      }),
    ).toBe(fakeBin);
    if (process.platform !== "win32") {
      const textFile = join(dir, "not-executable");
      writeFileSync(textFile, "not executable", { mode: 0o644 });
      expect(
        detectCueBinary({ explicitPath: textFile, dataDir: dir, env: {} }),
      ).toBeNull();
    }
    expect(
      detectCueBinary({
        dataDir: makeTempDir(),
        env: { KIP_CUE_MCP_BIN: fakeBin },
        which: () => null,
      }),
    ).toBe(fakeBin);
  });

  test("one-click setCuePresetEnabled persists high-risk cue-computer-use MCP server", async () => {
    const dir = makeTempDir();
    const manager = new McpManager({ dataDir: dir });

    const initial = getCuePresetStatus(manager, {
      dataDir: dir,
      permissionOverrides: {
        platform: "darwin",
        accessibility: () => "granted",
        screenRecording: () => "denied",
      },
    });
    expect(initial.configured).toBe(false);
    expect(initial.installHint).toBe(cueInstallHint(dir));
    expect(initial.enabled).toBe(false);
    expect(initial.permissions.screenRecording).toBe("denied");

    const enabled = await setCuePresetEnabled(
      manager,
      { enabled: true, binaryPath: "/nonexistent/cue-mcp" },
      {
        dataDir: dir,
        permissionOverrides: {
          platform: "darwin",
          accessibility: () => "granted",
          screenRecording: () => "granted",
        },
      },
    );
    expect(enabled.configured).toBe(true);
    expect(enabled.enabled).toBe(true);
    expect(enabled.serverId).toBe(CUE_SERVER_ID);

    const savedCfg = manager.getConfig(CUE_SERVER_ID);
    expect(savedCfg?.preset).toBe("cue");
    expect(savedCfg?.highRisk).toBe(true);
    expect(savedCfg?.transport).toBe("stdio");

    const disabled = await setCuePresetEnabled(
      manager,
      { enabled: false },
      { dataDir: dir },
    );
    expect(disabled.enabled).toBe(false);
    await manager.dispose();
  });

  test("ToolInterceptor enforces high-risk approval on cue actions and refuses session allowlist", async () => {
    expect(
      classifyExternalTool("mcp__cue_computer_use__click_element", {
        source: "mcp",
        originalName: "click_element",
        highRiskServer: true,
      }),
    ).toEqual({ risk: "high-risk", isMutation: true });

    expect(
      classifyExternalTool("mcp__cue_computer_use__list_windows", {
        source: "mcp",
        originalName: "list_windows",
        highRiskServer: true,
        readOnlyHint: true,
      }),
    ).toEqual({ risk: "standard", isMutation: false });

    expect(
      classifyExternalTool("mcp__docs__search", {
        source: "mcp",
        originalName: "search",
        readOnlyHint: true,
      }),
    ).toEqual({ risk: "safe", isMutation: false });

    const dir = makeTempDir();
    const approvals: ToolApprovalPayload[] = [];
    const interceptor = new ToolInterceptor({
      workspaceRoot: dir,
      threadId: "th_cue",
      policy: "read-only-auto",
      requestApproval: (payload) => {
        approvals.push(payload);
        // Even if the caller tries `rememberForSession: true`, high-risk must never be remembered.
        interceptor.resolveApproval(payload.toolCallId, true, true);
      },
    });

    const clickTool = attachToolPolicyMeta(
      {
        name: "mcp__cue_computer_use__click_element",
        label: "cue Computer Use: click_element",
        description: "Click a UI element",
        parameters: { type: "object", properties: {} } as never,
        execute: async () => ({
          content: [{ type: "text", text: "clicked" }],
          details: {},
        }),
      } as AnyToolDefinition,
      {
        source: "mcp",
        serverId: CUE_SERVER_ID,
        originalName: "click_element",
        highRiskServer: true,
      },
    );

    const wrapped = interceptor.wrap(clickTool);
    await wrapped.execute(
      "call_1",
      { app: "Safari", target: "Submit" } as never,
      undefined,
      undefined as never,
      undefined as never,
    );
    await wrapped.execute(
      "call_2",
      { app: "Safari", target: "Submit" } as never,
      undefined,
      undefined as never,
      undefined as never,
    );

    // Both calls must prompt because high-risk actions are never session-allowlisted.
    expect(approvals).toHaveLength(2);
    expect(approvals[0]!.risk).toBe("high-risk");
    expect(approvals[0]!.commandOrPath).toContain(
      "cue-computer-use/click_element",
    );
  });
});
