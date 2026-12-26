import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Monitor,
  Pencil,
  Plug,
  Plus,
  RotateCw,
  ShieldAlert,
  Trash2,
  Wrench,
} from "lucide-react";
import type {
  CuePermission,
  CuePresetStatus,
  McpServerConfig,
  McpServerStatus,
  McpTransportKind,
} from "../../../shared/types";
import { copyText } from "../../lib/clipboard";
import { request } from "../../rpc-client";

interface ServerDraft {
  id: string;
  name: string;
  transport: McpTransportKind;
  command: string;
  argsText: string;
  url: string;
  kvText: string;
  timeoutMs: string;
  enabled: boolean;
  preset?: "cue";
  highRisk?: boolean;
}

function emptyDraft(): ServerDraft {
  return {
    id: "",
    name: "",
    transport: "stdio",
    command: "",
    argsText: "",
    url: "",
    kvText: "",
    timeoutMs: "30000",
    enabled: true,
  };
}

function draftFromConfig(config: McpServerConfig): ServerDraft {
  const pairs =
    config.transport === "stdio"
      ? Object.entries(config.env ?? {})
      : Object.entries(config.headers ?? {});
  return {
    id: config.id,
    name: config.name,
    transport: config.transport,
    command: config.command ?? "",
    argsText: (config.args ?? []).join(" "),
    url: config.url ?? "",
    kvText: pairs.map(([k, v]) => `${k}=${v}`).join("\n"),
    timeoutMs: String(config.timeoutMs ?? 30_000),
    enabled: config.enabled,
    preset: config.preset,
    highRisk: config.highRisk,
  };
}

function parseKeyValues(raw: string): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    const colon = trimmed.indexOf(":");
    const sep = eq > 0 ? eq : colon > 0 ? colon : -1;
    if (sep <= 0) continue;
    const key = trimmed.slice(0, sep).trim();
    const val = trimmed.slice(sep + 1).trim();
    if (key) result[key] = val;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function slugifyId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `mcp-${Date.now().toString(36)}`;
}

const CUE_PERMISSIONS = [
  { key: "accessibility", label: "Accessibility" },
  { key: "screenRecording", label: "Screen Recording" },
] as const;

function stateDot(state: McpServerStatus["state"]): string {
  switch (state) {
    case "connected":
      return "bg-[var(--status-ok)]";
    case "error":
      return "bg-[var(--status-err)]";
    case "connecting":
      return "bg-amber-500 animate-pulse";
    default:
      return "bg-[var(--text-muted)] opacity-50";
  }
}

