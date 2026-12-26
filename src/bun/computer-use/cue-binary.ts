import { isAbsolute, resolve } from "node:path";
import type { McpServerConfig } from "../../shared/types";
import { getDataDir } from "../storage/db";

export const CUE_SERVER_ID = "cue-computer-use";

function isDefaultCommand(command?: string): boolean {
  return !command || command === "cue-mcp" || command === "cue-mcp.exe";
}

/** Share the same lookup between the settings panel and every stdio connection. */
export function detectCueBinary(
  options: {
    explicitPath?: string;
    dataDir?: string;
    env?: Record<string, string | undefined>;
    which?: (bin: string) => string | null;
  } = {},
): string | null {
  const command = options.explicitPath?.trim();
  const which = options.which ?? ((bin: string) => Bun.which(bin));
  // Never silently replace a custom executable with a different program.
  if (command && !isDefaultCommand(command)) {
    return isAbsolute(command) ? Bun.which(command) : which(command);
  }

  const envBin = (options.env ?? process.env).KIP_CUE_MCP_BIN?.trim();
  const override = envBin && Bun.which(resolve(envBin));
  if (override) return override;
  const filename = process.platform === "win32" ? "cue-mcp.exe" : "cue-mcp";
  const local = resolve(options.dataDir ?? getDataDir(), "bin", filename);
  return Bun.which(local) ?? which("cue-mcp");
}

/** A preset enabled before installation can still have a bare command on disk. */
export function resolveCueLaunchConfig(
  config: McpServerConfig,
  dataDir: string,
): McpServerConfig {
  if (
    config.transport !== "stdio" ||
    (config.preset !== "cue" && config.id !== CUE_SERVER_ID) ||
    !isDefaultCommand(config.command)
  ) {
    return config;
  }
  const command = detectCueBinary({ dataDir });
  return command ? { ...config, command } : config;
}
