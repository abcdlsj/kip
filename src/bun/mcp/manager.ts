/**
 * Manages configured MCP servers, isolates connection/call failures per server,
 * and exposes discovered tools to Kip's `ToolRegistry`.
 */
import type {
  McpConnectionState,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
} from "../../shared/types";
import {
  attachToolPolicyMeta,
  type AnyToolDefinition,
  type ToolProvider,
} from "../agent/tool-registry";
import { resolveCueLaunchConfig } from "../computer-use/cue-binary";
import { getDataDir } from "../storage/db";
import {
  McpClient,
  type McpServerInfo,
  type McpToolCallResult,
  type RawMcpTool,
} from "./client";
import {
  loadMcpConfigs,
  sanitizeMcpSlug,
  saveMcpConfigs,
  validateMcpServerConfig,
} from "./config";

interface RuntimeEntry {
  client: McpClient | null;
  state: McpConnectionState;
  tools: McpToolInfo[];
  lastError?: string;
  serverInfo?: McpServerInfo;
  connecting?: Promise<void>;
}

export function qualifyMcpToolName(serverId: string, toolName: string): string {
  const srv = sanitizeMcpSlug(serverId).replace(/-/g, "_") || "server";
  const tool = toolName
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return `mcp__${srv}__${tool || "tool"}`;
}

function toToolInfo(serverId: string, raw: RawMcpTool): McpToolInfo {
  const inputSchema =
    raw.inputSchema && typeof raw.inputSchema === "object"
      ? raw.inputSchema
      : { type: "object", properties: {} };
  return {
    serverId,
    name: raw.name,
    qualifiedName: qualifyMcpToolName(serverId, raw.name),
    description: raw.description,
    inputSchema,
    readOnlyHint: raw.annotations?.readOnlyHint,
    destructiveHint: raw.annotations?.destructiveHint,
  };
}