export function McpPanel() {
  const [cue, setCue] = useState<CuePresetStatus | null>(null);
  const [servers, setServers] = useState<McpServerStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [cueBusy, setCueBusy] = useState(false);
  const [cueBinaryInput, setCueBinaryInput] = useState<string | null>(null);
  const [showCueAdvanced, setShowCueAdvanced] = useState(false);
  const [copiedCueHint, setCopiedCueHint] = useState(false);
  const [opening, setOpening] = useState<CuePermission | null>(null);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const cueRead = useRef(0);

  // A server refresh can finish after a newer cue check on window focus.
  const applyCueStatus = useCallback((next: CuePresetStatus, read: number) => {
    const stale = read !== cueRead.current;
    setCue((prev) =>
      stale && prev
        ? {
            ...next,
            permissions: prev.permissions,
            binaryFound: prev.binaryFound,
            binaryPath: prev.binaryPath,
          }
        : next,
    );
  }, []);

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>(
    {},
  );
  const [editing, setEditing] = useState<ServerDraft | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [feedback, setFeedback] = useState<{
    text: string;
    tone: "ok" | "error";
  } | null>(null);

  const load = useCallback(async () => {
    const read = ++cueRead.current;
    try {
      const [cueStatus, list] = await Promise.all([
        request("getCueStatus", undefined),
        request("listMcpServers", undefined),
      ]);
      applyCueStatus(cueStatus, read);
      setCueBinaryInput(null);
      setServers(list);
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : "Failed to load MCP state.",
        tone: "error",
      });
    } finally {
      setLoading(false);
    }
  }, [applyCueStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshCueDetection = useCallback(async () => {
    const read = ++cueRead.current;
    try {
      const { permissions, binaryFound, binaryPath } = await request(
        "getCueStatus",
        undefined,
      );
      if (read !== cueRead.current) return;
      // Preserve in-progress path edits and unrelated server configuration.
      setCue((prev) =>
        prev ? { ...prev, permissions, binaryFound, binaryPath } : prev,
      );
      setPermissionError(null);
    } catch {
      if (read === cueRead.current) {
        setPermissionError(
          "Could not check cue status. Reopen this panel to retry.",
        );
      }
    }
  }, []);

  const platform = cue?.permissions.platform;
  useEffect(() => {
    if (platform !== "darwin") return;
    const onReturn = () => {
      if (!document.hidden) void refreshCueDetection();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      cueRead.current++;
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [platform, refreshCueDetection]);

  const grantPermission = async (permission: CuePermission) => {
    if (opening) return;
    cueRead.current++;
    setOpening(permission);
    setPermissionError(null);
    try {
      await request("requestCuePermission", { permission });
      // The system prompt may finish without switching to System Settings.
      await refreshCueDetection();
    } catch (error) {
      setPermissionError(
        error instanceof Error
          ? error.message
          : "Could not open System Settings.",
      );
    } finally {
      setOpening(null);
    }
  };

  const handleToggleCue = async (nextEnabled: boolean, overridePath?: string) => {
    const read = ++cueRead.current;
    setCueBusy(true);
    setFeedback(null);
    try {
      const next = await request("setCueEnabled", {
        enabled: nextEnabled,
        binaryPath: overridePath?.trim() || undefined,
      });
      applyCueStatus(next, read);
      setCueBinaryInput(null);
      const list = await request("listMcpServers", undefined);
      setServers(list);
      setFeedback({
        text: nextEnabled
          ? "cue Computer Use enabled."
          : "cue Computer Use disabled.",
        tone: "ok",
      });
    } catch (err) {
      setFeedback({
        text:
          err instanceof Error ? err.message : "Failed to update cue preset.",
        tone: "error",
      });
    } finally {
      setCueBusy(false);
    }
  };

  const handleCopyCueInstall = async () => {
    if (!cue?.installHint) return;
    await copyText(cue.installHint);
    setCopiedCueHint(true);
    setTimeout(() => setCopiedCueHint(false), 1800);
  };

  const handleRefreshAll = async () => {
    const read = ++cueRead.current;
    setRefreshingAll(true);
    setFeedback(null);
    try {
      const [cueStatus, list] = await Promise.all([
        request("getCueStatus", undefined),
        request("refreshMcpTools", {}),
      ]);
      applyCueStatus(cueStatus, read);
      setServers(list);
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : "Failed to refresh tools.",
        tone: "error",
      });
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    setFeedback(null);
    try {
      const result = await request("testMcpServer", { id });
      setServers((cur) => cur.map((s) => (s.id === id ? result : s)));
      if (cue?.serverId === id) void refreshCueDetection();
      setFeedback({
        text:
          result.state === "connected"
            ? `${result.config.name}: connected (${result.tools.length} tools).`
            : `${result.config.name}: ${result.lastError ?? result.state}`,
        tone: result.state === "connected" ? "ok" : "error",
      });
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : "Test failed.",
        tone: "error",
      });
    } finally {
      setTestingId(null);
    }
  };

  const handleToggleServer = async (server: McpServerStatus) => {
    setTogglingId(server.id);
    setFeedback(null);
    try {
      const next = await request("saveMcpServer", {
        ...server.config,
        enabled: !server.config.enabled,
      });
      setServers((cur) => cur.map((s) => (s.id === server.id ? next : s)));
      if (server.config.preset === "cue") {
        const read = ++cueRead.current;
        const cueStatus = await request("getCueStatus", undefined);
        applyCueStatus(cueStatus, read);
      }
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : "Failed to update server.",
        tone: "error",
      });
    } finally {
      setTogglingId(null);
    }
  };

  const handleDeleteServer = async (id: string) => {
    setFeedback(null);
    try {
      await request("deleteMcpServer", { id });
      setServers((cur) => cur.filter((s) => s.id !== id));
      if (cue?.serverId === id) {
        const read = ++cueRead.current;
        const cueStatus = await request("getCueStatus", undefined);
        applyCueStatus(cueStatus, read);
      }
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : "Failed to delete server.",
        tone: "error",
      });
    }
  };

  const handleSaveDraft = async () => {
    if (!editing) return;
    const name = editing.name.trim();
    if (!name) {
      setFeedback({ text: "Server name is required.", tone: "error" });
      return;
    }
    const id = editing.id.trim() || slugifyId(name);
    const timeoutMs = Number.parseInt(editing.timeoutMs, 10);
    const kv = parseKeyValues(editing.kvText);
    const payload: McpServerConfig = {
      id,
      name,
      transport: editing.transport,
      enabled: editing.enabled,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 30_000,
      preset: editing.preset,
      highRisk: editing.highRisk,
    };
    if (editing.transport === "stdio") {
      const cmd = editing.command.trim();
      if (!cmd) {
        setFeedback({ text: "Command is required for stdio.", tone: "error" });
        return;
      }
      payload.command = cmd;
      payload.args = editing.argsText.trim()
        ? editing.argsText.trim().split(/\s+/)
        : [];
      if (kv) payload.env = kv;
    } else {
      const url = editing.url.trim();
      if (!url) {
        setFeedback({ text: "Endpoint URL is required.", tone: "error" });
        return;
      }
      payload.url = url;
      if (kv) payload.headers = kv;
    }

    setSavingDraft(true);
    setFeedback(null);
    try {
      const saved = await request("saveMcpServer", payload);
      setServers((cur) => {
        const exists = cur.some((s) => s.id === saved.id);
        return exists
          ? cur.map((s) => (s.id === saved.id ? saved : s))
          : [...cur, saved];
      });
      setEditing(null);
      setFeedback({ text: `Saved ${saved.config.name}.`, tone: "ok" });
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : "Failed to save MCP server.",
        tone: "error",
      });
    } finally {
      setSavingDraft(false);
    }
  };

  const cueServer = servers.find((s) => s.id === cue?.serverId);
  const customServers = servers.filter((s) => s.id !== cue?.serverId);

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-[15px] font-semibold">MCP &amp; Computer Use</h2>
        <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">
          Connect external Model Context Protocol servers (stdio, Streamable
          HTTP, SSE) or enable{" "}
          <span className="font-mono text-[12px]">cue</span> for native desktop
          control.
        </p>
      </div>

      {feedback && (
        <div
          className={`rounded-[9px] border px-3 py-2 text-[12px] ${
            feedback.tone === "error"
              ? "border-[var(--status-err)]/30 bg-[var(--status-err)]/8 text-[var(--status-err)]"
              : "hairline bg-[var(--bg-subtle)] text-[var(--text-primary)]"
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Featured: cue Computer Use */}
      <section className="rounded-[12px] border hairline bg-[var(--bg-subtle)]/60 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border hairline bg-[var(--bg-elevated)] text-[var(--text-primary)]">
              <Monitor size={14} strokeWidth={1.6} />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[13.5px] font-semibold">
                  cue Computer Use
                </h3>
                <span className="inline-flex items-center gap-1 rounded-full border hairline bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                  <ShieldAlert size={10} strokeWidth={1.7} />
                  High-risk · asks each action
                </span>
              </div>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                AX-first desktop automation powered by open-source{" "}
                <span className="font-mono text-[11.5px]">cue-mcp</span>. Every
                click, keystroke, or window action requires explicit approval.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={cueBusy || loading}
            onClick={() => void handleToggleCue(!(cue?.enabled ?? false))}
            className={
              cue?.enabled
                ? "btn-secondary h-7 shrink-0 rounded-[7px] px-2.5 text-[11.5px]"
                : "btn-primary h-7 shrink-0 rounded-[7px] px-2.5 text-[11.5px]"
            }
          >
            {cueBusy ? (
              <Loader2 size={12} className="animate-spin" />
            ) : cue?.enabled ? (
              "Disable"
            ) : (
              "Enable"
            )}
          </button>
        </div>

        {cue && (
          <div className="mt-3.5 space-y-2.5 border-t hairline pt-3">
            {/* Binary status */}
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <div className="flex min-w-0 items-center gap-2">
                {cue.binaryFound ? (
                  <CheckCircle2
                    size={13}
                    className="shrink-0 text-[var(--status-ok)]"
                  />
                ) : (
                  <AlertTriangle
                    size={13}
                    className="shrink-0 text-amber-500"
                  />
                )}
                <span className="text-[var(--text-secondary)]">Binary:</span>
                <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                  {cue.binaryFound
                    ? cue.binaryPath
                    : "cue-mcp not found in PATH or ~/.kip/bin"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowCueAdvanced((v) => !v)}
                className="btn-ghost h-6 shrink-0 rounded-[6px] px-2 text-[11px]"
              >
                {showCueAdvanced ? "Hide path" : "Set path"}
              </button>
            </div>

            {showCueAdvanced && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={cueBinaryInput ?? cue.binaryPath ?? ""}
                  onChange={(e) => setCueBinaryInput(e.target.value)}
                  placeholder="/path/to/cue-mcp"
                  className="h-7 flex-1 rounded-[7px] border hairline bg-[var(--bg-elevated)] px-2.5 font-mono text-[11.5px] outline-none focus:border-[var(--border-focus)]"
                />
                <button
                  type="button"
                  disabled={cueBusy}
                  onClick={() =>
                    void handleToggleCue(
                      cue.enabled,
                      cueBinaryInput ?? cue.binaryPath ?? undefined,
                    )
                  }
                  className="btn-secondary h-7 rounded-[7px] px-2.5 text-[11.5px]"
                >
                  Save path
                </button>
              </div>
            )}

            {!cue.binaryFound && (
              <div className="flex items-center justify-between gap-2 rounded-[8px] border hairline bg-[var(--bg-elevated)] px-2.5 py-1.5">
                <code
                  className="truncate font-mono text-[10.5px] text-[var(--text-secondary)]"
                  title={cue.installHint}
                >
                  {cue.installHint}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyCueInstall()}
                  className="btn-ghost h-6 shrink-0 rounded-[5px] px-1.5 text-[11px]"
                  title="Copy install command"
                  aria-label="Copy install command"
                >
                  {copiedCueHint ? <Check size={11} /> : <Copy size={11} />}
                </button>
              </div>
            )}

            {/* macOS permissions */}
            {cue.permissions.platform === "darwin" && (
              <div className="space-y-1.5 pt-0.5 text-[11.5px]">
                <div
                  className="flex flex-wrap items-center gap-2"
                  aria-live="polite"
                >
                  {CUE_PERMISSIONS.map(({ key, label }) => {
                    const state = cue.permissions[key];
                    if (state === "not_applicable") return null;
                    if (state === "granted") {
                      return (
                        <span
                          key={key}
                          className="inline-flex h-7 items-center gap-1.5 px-1 text-[var(--text-secondary)]"
                        >
                          <Check
                            size={13}
                            className="text-[var(--status-ok)]"
                            aria-hidden="true"
                          />
                          {label}
                          <span className="sr-only"> granted</span>
                        </span>
                      );
                    }
                    return (
                      <button
                        key={key}
                        type="button"
                        className="btn-secondary h-7 rounded-[7px] px-2.5"
                        disabled={opening !== null}
                        onClick={() => void grantPermission(key)}
                        title={`Open ${label} in System Settings and turn on Kip`}
                      >
                        {state === "unknown" ? "Check" : "Grant"} {label}
                        {opening === key ? (
                          <Loader2
                            size={12}
                            className="animate-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <ArrowUpRight size={12} aria-hidden="true" />
                        )}
                      </button>
                    );
                  })}
                </div>
                {permissionError && (
                  <p role="alert" className="text-[var(--status-err)]">
                    {permissionError}
                  </p>
                )}
              </div>
            )}

            {cueServer && (
              <div className="flex items-center justify-between pt-1 text-[11.5px]">
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2 w-2 rounded-full ${stateDot(cueServer.state)}`}
                  />
                  <span className="capitalize text-[var(--text-secondary)]">
                    {cueServer.state}
                  </span>
                  {cueServer.tools.length > 0 && (
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      · {cueServer.tools.length} tools
                    </span>
                  )}
                  {cueServer.lastError && (
                    <span className="truncate text-[11px] text-[var(--status-err)]">
                      · {cueServer.lastError}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={testingId === cueServer.id}
                  onClick={() => void handleTest(cueServer.id)}
                  className="btn-ghost h-6 rounded-[6px] px-2 text-[11px]"
                >
                  {testingId === cueServer.id ? (
                    <Loader2 size={11} className="animate-spin" />
                  ) : (
                    "Test"
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* MCP Servers List */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-[13px] font-semibold">MCP Servers</h3>
            <p className="text-[11.5px] text-[var(--text-muted)]">
              Stored in <span className="font-mono">~/.kip/mcp.json</span>{" "}
              (Claude/Cursor compatible).
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={refreshingAll}
              onClick={() => void handleRefreshAll()}
              className="btn-ghost h-7 shrink-0 whitespace-nowrap rounded-[7px] px-2 text-[11.5px]"
            >
              <RotateCw
                size={11}
                className={refreshingAll ? "animate-spin" : ""}
              />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setEditing(emptyDraft())}
              className="btn-secondary h-7 shrink-0 whitespace-nowrap rounded-[7px] px-2.5 text-[11.5px]"
            >
              <Plus size={12} />
              Add server
            </button>
          </div>
        </div>

        {/* Inline Add / Edit Form */}
        {editing && (
          <div className="space-y-3 rounded-[11px] border border-[var(--border-focus)] bg-[var(--bg-subtle)] p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-[12.5px] font-medium">
                {editing.id ? `Edit ${editing.name}` : "New MCP server"}
              </span>
              <div className="inline-flex rounded-[7px] border hairline bg-[var(--bg-sidebar)] p-0.5">
                {(["stdio", "http", "sse"] as McpTransportKind[]).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => setEditing({ ...editing, transport: kind })}
                    className={`h-6 rounded-[5px] px-2.5 text-[11px] uppercase transition-colors ${
                      editing.transport === kind
                        ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {kind}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--text-secondary)]">
                  Name
                </span>
                <input
                  type="text"
                  value={editing.name}
                  onChange={(e) =>
                    setEditing({ ...editing, name: e.target.value })
                  }
                  placeholder="GitHub / Postgres / Filesystem"
                  className="h-8 w-full rounded-[7px] border hairline bg-[var(--bg-elevated)] px-2.5 text-[12px] outline-none focus:border-[var(--border-focus)]"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--text-secondary)]">
                  Timeout (ms)
                </span>
                <input
                  type="number"
                  value={editing.timeoutMs}
                  onChange={(e) =>
                    setEditing({ ...editing, timeoutMs: e.target.value })
                  }
                  className="h-8 w-full rounded-[7px] border hairline bg-[var(--bg-elevated)] px-2.5 font-mono text-[12px] outline-none focus:border-[var(--border-focus)]"
                />
              </label>
            </div>

            {editing.transport === "stdio" ? (
              <div className="grid grid-cols-2 gap-2.5">
                <label className="space-y-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    Command
                  </span>
                  <input
                    type="text"
                    value={editing.command}
                    onChange={(e) =>
                      setEditing({ ...editing, command: e.target.value })
                    }
                    placeholder="npx"
                    className="h-8 w-full rounded-[7px] border hairline bg-[var(--bg-elevated)] px-2.5 font-mono text-[12px] outline-none focus:border-[var(--border-focus)]"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    Arguments
                  </span>
                  <input
                    type="text"
                    value={editing.argsText}
                    onChange={(e) =>
                      setEditing({ ...editing, argsText: e.target.value })
                    }
                    placeholder="-y @modelcontextprotocol/server-filesystem ."
                    className="h-8 w-full rounded-[7px] border hairline bg-[var(--bg-elevated)] px-2.5 font-mono text-[12px] outline-none focus:border-[var(--border-focus)]"
                  />
                </label>
              </div>
            ) : (
              <label className="block space-y-1">
                <span className="text-[11px] text-[var(--text-secondary)]">
                  Endpoint URL
                </span>
                <input
                  type="url"
                  value={editing.url}
                  onChange={(e) =>
                    setEditing({ ...editing, url: e.target.value })
                  }
                  placeholder="https://example.com/mcp"
                  className="h-8 w-full rounded-[7px] border hairline bg-[var(--bg-elevated)] px-2.5 font-mono text-[12px] outline-none focus:border-[var(--border-focus)]"
                />
              </label>
            )}

            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)]">
                {editing.transport === "stdio"
                  ? "Environment (KEY=VALUE per line, optional)"
                  : "Headers (Header: Value per line, optional)"}
              </span>
              <textarea
                rows={2}
                value={editing.kvText}
                onChange={(e) =>
                  setEditing({ ...editing, kvText: e.target.value })
                }
                placeholder={
                  editing.transport === "stdio"
                    ? "GITHUB_TOKEN=ghp_..."
                    : "Authorization: Bearer ..."
                }
                className="w-full rounded-[7px] border hairline bg-[var(--bg-elevated)] p-2 font-mono text-[11.5px] outline-none focus:border-[var(--border-focus)]"
              />
            </label>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="btn-ghost h-7 rounded-[7px] px-2.5 text-[11.5px]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingDraft}
                onClick={() => void handleSaveDraft()}
                className="btn-primary h-7 rounded-[7px] px-3 text-[11.5px]"
              >
                {savingDraft ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  "Save"
                )}
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 py-4 text-[12px] text-[var(--text-muted)]">
            <Loader2 size={13} className="animate-spin" />
            Loading MCP servers…
          </div>
        ) : customServers.length === 0 ? (
          <div className="rounded-[11px] border border-dashed hairline px-4 py-6 text-center">
            <Plug
              size={18}
              strokeWidth={1.4}
              className="mx-auto text-[var(--text-muted)]"
            />
            <p className="mt-2 text-[12.5px] font-medium text-[var(--text-primary)]">
              No custom MCP servers yet
            </p>
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              Add a stdio, Streamable HTTP, or SSE server above, or edit{" "}
              <span className="font-mono">~/.kip/mcp.json</span> directly.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {customServers.map((server) => {
              const isExpanded = Boolean(expandedTools[server.id]);
              return (
                <div
                  key={server.id}
                  className="rounded-[11px] border hairline bg-[var(--bg-elevated)] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${stateDot(server.state)}`}
                      />
                      <span className="truncate text-[13px] font-medium">
                        {server.config.name}
                      </span>
                      <span className="rounded-[5px] border hairline bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-secondary)]">
                        {server.config.transport}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--text-muted)]">
                        {server.tools.length} tools
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={testingId === server.id}
                        onClick={() => void handleTest(server.id)}
                        className="btn-ghost h-6 rounded-[6px] px-2 text-[11px]"
                      >
                        {testingId === server.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          "Test"
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={togglingId === server.id}
                        onClick={() => void handleToggleServer(server)}
                        className="btn-secondary h-6 rounded-[6px] px-2 text-[11px]"
                      >
                        {server.config.enabled ? "Disable" : "Enable"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditing(draftFromConfig(server.config))}
                        className="btn-icon h-6 w-6 rounded-[6px]"
                        title="Edit server"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteServer(server.id)}
                        className="btn-icon h-6 w-6 rounded-[6px] text-[var(--status-err)]"
                        title="Delete server"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {server.config.transport === "stdio"
                      ? [server.config.command, ...(server.config.args ?? [])]
                          .filter(Boolean)
                          .join(" ")
                      : server.config.url}
                  </div>

                  {server.lastError && (
                    <div className="mt-2 rounded-[7px] bg-[var(--status-err)]/8 px-2.5 py-1.5 text-[11.5px] text-[var(--status-err)]">
                      {server.lastError}
                    </div>
                  )}

                  {server.tools.length > 0 && (
                    <div className="mt-2 border-t hairline pt-2">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedTools((cur) => ({
                            ...cur,
                            [server.id]: !cur[server.id],
                          }))
                        }
                        className="flex items-center gap-1 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        {isExpanded ? (
                          <ChevronDown size={12} />
                        ) : (
                          <ChevronRight size={12} />
                        )}
                        <Wrench size={11} />
                        <span>
                          {isExpanded ? "Hide tools" : "Inspect tools"}
                        </span>
                      </button>
                      {isExpanded && (
                        <div className="mt-2 space-y-1.5">
                          {server.tools.map((tool) => (
                            <div
                              key={tool.qualifiedName}
                              className="rounded-[7px] bg-[var(--bg-subtle)] px-2.5 py-1.5"
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                                  {tool.name}
                                </span>
                                {tool.readOnlyHint && (
                                  <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                                    read-only
                                  </span>
                                )}
                                {tool.destructiveHint && (
                                  <span className="rounded bg-[var(--status-err)]/10 px-1.5 py-0.5 text-[9.5px] text-[var(--status-err)]">
                                    destructive
                                  </span>
                                )}
                              </div>
                              {tool.description && (
                                <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                                  {tool.description}
                                </p>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
