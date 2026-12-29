/**
 * Compile-time account feature resolver for Kip.
 *
 * Open-source builds keep the account feature disabled by default with zero
 * hardcoded personal domains. Self-hosters and personal builds opt in at build
 * time using the same local-config convention as `macos-codesign`:
 *
 *   1. `KIP_ACCOUNT_URL` env var
 *   2. `ACCOUNT_URL` env var
 *   3. `~/.config/account/url` (local untracked file, ignored in CI)
 *
 * Pass `ACCOUNT_URL=off` (or `0`, `false`, `none`) to force an open-source
 * build even when `~/.config/account/url` exists on the machine.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DISABLE_VALUES = new Set(["0", "off", "false", "none"]);

export interface AccountBuildConfig {
  enabled: boolean;
  serverUrl: string;
  source: "KIP_ACCOUNT_URL" | "ACCOUNT_URL" | "config_file" | "disabled";
}

export interface ResolveAccountBuildOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  configPath?: string;
}

function readFirstUrlLine(filePath: string): string {
  if (!existsSync(filePath)) return "";
  try {
    const raw = readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      return trimmed;
    }
  } catch {
    return "";
  }
  return "";
}

function normalizeBuildAccountUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${label} "${raw}": expected an https:// or http:// URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Invalid ${label} "${raw}": protocol must be https: or http:.`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function resolveAccountBuildConfig(
  options: ResolveAccountBuildOptions = {},
): AccountBuildConfig {
  const env = options.env ?? process.env;
  const kipRaw = (env.KIP_ACCOUNT_URL ?? "").trim();
  if (kipRaw) {
    if (DISABLE_VALUES.has(kipRaw.toLowerCase())) {
      return { enabled: false, serverUrl: "", source: "disabled" };
    }
    return {
      enabled: true,
      serverUrl: normalizeBuildAccountUrl(kipRaw, "KIP_ACCOUNT_URL"),
      source: "KIP_ACCOUNT_URL",
    };
  }

  const globalRaw = (env.ACCOUNT_URL ?? "").trim();
  if (globalRaw) {
    if (DISABLE_VALUES.has(globalRaw.toLowerCase())) {
      return { enabled: false, serverUrl: "", source: "disabled" };
    }
    return {
      enabled: true,
      serverUrl: normalizeBuildAccountUrl(globalRaw, "ACCOUNT_URL"),
      source: "ACCOUNT_URL",
    };
  }

  const isCi = Boolean(env.CI && env.CI !== "0" && env.CI.toLowerCase() !== "false");
  if (!isCi) {
    const home = options.homeDir ?? homedir();
    const configPath =
      options.configPath ?? join(home, ".config", "account", "url");
    const fileRaw = readFirstUrlLine(configPath);
    if (fileRaw && !DISABLE_VALUES.has(fileRaw.toLowerCase())) {
      return {
        enabled: true,
        serverUrl: normalizeBuildAccountUrl(fileRaw, configPath),
        source: "config_file",
      };
    }
  }

  return { enabled: false, serverUrl: "", source: "disabled" };
}

export function resolveAccountBuildDefines(
  options: ResolveAccountBuildOptions = {},
): Record<string, string> {
  const cfg = resolveAccountBuildConfig(options);
  return {
    __KIP_ACCOUNT_ENABLED__: JSON.stringify(cfg.enabled),
    __KIP_ACCOUNT_SERVER_URL__: JSON.stringify(cfg.serverUrl),
  };
}
