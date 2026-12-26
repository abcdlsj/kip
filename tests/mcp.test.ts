import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../src/bun/agent/tool-registry";
import { resolveCueLaunchConfig } from "../src/bun/computer-use/cue-binary";
import {
  buildCueServerConfig,
  CUE_SERVER_ID,
  getCuePresetStatus,
} from "../src/bun/computer-use/cue";
import { McpClient } from "../src/bun/mcp/client";
import {
  getMcpConfigPath,
  loadMcpConfigs,
  saveMcpConfigs,
  validateMcpServerConfig,
} from "../src/bun/mcp/config";
import { McpManager, qualifyMcpToolName } from "../src/bun/mcp/manager";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kip-mcp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeMockStdioServerScript(dir: string): string {
  const scriptPath = join(dir, "mock-mcp-stdio.ts");
  writeFileSync(
    scriptPath,
    `
const decoder = new TextDecoder();
let buf = "";

function send(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const msg = JSON.parse(trimmed);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-stdio", version: "1.0.0" },
        },
      });
    } else if (msg.method === "tools/list") {
      if (!msg.params?.cursor) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "echo",
                description: "Echo text back",
                inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
                annotations: { readOnlyHint: true },
              },
            ],
            nextCursor: "page-2",
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "slow_op",
                description: "Sleeps before replying",
                inputSchema: { type: "object", properties: { ms: { type: "number" } } },
              },
              {
                name: "fail_op",
                description: "Returns isError: true",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        });
      }
    } else if (msg.method === "tools/call") {
      const { name, arguments: args } = msg.params;
      if (name === "echo") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "echo:" + String(args?.text ?? "") }] },
        });
      } else if (name === "slow_op") {
        await Bun.sleep(Number(args?.ms ?? 3000));
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "done" }] },
        });
      } else if (name === "fail_op") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { isError: true, content: [{ type: "text", text: "intentional tool error" }] },
        });
      }
    }
  }
}
`,
    "utf8",
  );
  return scriptPath;
}