function formatMcpResult(result: McpToolCallResult): {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  details: Record<string, unknown>;
} {
  const blocks: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  > = [];

  for (const item of result.content) {
    if (item.type === "text" && typeof item.text === "string") {
      blocks.push({ type: "text", text: item.text });
    } else if (
      item.type === "image" &&
      typeof item.data === "string" &&
      typeof item.mimeType === "string"
    ) {
      blocks.push({
        type: "image",
        data: item.data,
        mimeType: item.mimeType,
      });
    } else if (item.type === "resource" && item.resource) {
      const text =
        item.resource.text ??
        (item.resource.uri ? `[Resource: ${item.resource.uri}]` : "");
      if (text) blocks.push({ type: "text", text });
    } else {
      blocks.push({ type: "text", text: JSON.stringify(item) });
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return {
    content: blocks,
    details: { isError: Boolean(result.isError) },
  };
}

export class McpManager {
  private configs = new Map<string, McpServerConfig>();
  private runtime = new Map<string, RuntimeEntry>();
  private readonly dataDir?: string;

  constructor(options: { dataDir?: string } = {}) {
    this.dataDir = options.dataDir;
    this.reloadConfigs();
  }

  private resolvedDataDir(): string {
    return this.dataDir ?? getDataDir();
  }

  reloadConfigs(): void {
    const loaded = loadMcpConfigs(this.resolvedDataDir());
    this.configs.clear();
    for (const cfg of loaded) {
      this.configs.set(cfg.id, cfg);
      if (!this.runtime.has(cfg.id)) {
        this.runtime.set(cfg.id, {
          client: null,
          state: cfg.enabled ? "idle" : "disabled",
          tools: [],
        });
      }
    }
  }

  getConfig(id: string): McpServerConfig | undefined {
    return this.configs.get(id);
  }

  listStatuses(): McpServerStatus[] {
    const out: McpServerStatus[] = [];
    for (const cfg of this.configs.values()) {
      const rt = this.runtime.get(cfg.id);
      out.push({
        id: cfg.id,
        config: cfg,
        state: cfg.enabled ? (rt?.state ?? "idle") : "disabled",
        tools: cfg.enabled ? (rt?.tools ?? []) : [],
        lastError: rt?.lastError,
        serverInfo: rt?.serverInfo,
      });
    }
    return out;
  }

  async saveServer(input: McpServerConfig): Promise<McpServerStatus> {
    const validated = validateMcpServerConfig(input);
    const existing = this.runtime.get(validated.id);
    if (existing?.client) {
      await existing.client.close().catch(() => {});
    }

    this.configs.set(validated.id, validated);
    saveMcpConfigs([...this.configs.values()], this.resolvedDataDir());

    this.runtime.set(validated.id, {
      client: null,
      state: validated.enabled ? "idle" : "disabled",
      tools: [],
    });

    if (validated.enabled) {
      await this.connectAndDiscover(validated.id);
    }

    return this.listStatuses().find((s) => s.id === validated.id)!;
  }

  async deleteServer(id: string): Promise<void> {
    const existing = this.runtime.get(id);
    if (existing?.client) {
      await existing.client.close().catch(() => {});
    }
    this.runtime.delete(id);
    this.configs.delete(id);
    saveMcpConfigs([...this.configs.values()], this.resolvedDataDir());
  }

  async testServer(id: string): Promise<McpServerStatus> {
    const cfg = this.configs.get(id);
    if (!cfg) {
      throw new Error(`MCP server "${id}" not found`);
    }
    await this.connectAndDiscover(id, { forceReconnect: true });
    return this.listStatuses().find((s) => s.id === id)!;
  }

  async refreshTools(id?: string): Promise<McpServerStatus[]> {
    const targets = id
      ? [id]
      : [...this.configs.values()].filter((c) => c.enabled).map((c) => c.id);

    await Promise.all(
      targets.map((serverId) =>
        this.connectAndDiscover(serverId, { forceReconnect: Boolean(id) }),
      ),
    );
    return this.listStatuses();
  }

  async connectAndDiscover(
    id: string,
    options: { forceReconnect?: boolean } = {},
  ): Promise<McpToolInfo[]> {
    const cfg = this.configs.get(id);
    if (!cfg) return [];
    if (!cfg.enabled && !options.forceReconnect) {
      return [];
    }

    let rt = this.runtime.get(id);
    if (!rt) {
      rt = { client: null, state: "idle", tools: [] };
      this.runtime.set(id, rt);
    }

    if (options.forceReconnect && rt.client) {
      await rt.client.close().catch(() => {});
      rt.client = null;
      rt.state = "idle";
      rt.tools = [];
    }

    if (rt.state === "connected" && rt.client?.isConnected) {
      return rt.tools;
    }

    if (rt.connecting) {
      await rt.connecting;
      return rt.tools;
    }

    rt.state = "connecting";
    rt.lastError = undefined;

    const connectTask = (async () => {
      const client = new McpClient(
        resolveCueLaunchConfig(cfg, this.resolvedDataDir()),
      );
      try {
        const info = await client.connect();
        const rawTools = await client.listTools();
        rt!.client = client;
        rt!.serverInfo = info;
        rt!.tools = rawTools.map((tool) => toToolInfo(cfg.id, tool));
        rt!.state = "connected";
        rt!.lastError = undefined;
      } catch (error) {
        await client.close().catch(() => {});
        rt!.client = null;
        rt!.tools = [];
        rt!.state = "error";
        rt!.lastError =
          error instanceof Error ? error.message : String(error);
      } finally {
        rt!.connecting = undefined;
      }
    })();

    rt.connecting = connectTask;
    await connectTask;
    return rt.tools;
  }

  /**
   * Exposes all tools from enabled MCP servers to Kip's `ToolRegistry`.
   * Each server is connected in parallel with strict error isolation so one
   * broken server never prevents the session from booting.
   */
  createToolProvider(): ToolProvider {
    return {
      id: "mcp",
      createTools: async () => {
        const enabledServers = [...this.configs.values()].filter(
          (c) => c.enabled,
        );
        if (enabledServers.length === 0) return [];

        await Promise.all(
          enabledServers.map((cfg) =>
            this.connectAndDiscover(cfg.id).catch(() => []),
          ),
        );

        const resolved: AnyToolDefinition[] = [];
        for (const cfg of enabledServers) {
          const rt = this.runtime.get(cfg.id);
          if (!rt || rt.state !== "connected" || rt.tools.length === 0) {
            continue;
          }
          for (const tool of rt.tools) {
            resolved.push(this.buildPiToolDefinition(cfg, tool));
          }
        }
        return resolved;
      },
    };
  }

  private buildPiToolDefinition(
    cfg: McpServerConfig,
    tool: McpToolInfo,
  ): AnyToolDefinition {
    const def: AnyToolDefinition = {
      name: tool.qualifiedName,
      label: `${cfg.name}: ${tool.name}`,
      description:
        tool.description?.trim() ||
        `MCP tool "${tool.name}" from server "${cfg.name}".`,
      parameters: tool.inputSchema as never,
      execute: async (_toolCallId, params, signal) => {
        const args =
          params && typeof params === "object"
            ? (params as Record<string, unknown>)
            : {};

        let rt = this.runtime.get(cfg.id);
        if (!rt?.client?.isConnected) {
          await this.connectAndDiscover(cfg.id);
          rt = this.runtime.get(cfg.id);
        }
        if (!rt?.client?.isConnected) {
          throw new Error(
            `MCP server "${cfg.name}" is unavailable${rt?.lastError ? `: ${rt.lastError}` : ""}`,
          );
        }

        try {
          const result = await rt.client.callTool(tool.name, args, signal);
          if (result.isError) {
            const msg = result.content
              .map((c) => c.text ?? "")
              .filter(Boolean)
              .join("\n")
              .trim();
            throw new Error(
              msg || `MCP tool "${tool.name}" returned an error`,
            );
          }
          return formatMcpResult(result);
        } catch (error) {
          // If the transport died mid-call, mark error so the next call reconnects cleanly.
          if (
            error instanceof Error &&
            (error.message.includes("exited unexpectedly") ||
              error.message.includes("is not connected"))
          ) {
            rt.state = "error";
            rt.lastError = error.message;
            rt.client = null;
          }
          throw error;
        }
      },
    };

    return attachToolPolicyMeta(def, {
      source: "mcp",
      serverId: cfg.id,
      originalName: tool.name,
      readOnlyHint: tool.readOnlyHint,
      destructiveHint: tool.destructiveHint,
      highRiskServer: Boolean(cfg.highRisk || cfg.preset === "cue"),
    });
  }

  async dispose(): Promise<void> {
    const clients: McpClient[] = [];
    for (const rt of this.runtime.values()) {
      if (rt.client) {
        clients.push(rt.client);
        rt.client = null;
      }
      if (rt.state !== "disabled") {
        rt.state = "idle";
      }
    }
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  }
}
