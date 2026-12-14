/**
 * Zero-dependency Model Context Protocol (MCP) client supporting:
 * - `stdio` (newline-delimited JSON-RPC 2.0 over child stdin/stdout)
 * - `http`  (Streamable HTTP, MCP 2025-03-26, JSON + SSE responses + Mcp-Session-Id)
 * - `sse`   (Legacy HTTP+SSE, MCP 2024-11-05, `event: endpoint` + POST + SSE stream)
 */
import type { McpServerConfig } from "../../shared/types";
import { clampMcpTimeout } from "./config";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "kip", version: "0.2.26" };
const MAX_STDERR_CHARS = 4_096;
const MAX_TOOL_PAGES = 50;

export interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpToolCallResult {
  content: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
    resource?: { uri?: string; text?: string; mimeType?: string };
  }>;
  isError?: boolean;
}

export interface McpServerInfo {
  name?: string;
  version?: string;
}

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

interface McpTransport {
  connect(timeoutMs: number): Promise<void>;
  request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

function formatRpcError(method: string, err: JsonRpcError): Error {
  return new Error(`MCP ${method} failed (${err.code}): ${err.message}`);
}

function createCombinedSignal(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`MCP request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(external?.reason ?? new Error("MCP request aborted"));
  };
  if (external) {
    if (external.aborted) {
      onExternalAbort();
    } else {
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/** Parses SSE frames from a text buffer, returning completed events and leftover tail. */
function drainSseEvents(
  buffer: string,
): { events: Array<{ event: string; data: string }>; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: Array<{ event: string; data: string }> = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim() || "message";
      } else if (line.startsWith("data:")) {
        const raw = line.slice("data:".length);
        dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
      }
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: dataLines.join("\n") });
    }
  }

  return { events, rest };
}

class StdioMcpTransport implements McpTransport {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private stderrTail = "";
  private closed = false;

  constructor(private readonly config: McpServerConfig) {}

  async connect(_timeoutMs: number): Promise<void> {
    if (!this.config.command) {
      throw new Error(`MCP stdio server "${this.config.id}" has no command`);
    }
    this.closed = false;
    const mergedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") mergedEnv[k] = v;
    }
    if (this.config.env) {
      Object.assign(mergedEnv, this.config.env);
    }

    this.proc = Bun.spawn([this.config.command, ...(this.config.args ?? [])], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      cwd: this.config.cwd || undefined,
      env: mergedEnv,
    });

    this.pumpStdout(this.proc.stdout as ReadableStream<Uint8Array>);
    this.pumpStderr(this.proc.stderr as ReadableStream<Uint8Array>);

    void this.proc.exited.then((code) => {
      if (this.closed) return;
      const detail = this.stderrTail.trim();
      const suffix = detail ? `: ${detail.slice(-300)}` : "";
      this.failAllPending(
        new Error(
          `MCP stdio server "${this.config.id}" exited unexpectedly (code ${code})${suffix}`,
        ),
      );
    });
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.proc || this.closed) {
      throw new Error(`MCP stdio server "${this.config.id}" is not connected`);
    }
    if (signal?.aborted) {
      throw new Error("MCP request aborted");
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        reject(
          new Error(
            `MCP ${method} on "${this.config.id}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error(`MCP ${method} on "${this.config.id}" aborted`));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve,
        reject,
        timer,
        cleanupAbort: () => signal?.removeEventListener("abort", onAbort),
      });

      try {
        const stdin = this.proc?.stdin;
        if (!stdin || typeof stdin === "number") {
          throw new Error("stdin pipe unavailable");
        }
        stdin.write(`${payload}\n`);
        void stdin.flush();
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.proc || this.closed) return;
    const stdin = this.proc.stdin;
    if (!stdin || typeof stdin === "number") return;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    stdin.write(`${payload}\n`);
    await stdin.flush();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAllPending(
      new Error(`MCP stdio server "${this.config.id}" closed`),
    );

    const proc = this.proc;
    this.proc = null;
    if (!proc) return;

    try {
      const stdin = proc.stdin;
      if (stdin && typeof stdin !== "number") {
        stdin.end();
      }
    } catch {
      // Ignore already-closed stdin.
    }

    try {
      proc.kill("SIGTERM");
    } catch {
      return;
    }

    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(1_000).then(() => false),
    ]);
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }

  private pumpStdout(stream: ReadableStream<Uint8Array>): void {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const pump = async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            this.handleLine(line);
          }
        }
        if (buffer.trim()) {
          this.handleLine(buffer.trim());
        }
      } catch {
        // Stream closed during shutdown.
      } finally {
        reader.releaseLock();
      }
    };
    void pump();
  }

  private pumpStderr(stream: ReadableStream<Uint8Array>): void {
    const reader = stream.getReader();
    const decoder = new TextDecoder();

    const pump = async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          this.stderrTail += decoder.decode(value, { stream: true });
          if (this.stderrTail.length > MAX_STDERR_CHARS) {
            this.stderrTail = this.stderrTail.slice(-MAX_STDERR_CHARS);
          }
        }
      } catch {
        // Ignore stderr close.
      } finally {
        reader.releaseLock();
      }
    };
    void pump();
  }

  private handleLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      // Ignore stray non-JSON stdout logs from MCP servers.
      return;
    }
    if (typeof msg.id !== "number") return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();

    if (msg.error) {
      entry.reject(formatRpcError("request", msg.error));
    } else {
      entry.resolve(msg.result);
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(error);
    }
  }
}