describe("MCP config store", () => {
  test("persists Kip native format and parses Claude/Cursor mcpServers format", () => {
    const dir = makeTempDir();
    saveMcpConfigs(
      [
        {
          id: "local-demo",
          name: "Local Demo",
          transport: "stdio",
          enabled: true,
          command: "bun",
          args: ["run", "server.ts"],
          timeoutMs: 999_999,
        },
      ],
      dir,
    );

    const loaded = loadMcpConfigs(dir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe("local-demo");
    expect(loaded[0]!.timeoutMs).toBe(300_000);

    // Drop a Cursor/Claude-style mcpServers file and verify seamless parsing.
    writeFileSync(
      getMcpConfigPath(dir),
      JSON.stringify({
        mcpServers: {
          "cue-mcp": {
            command: "/usr/local/bin/cue-mcp",
            args: ["--stdio"],
            highRisk: true,
          },
          remoteApi: {
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer tok" },
          },
        },
      }),
      "utf8",
    );

    const compat = loadMcpConfigs(dir);
    expect(compat).toHaveLength(2);
    expect(compat.find((c) => c.id === "cue-mcp")?.transport).toBe("stdio");
    expect(compat.find((c) => c.id === "remoteapi")?.transport).toBe("http");
  });

  test("rejects invalid transport URLs and missing stdio commands", () => {
    expect(() =>
      validateMcpServerConfig({
        id: "bad-stdio",
        name: "Bad",
        transport: "stdio",
        enabled: true,
      }),
    ).toThrow(/command/i);

    expect(() =>
      validateMcpServerConfig({
        id: "bad-http",
        name: "Bad",
        transport: "http",
        enabled: true,
        url: "file:///etc/passwd",
      }),
    ).toThrow(/http:\/\/ or https:\/\//i);
  });
});

describe("MCP transports (stdio / Streamable HTTP / SSE)", () => {
  test("stdio client handles initialize, paginated tools/list, tools/call, errors, and timeouts", async () => {
    const dir = makeTempDir();
    const script = writeMockStdioServerScript(dir);

    const client = new McpClient({
      id: "mock-stdio",
      name: "Mock Stdio",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: ["run", script],
      timeoutMs: 1_200,
    });
    cleanups.push(() => client.close());

    const info = await client.connect();
    expect(info?.name).toBe("mock-stdio");

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "slow_op", "fail_op"]);
    expect(tools[0]!.annotations?.readOnlyHint).toBe(true);

    const echo = await client.callTool("echo", { text: "hello kip" });
    expect(echo.content[0]?.text).toBe("echo:hello kip");

    const failed = await client.callTool("fail_op", {});
    expect(failed.isError).toBe(true);

    await expect(client.callTool("slow_op", { ms: 5_000 })).rejects.toThrow(
      /timed out/i,
    );
  });

  test("Streamable HTTP client supports JSON, SSE responses, and Mcp-Session-Id", async () => {
    const seenSessionHeaders: string[] = [];
    let deletedSession = false;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          if (req.headers.get("mcp-session-id") === "sess-42") {
            deletedSession = true;
          }
          return new Response(null, { status: 204 });
        }
        const body = (await req.json()) as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };
        const sid = req.headers.get("mcp-session-id");
        if (sid) seenSessionHeaders.push(sid);

        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                serverInfo: { name: "mock-http", version: "2.0.0" },
              },
            }),
            {
              headers: {
                "Content-Type": "application/json",
                "Mcp-Session-Id": "sess-42",
              },
            },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "ping",
                    description: "Ping over streamable HTTP",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (body.method === "tools/call") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "pong-http" }] },
            }),
            { headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanups.push(() => {
      server.stop(true);
    });

    const client = new McpClient({
      id: "mock-http",
      name: "Mock HTTP",
      transport: "http",
      enabled: true,
      url: `http://127.0.0.1:${server.port}/mcp`,
      timeoutMs: 5_000,
    });

    const info = await client.connect();
    expect(info?.name).toBe("mock-http");

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["ping"]);
    expect(seenSessionHeaders).toContain("sess-42");

    const res = await client.callTool("ping", {});
    expect(res.content[0]?.text).toBe("pong-http");

    await client.close();
    expect(deletedSession).toBe(true);
  });

  test("Legacy SSE client discovers POST endpoint and correlates streamed responses", async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    const encoder = new TextEncoder();

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/sse") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(
                encoder.encode("event: endpoint\ndata: /messages?session=1\n\n"),
              );
            },
          });
          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
            },
          });
        }
        if (req.method === "POST" && url.pathname === "/messages") {
          const body = (await req.json()) as { id?: number; method: string };
          if (body.method === "initialize") {
            streamController?.enqueue(
              encoder.encode(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    protocolVersion: "2024-11-05",
                    serverInfo: { name: "mock-sse", version: "0.9.0" },
                  },
                })}\n\n`,
              ),
            );
          } else if (body.method === "tools/list") {
            streamController?.enqueue(
              encoder.encode(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    tools: [
                      {
                        name: "sse_hello",
                        description: "Hello over SSE",
                        inputSchema: { type: "object", properties: {} },
                      },
                    ],
                  },
                })}\n\n`,
              ),
            );
          } else if (body.method === "tools/call") {
            streamController?.enqueue(
              encoder.encode(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: { content: [{ type: "text", text: "hello-sse" }] },
                })}\n\n`,
              ),
            );
          }
          return new Response(null, { status: 202 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanups.push(() => {
      try {
        streamController?.close();
      } catch {}
      server.stop(true);
    });

    const client = new McpClient({
      id: "mock-sse",
      name: "Mock SSE",
      transport: "sse",
      enabled: true,
      url: `http://127.0.0.1:${server.port}/sse`,
      timeoutMs: 5_000,
    });
    cleanups.push(() => client.close());

    const info = await client.connect();
    expect(info?.name).toBe("mock-sse");

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["sse_hello"]);

    const res = await client.callTool("sse_hello", {});
    expect(res.content[0]?.text).toBe("hello-sse");
  });
});

