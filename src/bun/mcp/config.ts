/**
 * Atomic JSON configuration store for MCP servers (`~/.kip/mcp.json`).
 *
 * Writes Kip's native `{ version: 1, servers: [...] }` layout and also accepts
 * standard `{ mcpServers: { <id>: { ... } } }` maps if edited by hand.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { McpServerConfig, McpTransportKind } from "../../shared/types";
import { getDataDir } from "../storage/db";

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
export const MIN_MCP_TIMEOUT_MS = 1_000;
export const MAX_MCP_TIMEOUT_MS = 300_000;

interface StoredMcpFile {
  version: 1;
  servers: McpServerConfig[];
}

export function getMcpConfigPath(dataDir = getDataDir()): string {
  return join(dataDir, "mcp.json");
}

export function sanitizeMcpSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function clampMcpTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MCP_TIMEOUT_MS;
  }
  return Math.min(
    MAX_MCP_TIMEOUT_MS,
    Math.max(MIN_MCP_TIMEOUT_MS, Math.round(value)),
  );
}

function normalizeStringMap(
  raw: unknown,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || v === undefined || v === null) continue;
    out[key] = String(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function inferTransport(raw: Record<string, unknown>): McpTransportKind {
  const explicit = raw.transport ?? raw.type;
  if (explicit === "stdio" || explicit === "http" || explicit === "sse") {
    return explicit;
  }
  if (explicit === "streamable-http" || explicit === "streamableHttp") {
    return "http";
  }
  if (typeof raw.url === "string" && raw.url.trim().length > 0) {
    return "http";
  }
  return "stdio";
}

export function validateMcpServerConfig(
  input: McpServerConfig,
): McpServerConfig {
  const id = sanitizeMcpSlug(input.id || input.name || "");
  if (!id) {
    throw new Error("MCP server id cannot be empty");
  }
  const name = (input.name ?? "").trim() || id;
  const transport = inferTransport(input as unknown as Record<string, unknown>);
  const enabled = input.enabled !== false;
  const timeoutMs = clampMcpTimeout(input.timeoutMs);

  const normalized: McpServerConfig = {
    id,
    name,
    transport,
    enabled,
    timeoutMs,
    ...(input.preset ? { preset: input.preset } : {}),
    ...(input.highRisk ? { highRisk: true } : {}),
  };

  if (transport === "stdio") {
    const command = (input.command ?? "").trim();
    if (!command) {
      throw new Error(`MCP stdio server "${id}" requires a non-empty command`);
    }
    normalized.command = command;
    if (Array.isArray(input.args)) {
      normalized.args = input.args.map((a) => String(a));
    }
    const env = normalizeStringMap(input.env);
    if (env) normalized.env = env;
    const cwd = input.cwd?.trim();
    if (cwd) normalized.cwd = cwd;
  } else {
    const url = (input.url ?? "").trim();
    if (!url) {
      throw new Error(`MCP ${transport} server "${id}" requires a URL`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`MCP server "${id}" has an invalid URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `MCP server "${id}" URL must use http:// or https:// (got ${parsed.protocol})`,
      );
    }
    normalized.url = parsed.toString();
    const headers = normalizeStringMap(input.headers);
    if (headers) normalized.headers = headers;
  }

  return normalized;
}

export function loadMcpConfigs(dataDir = getDataDir()): McpServerConfig[] {
  const filePath = getMcpConfigPath(dataDir);
  if (!existsSync(filePath)) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];

  const rawEntries: McpServerConfig[] = [];
  const obj = parsed as Record<string, unknown>;

  if (Array.isArray(obj.servers)) {
    for (const item of obj.servers) {
      if (item && typeof item === "object") {
        rawEntries.push(item as McpServerConfig);
      }
    }
  } else if (
    obj.mcpServers &&
    typeof obj.mcpServers === "object" &&
    !Array.isArray(obj.mcpServers)
  ) {
    for (const [key, val] of Object.entries(
      obj.mcpServers as Record<string, unknown>,
    )) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const entry = val as Record<string, unknown>;
      rawEntries.push({
        id: key,
        name: typeof entry.name === "string" ? entry.name : key,
        transport: inferTransport(entry),
        enabled: entry.disabled === true ? false : entry.enabled !== false,
        command: typeof entry.command === "string" ? entry.command : undefined,
        args: Array.isArray(entry.args)
          ? entry.args.map((a) => String(a))
          : undefined,
        env: normalizeStringMap(entry.env),
        cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
        url: typeof entry.url === "string" ? entry.url : undefined,
        headers: normalizeStringMap(entry.headers),
        timeoutMs:
          typeof entry.timeoutMs === "number" ? entry.timeoutMs : undefined,
        preset: entry.preset === "cue" ? "cue" : undefined,
        highRisk: entry.highRisk === true ? true : undefined,
      });
    }
  }

  const deduped = new Map<string, McpServerConfig>();
  for (const raw of rawEntries) {
    try {
      const valid = validateMcpServerConfig(raw);
      deduped.set(valid.id, valid);
    } catch {
      // Skip malformed entries rather than breaking all other servers.
    }
  }
  return [...deduped.values()];
}

export function saveMcpConfigs(
  servers: McpServerConfig[],
  dataDir = getDataDir(),
): McpServerConfig[] {
  const validated = servers.map(validateMcpServerConfig);
  const filePath = getMcpConfigPath(dataDir);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });

  const payload: StoredMcpFile = {
    version: 1,
    servers: validated,
  };
  const tmpPath = join(
    dirname(filePath),
    `.mcp.${crypto.randomUUID().slice(0, 12)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
  return validated;
}