class StreamableHttpMcpTransport implements McpTransport {
  private nextId = 1;
  private sessionId: string | null = null;

  constructor(private readonly config: McpServerConfig) {}

  async connect(_timeoutMs: number): Promise<void> {
    if (!this.config.url) {
      throw new Error(`MCP http server "${this.config.id}" has no URL`);
    }
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const headers: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(this.config.headers ?? {}),
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const { signal: combined, cleanup } = createCombinedSignal(
      timeoutMs,
      signal,
    );
    try {
      const response = await fetch(this.config.url!, {
        method: "POST",
        headers,
        body,
        signal: combined,
      });

      const returnedSession = response.headers.get("mcp-session-id");
      if (returnedSession) {
        this.sessionId = returnedSession;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(
          `MCP HTTP ${method} failed (${response.status}): ${text.slice(0, 300)}`,
        );
      }

      const contentType = (
        response.headers.get("content-type") ?? ""
      ).toLowerCase();

      if (contentType.includes("text/event-stream")) {
        const rawText = await response.text();
        const { events } = drainSseEvents(
          rawText.endsWith("\n\n") ? rawText : `${rawText}\n\n`,
        );
        for (const ev of events) {
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(ev.data) as JsonRpcResponse;
          } catch {
            continue;
          }
          if (msg.id === id) {
            if (msg.error) throw formatRpcError(method, msg.error);
            return msg.result;
          }
        }
        throw new Error(
          `MCP HTTP SSE stream for ${method} ended without response for id ${id}`,
        );
      }

      const json = (await response.json()) as JsonRpcResponse;
      if (json.error) {
        throw formatRpcError(method, json.error);
      }
      return json.result;
    } finally {
      cleanup();
    }
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    const headers: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(this.config.headers ?? {}),
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }
    const { signal, cleanup } = createCombinedSignal(10_000);
    try {
      await fetch(this.config.url!, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal,
      }).catch(() => {});
    } finally {
      cleanup();
    }
  }

  async close(): Promise<void> {
    if (!this.sessionId || !this.config.url) return;
    const sid = this.sessionId;
    this.sessionId = null;
    try {
      await fetch(this.config.url, {
        method: "DELETE",
        headers: {
          ...(this.config.headers ?? {}),
          "Mcp-Session-Id": sid,
        },
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Best-effort session teardown.
    }
  }
}

class LegacySseMcpTransport implements McpTransport {
  private nextId = 1;
  private postEndpoint: string | null = null;
  private streamController: AbortController | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;

  constructor(private readonly config: McpServerConfig) {}

  async connect(timeoutMs: number): Promise<void> {
    if (!this.config.url) {
      throw new Error(`MCP sse server "${this.config.id}" has no URL`);
    }
    this.closed = false;
    this.streamController = new AbortController();

    const { signal: connectSignal, cleanup } = createCombinedSignal(
      timeoutMs,
      this.streamController.signal,
    );

    const response = await fetch(this.config.url, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        ...(this.config.headers ?? {}),
      },
      signal: this.streamController.signal,
    });
    if (!response.ok || !response.body) {
      cleanup();
      throw new Error(
        `MCP SSE connect failed (${response.status}) for ${this.config.url}`,
      );
    }

    const endpointPromise = new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        reject(
          new Error(
            `MCP SSE endpoint handshake timed out after ${timeoutMs}ms`,
          ),
        );
      };
      connectSignal.addEventListener("abort", onAbort, { once: true });

      this.pumpSseStream(
        response.body!,
        (endpoint) => {
          connectSignal.removeEventListener("abort", onAbort);
          resolve(endpoint);
        },
        (err) => {
          connectSignal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });

    try {
      this.postEndpoint = await endpointPromise;
    } finally {
      cleanup();
    }
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.postEndpoint || this.closed) {
      throw new Error(`MCP sse server "${this.config.id}" is not connected`);
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const responsePromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        reject(
          new Error(
            `MCP SSE ${method} on "${this.config.id}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error(`MCP SSE ${method} on "${this.config.id}" aborted`));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve,
        reject,
        timer,
        cleanupAbort: () => signal?.removeEventListener("abort", onAbort),
      });
    });

    const { signal: postSignal, cleanup } = createCombinedSignal(
      timeoutMs,
      signal,
    );
    try {
      const res = await fetch(this.postEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.config.headers ?? {}),
        },
        body: payload,
        signal: postSignal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
        }
        throw new Error(
          `MCP SSE POST ${method} failed (${res.status}): ${text.slice(0, 300)}`,
        );
      }
      // Some SSE servers return the JSON-RPC response directly on POST with 200.
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("application/json")) {
        const json = (await res.json().catch(() => null)) as JsonRpcResponse | null;
        if (json && json.id === id) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.cleanupAbort?.();
            if (json.error) {
              entry.reject(formatRpcError(method, json.error));
            } else {
              entry.resolve(json.result);
            }
          }
        }
      }
    } catch (err) {
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
      }
      throw err;
    } finally {
      cleanup();
    }

    return responsePromise;
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.postEndpoint || this.closed) return;
    await fetch(this.postEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.config.headers ?? {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.streamController?.abort();
    this.streamController = null;
    this.postEndpoint = null;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(new Error(`MCP sse server "${this.config.id}" closed`));
    }
  }

  private pumpSseStream(
    body: ReadableStream<Uint8Array>,
    onEndpoint: (url: string) => void,
    onConnectError: (err: Error) => void,
  ): void {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let endpointResolved = false;

    const pump = async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { events, rest } = drainSseEvents(buffer);
          buffer = rest;
          for (const ev of events) {
            if (ev.event === "endpoint" && !endpointResolved) {
              endpointResolved = true;
              const resolved = new URL(
                ev.data.trim(),
                this.config.url!,
              ).toString();
              onEndpoint(resolved);
              continue;
            }
            if (ev.event === "message") {
              this.handleSseMessage(ev.data);
            }
          }
        }
        if (!endpointResolved) {
          onConnectError(
            new Error("MCP SSE stream closed before receiving endpoint event"),
          );
        }
      } catch (err) {
        if (!endpointResolved) {
          onConnectError(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        reader.releaseLock();
      }
    };
    void pump();
  }

  private handleSseMessage(raw: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(raw) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (msg.error) {
      entry.reject(formatRpcError("sse", msg.error));
    } else {
      entry.resolve(msg.result);
    }
  }
}

export class McpClient {
  private readonly transport: McpTransport;
  private readonly timeoutMs: number;
  private _serverInfo: McpServerInfo | undefined;
  private connected = false;

  constructor(readonly config: McpServerConfig) {
    this.timeoutMs = clampMcpTimeout(config.timeoutMs);
    if (config.transport === "stdio") {
      this.transport = new StdioMcpTransport(config);
    } else if (config.transport === "sse") {
      this.transport = new LegacySseMcpTransport(config);
    } else {
      this.transport = new StreamableHttpMcpTransport(config);
    }
  }

  get serverInfo(): McpServerInfo | undefined {
    return this._serverInfo;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<McpServerInfo | undefined> {
    if (this.connected) return this._serverInfo;
    await this.transport.connect(this.timeoutMs);

    const initResult = (await this.transport.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
      this.timeoutMs,
    )) as { serverInfo?: McpServerInfo } | undefined;

    this._serverInfo = initResult?.serverInfo;
    await this.transport.notify("notifications/initialized");
    this.connected = true;
    return this._serverInfo;
  }

  async listTools(signal?: AbortSignal): Promise<RawMcpTool[]> {
    if (!this.connected) {
      await this.connect();
    }
    const all: RawMcpTool[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const res = (await this.transport.request(
        "tools/list",
        cursor ? { cursor } : {},
        this.timeoutMs,
        signal,
      )) as { tools?: RawMcpTool[]; nextCursor?: string } | undefined;

      if (Array.isArray(res?.tools)) {
        all.push(...res.tools);
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }

    return all;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    if (!this.connected) {
      await this.connect();
    }
    const res = (await this.transport.request(
      "tools/call",
      { name, arguments: args },
      this.timeoutMs,
      signal,
    )) as McpToolCallResult | undefined;

    if (!res || !Array.isArray(res.content)) {
      return {
        content: [
          {
            type: "text",
            text: res === undefined ? "" : JSON.stringify(res),
          },
        ],
      };
    }
    return res;
  }

  async close(): Promise<void> {
    this.connected = false;
    await this.transport.close();
  }
}