describe("McpManager isolation and ToolRegistry integration", () => {
  test("cue lookup leaves custom commands and unrelated MCP servers alone", () => {
    const dir = makeTempDir();
    const preset = buildCueServerConfig({ enabled: true });
    const custom = { ...preset, command: "/custom/cue-wrapper" };
    const other = { ...preset, id: "other", preset: undefined };
    expect(resolveCueLaunchConfig(custom, dir)).toBe(custom);
    expect(resolveCueLaunchConfig(other, dir)).toBe(other);
  });

  test.skipIf(process.platform === "win32")(
    "a cue preset saved before installation uses Kip's binary on Test and restart",
    async () => {
      const dir = makeTempDir();
      const script = writeMockStdioServerScript(dir);
      const config = {
        ...buildCueServerConfig({ enabled: true, args: ["run", script] }),
        env: { PATH: dir },
      };
      saveMcpConfigs([config], dir);
      const manager = new McpManager({ dataDir: dir });
      cleanups.push(() => manager.dispose());
      const bin = join(dir, "bin", "cue-mcp");
      mkdirSync(join(dir, "bin"));
      symlinkSync(process.execPath, bin);

      expect(getCuePresetStatus(manager, { dataDir: dir }).binaryPath).toBe(
        bin,
      );
      const result = await manager.testServer(CUE_SERVER_ID);
      expect(result.state).toBe("connected");
      expect(result.serverInfo?.name).toBe("mock-stdio");
      expect(result.tools).toHaveLength(3);
      expect(result.lastError).toBeUndefined();
      expect(result.config.highRisk).toBe(true);
      expect(result.config.command).toBe("cue-mcp");
      expect(loadMcpConfigs(dir)[0]?.command).toBe("cue-mcp");
      await manager.dispose();

      const restarted = new McpManager({ dataDir: dir });
      cleanups.push(() => restarted.dispose());
      expect((await restarted.refreshTools())[0]?.state).toBe("connected");
      expect((await restarted.testServer(CUE_SERVER_ID)).state).toBe(
        "connected",
      );
    },
  );

  test("isolates broken servers while exposing healthy server tools through ToolRegistry", async () => {
    const dir = makeTempDir();
    const script = writeMockStdioServerScript(dir);
    const manager = new McpManager({ dataDir: dir });
    cleanups.push(() => manager.dispose());

    await manager.saveServer({
      id: "healthy-srv",
      name: "Healthy Server",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: ["run", script],
      timeoutMs: 5_000,
    });
    await manager.saveServer({
      id: "broken-srv",
      name: "Broken Server",
      transport: "stdio",
      enabled: true,
      command: "/nonexistent/kip-mcp-binary-that-does-not-exist",
      timeoutMs: 2_000,
    });

    const statuses = manager.listStatuses();
    expect(statuses.find((s) => s.id === "healthy-srv")?.state).toBe(
      "connected",
    );
    expect(statuses.find((s) => s.id === "broken-srv")?.state).toBe("error");

    const registry = new ToolRegistry([]);
    registry.register(manager.createToolProvider());
    const tools = await registry.resolveTools({
      threadId: "th_1",
      workspaceId: "ws_1",
      workspaceRoot: dir,
    });

    const qualifiedEcho = qualifyMcpToolName("healthy-srv", "echo");
    const echoTool = tools.find((t) => t.name === qualifiedEcho);
    expect(echoTool).toBeDefined();

    const result = (await echoTool!.execute(
      "call_1",
      { text: "via-registry" } as never,
      undefined,
      undefined as never,
      undefined as never,
    )) as { content: Array<{ text?: string }> };
    expect(result.content[0]?.text).toBe("echo:via-registry");
  });
});
