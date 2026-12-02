/**
 * In-process Pi session pool. One ActiveSession per thread; concurrent threads
 * stream independently and never share an AbortController or tool queue.
 *
 * Tool providers, system prompt context providers, and tool lifecycle hooks are
 * injected via `OrchestratorOptions` so capabilities (MCP tools, workspace
 * instructions, telemetry, custom guardrails) can grow without editing this core.
 */
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type AgentSession,
  type AgentSessionEvent,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KIP_SYSTEM_PROMPT } from "../../shared/constants";
import type {
  ApprovalPolicy,
  ChatTurn,
  ContextUsage,
  RunChanges,
  PromptDelivery,
  QueuedPrompt,
  SendPromptInput,
  ThinkingLevel,
  ThreadMode,
  ThreadSummary,
  ToolCallBlock,
  ToolApprovalPayload,
} from "../../shared/types";
import type { KipDatabase, StoredRunChanges } from "../storage/db";
import { getDataDir, getSessionDir, newId } from "../storage/db";
import { diffTrees, restoreRun, snapshotTree } from "../system/git-snapshot";
import { ContextBuilder } from "./context-builder";
import type { ModelRegistry } from "./model-registry";
import { FrameBuffer, type StreamEmit } from "./stream-buffer";
import { ThreadLocks } from "./thread-lock";
import { ToolInterceptor, type ToolHook } from "./tool-interceptor";
import { ToolRegistry, type AnyToolDefinition } from "./tool-registry";
import {
  projectSessionTurns,
  textOf,
  titleFromPrompt,
  toSharedUsage,
} from "./session-bridge";
import { summarizeToolCall } from "./tool-policy";
import { generateTitleWithPlugins } from "../plugins/registry";
import type {
  GatewayFailureKind,
  GatewayRecoveryResult,
  GatewayRequestFailure,
  GatewayRequestPolicy,
  GatewayStatusNotice,
} from "../plugins/types";

export interface ProviderActivityHooks {
  /** Called before a run sends its first request to this provider. */
  before?(
    providerId: string,
    reportStatus?: (notice: GatewayStatusNotice) => void,
  ): Promise<void> | void;
  /** Called when that run ends, whether it worked or not. */
  after?(providerId: string): void;
  /** Returns local-gateway timeout guardrails, or null for remote providers. */
  requestPolicy?(providerId: string): GatewayRequestPolicy | null;
  /** Called before each HTTP attempt (including retries) to await recovery. */
  beforeAttempt?(
    providerId: string,
    options?: {
      signal?: AbortSignal;
      reportStatus?: (notice: GatewayStatusNotice) => void;
    },
  ): Promise<void> | void;
  /** Called when a request fails so a local gateway plugin can restart its sidecar. */
  onFailure?(
    providerId: string,
    failure: GatewayRequestFailure,
    reportStatus?: (notice: GatewayStatusNotice) => void,
  ): Promise<GatewayRecoveryResult | void> | GatewayRecoveryResult | void;
  /** Called when a request succeeds so a local gateway plugin can reset failure state. */
  onSuccess?(providerId: string): void;
}

export interface OrchestratorOptions {
  toolRegistry?: ToolRegistry;
  contextBuilder?: ContextBuilder;
  hooks?: ToolHook[];
  /** Maximum number of idle sessions retained in memory before LRU eviction. */
  maxIdleSessions?: number;
  /**
   * Name this process goes by in a cross-process lock message, e.g. "kip CLI".
   * The desktop app leaves it at the default.
   */
  clientLabel?: string;
  /**
   * Told around every run that reaches a provider, so a plugin can start its
   * service on demand and let it idle out afterwards.
   */
  providerActivity?: ProviderActivityHooks;
}

const DEFAULT_MAX_IDLE_SESSIONS = 12;

interface ActiveSession {
  threadId: string;
  session: AgentSession;
  interceptor: ToolInterceptor;
  unsubscribe: () => void;
  running: boolean;
  lastActiveAt: number;
  currentTurn: ChatTurn | null;
  textBlockId: string | null;
  thinkingBlockId: string | null;
  thinkingStartedAt: number | null;
  toolStartedAt: Map<string, number>;
  buffer: FrameBuffer;
  firstPrompt: string | null;
  queued: QueuedEntry[];
  /** Git tree of the workspace when the current run started; null outside Git. */
  runBefore: Promise<string | null> | null;
  /** Pi retry attempt in progress for this run; 0 means no retry. */
  retryAttempt: number;
  /** Last failed attempt's message, so a cancelled retry still reports the cause. */
  retryFailure: string | null;
  /** In-flight gateway restart triggered by a failed attempt; awaited before retry. */
  pendingRecovery: Promise<GatewayRecoveryResult | void> | null;
  /** Set when the gateway watchdog cancels Pi retries after exhausting its restart budget. */
  abortedRetryReason: string | null;
}

/** Prefix for notes Kip adds to a prompt; the transcript view hides these lines. */
const KIP_NOTE_PREFIX = "[Kip note] ";

/**
 * Chat threads send the conversation and nothing else. Pi falls back to its own
 * harness prompt whenever `customPrompt` is empty (and always appends `<cwd>`),
 * so the only way to reach the provider with no system message at all is to
 * force an empty prompt for each run.
 */
export function createChatPromptExtension(): InlineExtension {
  return {
    name: "kip-chat",
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", () => ({ systemPrompt: "" }));
    },
  };
}

/** A message sent during a run, waiting for Pi to deliver it. */
interface QueuedEntry extends QueuedPrompt {
  /** Exact text handed to Pi; matched against the delivered user message. */
  promptText: string;
  attachments?: ChatTurn["attachments"];
}

export class KipOrchestrator {
  private readonly sessions = new Map<string, ActiveSession>();
  /** Prevents concurrent `ensureSession` calls from creating duplicate sessions. */
  private readonly initializing = new Map<string, Promise<ActiveSession>>();
  /** Notes for the model, delivered with the next prompt (for example after an undo). */
  private readonly pendingNotes = new Map<string, string[]>();
  readonly toolRegistry: ToolRegistry;
  readonly contextBuilder: ContextBuilder;
  private readonly hooks: ToolHook[];
  private readonly maxIdleSessions: number;
  private readonly providerActivity: ProviderActivityHooks;
  private readonly clientLabel: string;
  /** One process at a time may drive a thread; the CLI and the app share files. */
  private readonly locks = new ThreadLocks();

  constructor(
    private readonly database: KipDatabase,
    private readonly registry: ModelRegistry,
    private readonly emit: StreamEmit,
    options: OrchestratorOptions = {},
  ) {
    this.toolRegistry = options.toolRegistry ?? new ToolRegistry();
    this.contextBuilder = options.contextBuilder ?? new ContextBuilder();
    this.hooks = options.hooks ?? [];
    this.maxIdleSessions = options.maxIdleSessions ?? DEFAULT_MAX_IDLE_SESSIONS;
    this.providerActivity = options.providerActivity ?? {};
    this.clientLabel = options.clientLabel ?? "Kip";
  }

  runningThreadIds(): string[] {
    return [...this.sessions.values()]
      .filter((item) => item.running)
      .map((item) => item.threadId);
  }

  isRunning(threadId: string): boolean {
    return this.sessions.get(threadId)?.running ?? false;
  }

  async createThreadSession(
    threadId: string,
    workspaceRoot: string,
  ): Promise<string> {
    const sessionDir = getSessionDir(
      this.database.getThread(threadId)?.workspaceId ?? "default",
    );
    mkdirSync(sessionDir, { recursive: true });
    const manager = SessionManager.create(workspaceRoot, sessionDir, {
      id: threadId,
    });
    const file = manager.getSessionFile();
    if (!file) throw new Error("Unable to create session file");
    mkdirSync(dirname(file), { recursive: true });
    return file;
  }

  async loadTurns(
    threadId: string,
  ): Promise<{ turns: ChatTurn[]; usage: ContextUsage }> {
    const thread = this.requireThread(threadId);
    const workspace = this.database.getWorkspace(thread.workspaceId);
    if (!workspace) return { turns: [], usage: toSharedUsage(undefined) };
    if (!thread.sessionFilePath || !existsSync(thread.sessionFilePath)) {
      return { turns: [], usage: toSharedUsage(undefined) };
    }
    const active = this.sessions.get(threadId);
    if (active) {
      return {
        turns: projectSessionTurns(
          active.session.sessionManager.getBranch(),
          workspace.rootPath,
        ),
        usage: toSharedUsage(active.session.getContextUsage()),
      };
    }
    const manager = SessionManager.open(
      thread.sessionFilePath,
      undefined,
      workspace.rootPath,
    );
    // Only the active branch is shown; edited messages leave older branches in the file.
    const entries = manager.getBranch();
    const model = this.registry.getModel(thread.modelProvider, thread.modelId);
    const contextWindow =
      (model as { contextWindow?: number } | undefined)?.contextWindow ?? 0;
    let used = 0;
    for (const entry of [...entries].reverse()) {
      if (entry.type !== "message" || entry.message.role !== "assistant")
        continue;
      const usage = (entry.message as { usage?: { totalTokens?: number } })
        .usage;
      used = usage?.totalTokens ?? 0;
      break;
    }
    return {
      turns: projectSessionTurns(entries, workspace.rootPath),
      usage: {
        usedTokens: used,
        maxTokens: contextWindow,
        ratio: contextWindow > 0 ? Math.min(1, used / contextWindow) : 0,
      },
    };
  }

  async sendPrompt(input: SendPromptInput): Promise<void> {
    const lock = this.locks.acquire(input.threadId, this.clientLabel);
    try {
      await this.runPrompt(input);
    } finally {
      lock.release();
    }
  }

  private async runPrompt(input: SendPromptInput): Promise<void> {
    const active = await this.ensureSession(input.threadId);
    const referenced = input.referencedFiles?.length
      ? `Referenced files:\n${input.referencedFiles.map((file) => `- ${file}`).join("\n")}\n\n`
      : "";
    const notes = this.pendingNotes.get(input.threadId) ?? [];
    this.pendingNotes.delete(input.threadId);
    const noteText = notes.length
      ? `${notes.map((note) => KIP_NOTE_PREFIX + note).join("\n")}\n\n`
      : "";
    const promptText = `${noteText}${referenced}${input.text}`;
    const images: ImageContent[] = (input.images ?? []).map((image) => ({
      type: "image",
      data: image.base64Data,
      mimeType: image.mimeType,
    }));

    if (active.running) {
      await this.queuePrompt(active, input, promptText, images);
      return;
    }

    active.running = true;
    active.firstPrompt = null;
    active.retryAttempt = 0;
    active.retryFailure = null;
    active.pendingRecovery = null;
    active.abortedRetryReason = null;
    const thread = this.requireThread(input.threadId);
    const workspace = this.database.getWorkspace(thread.workspaceId);
    if (!workspace) {
      active.running = false;
      throw new Error("Workspace missing");
    }
    if (thread.title === "New Thread") {
      active.firstPrompt = input.text;
    }
    // Chat threads touch nothing on disk, so there is nothing to undo.
    active.runBefore = isChatThread(thread)
      ? null
      : snapshotTree(workspace.rootPath).catch(() => null);

    try {
      // A gateway paused for idleness or hung comes back here, before the first request.
      await this.providerActivity.before?.(thread.modelProvider, (notice) =>
        this.emitGatewayStatus(input.threadId, thread.modelProvider, notice),
      );
      await active.session.prompt(
        promptText,
        images.length ? { images } : undefined,
      );
    } catch (error) {
      active.running = false;
      active.buffer.clear();
      this.emit(input.threadId, {
        kind: "turn_error",
        message:
          error instanceof Error ? error.message : "The agent run failed",
      });
    } finally {
      this.providerActivity.after?.(thread.modelProvider);
      active.buffer.flush();
      active.running = false;
      // A failed run may never settle; still record what it changed.
      if ((active.runBefore as ActiveSession["runBefore"]) !== null)
        void this.recordRunChanges(active).catch(() => undefined);
      this.database.touchThread(input.threadId);
    }
  }

  private async queuePrompt(
    active: ActiveSession,
    input: SendPromptInput,
    promptText: string,
    images: ImageContent[],
  ): Promise<void> {
    const delivery: PromptDelivery = input.delivery ?? "followUp";
    const attachments: NonNullable<ChatTurn["attachments"]> = [
      ...(input.referencedFiles ?? []).map((path) => ({
        name: path.split("/").pop() ?? path,
        path,
        mimeType: "text/plain",
      })),
      ...(input.images ?? []).map((image, index) => ({
        name: `image-${index + 1}`,
        path: `image-${index + 1}`,
        mimeType: image.mimeType,
      })),
    ];
    active.queued.push({
      id: `q_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`,
      text: input.text,
      delivery,
      promptText,
      attachments: attachments.length ? attachments : undefined,
    });
    this.emitQueue(active);
    await active.session.prompt(promptText, {
      images: images.length ? images : undefined,
      streamingBehavior: delivery,
    });
  }

  private emitQueue(active: ActiveSession): void {
    this.emit(active.threadId, {
      kind: "queue_update",
      queued: active.queued.map(({ id, text, delivery }) => ({
        id,
        text,
        delivery,
      })),
    });
  }

  async abort(threadId: string): Promise<string[]> {
    const active = this.sessions.get(threadId);
    if (!active) return [];
    active.interceptor.cancelAll("aborted");
    // Drop queued messages before aborting so Pi does not start them, and hand
    // their text back to the composer instead of losing it.
    const restored = active.queued.map((entry) => entry.text);
    active.queued = [];
    active.session.clearQueue();
    this.emitQueue(active);
    await active.session.abort();
    active.running = false;
    return restored;
  }

  /**
   * Moves the thread back to just before one of its user messages and sends
   * new text from there. The old branch stays in the JSONL file.
   */
  async editPrompt(
    threadId: string,
    userIndex: number,
    text: string,
  ): Promise<void> {
    const lock = this.locks.acquire(threadId, this.clientLabel);
    try {
      await this.rewindAndResend(threadId, userIndex, text);
    } finally {
      lock.release();
    }
  }

  private async rewindAndResend(
    threadId: string,
    userIndex: number,
    text: string,
  ): Promise<void> {
    const active = await this.ensureSession(threadId);
    if (active.running)
      throw new Error("Stop the current run before editing a message");
    const users = active.session.sessionManager
      .getBranch()
      .filter(
        (entry) => entry.type === "message" && entry.message.role === "user",
      );
    const target = users[userIndex];
    if (!target) throw new Error("That message is no longer in this thread");
    await active.session.navigateTree(target.id);
    await this.sendPrompt({ threadId, text });
  }

  latestChanges(threadId: string): RunChanges | null {
    const stored = this.database.latestRunChanges(threadId);
    return stored ? toRunChanges(stored) : null;
  }

  async undoChanges(
    threadId: string,
    runId: string,
  ): Promise<{ ok: boolean; error?: string; next: RunChanges | null }> {
    if (this.isRunning(threadId)) {
      return {
        ok: false,
        error: "Wait for the run to finish.",
        next: this.latestChanges(threadId),
      };
    }
    const stored = this.database.getRunChanges(runId);
    const thread = this.requireThread(threadId);
    const workspace = this.database.getWorkspace(thread.workspaceId);
    if (!stored || stored.threadId !== threadId || !workspace) {
      return {
        ok: false,
        error: "Nothing to undo.",
        next: this.latestChanges(threadId),
      };
    }
    const result = await restoreRun(
      workspace.rootPath,
      stored.beforeTree,
      stored.afterTree,
      stored.files,
    );
    if (!result.ok) {
      return {
        ok: false,
        error: result.error,
        next: this.latestChanges(threadId),
      };
    }
    this.database.markRunReverted(runId);
    const list = stored.files.map((file) => file.path).join(", ");
    const notes = this.pendingNotes.get(threadId) ?? [];
    notes.push(
      `The user undid your file changes from an earlier turn (${list}). Those files are back to their previous content.`,
    );
    this.pendingNotes.set(threadId, notes);
    const next = this.latestChanges(threadId);
    this.emit(threadId, { kind: "changes_update", changes: next });
    return { ok: true, next };
  }

  private async recordRunChanges(active: ActiveSession): Promise<void> {
    const pendingBefore = active.runBefore;
    active.runBefore = null;
    if (!pendingBefore) return;
    const before = await pendingBefore;
    if (!before) return;
    const thread = this.database.getThread(active.threadId);
    const workspace = thread
      ? this.database.getWorkspace(thread.workspaceId)
      : null;
    if (!workspace) return;
    const after = await snapshotTree(workspace.rootPath);
    if (!after || after === before) return;
    const files = await diffTrees(workspace.rootPath, before, after);
    if (files.length === 0) return;
    this.database.addRunChanges({
      id: newId("run"),
      threadId: active.threadId,
      beforeTree: before,
      afterTree: after,
      files,
      createdAt: Date.now(),
    });
    this.emit(active.threadId, {
      kind: "changes_update",
      changes: this.latestChanges(active.threadId),
    });
  }

  async compact(threadId: string): Promise<ContextUsage> {
    const lock = this.locks.acquire(threadId, this.clientLabel);
    try {
      const active = await this.ensureSession(threadId);
      const thread = this.requireThread(threadId);
      await this.providerActivity.before?.(thread.modelProvider);
      try {
        await active.session.compact();
      } finally {
        this.providerActivity.after?.(thread.modelProvider);
      }
      return toSharedUsage(active.session.getContextUsage());
    } finally {
      lock.release();
    }
  }

  /** Whether another live Kip process is driving this thread. */
  isLockedElsewhere(threadId: string): boolean {
    return this.locks.heldByOther(threadId);
  }

  resolveApproval(
    threadId: string,
    toolCallId: string,
    approved: boolean,
    rememberForSession = false,
    reason?: string,
  ): void {
    const active = this.sessions.get(threadId);
    if (!active) return;
    active.interceptor.resolveApproval(
      toolCallId,
      approved,
      rememberForSession,
      reason,
    );
    const block = findToolBlock(active.currentTurn, toolCallId);
    if (block && block.status === "awaiting_approval") {
      block.status = approved ? "running" : "denied";
    }
    this.emit(threadId, {
      kind: "tool_approved",
      turnId: active.currentTurn?.id ?? "",
      toolCallId,
      approved,
    });
  }

  async updateThreadModel(
    threadId: string,
    provider: string,
    modelId: string,
  ): Promise<void> {
    const active = this.sessions.get(threadId);
    const model = this.registry.getModel(provider, modelId);
    this.database.updateThread(threadId, { modelProvider: provider, modelId });
    if (active && model) {
      await active.session.setModel(model as never);
    }
  }

  setThinkingLevel(threadId: string, level: ThinkingLevel): void {
    this.database.updateThread(threadId, { thinkingLevel: level });
    const active = this.sessions.get(threadId);
    if (active) active.session.setThinkingLevel(level);
  }

  /**
   * Switches an untouched thread between Agent and Chat. A thread keeps the mode
   * it was given as soon as its first message lands, because the request shape
   * already recorded in the transcript cannot be rebuilt.
   */
  async setThreadMode(threadId: string, mode: ThreadMode): Promise<void> {
    const thread = this.requireThread(threadId);
    if (thread.mode === mode) return;
    if (this.isRunning(threadId))
      throw new Error("Stop the run before switching modes");
    const { turns } = await this.loadTurns(threadId);
    if (turns.length > 0) {
      throw new Error("Start a new thread to switch between Agent and Chat");
    }
    await this.disposeSession(threadId);
    this.database.updateThread(threadId, { mode });
  }

  setThreadApprovalPolicy(
    threadId: string,
    policy: ApprovalPolicy | null,
  ): void {
    this.database.updateThread(threadId, { approvalPolicy: policy });
    this.reevaluateApprovals(threadId);
  }

  reevaluateApprovals(threadId?: string): void {
    const targets = threadId
      ? [this.sessions.get(threadId)].filter((s): s is ActiveSession =>
          Boolean(s),
        )
      : [...this.sessions.values()];
    for (const active of targets) {
      const approved = active.interceptor.reevaluatePending();
      for (const toolCallId of approved) {
        const block = findToolBlock(active.currentTurn, toolCallId);
        if (block) block.status = "running";
        this.emit(active.threadId, {
          kind: "tool_approved",
          turnId: active.currentTurn?.id ?? "",
          toolCallId,
        });
      }
    }
  }

  /** Aborts and releases a thread's in-memory Pi session (e.g. when deleted). */
  async disposeSession(threadId: string): Promise<void> {
    this.pendingNotes.delete(threadId);
    const active = this.sessions.get(threadId);
    if (!active) return;
    this.sessions.delete(threadId);
    active.buffer.clear();
    active.interceptor.cancelAll("disposed");
    active.queued = [];
    try {
      active.session.clearQueue();
      if (active.running) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          active.session.abort(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_500);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      }
    } catch {
      // Best-effort abort during disposal.
    }
    active.running = false;
    try {
      active.unsubscribe();
      active.session.dispose();
    } catch {
      // Disposal must never throw.
    }
  }

  async shutdown(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.disposeSession(id)));
    this.sessions.clear();
    this.pendingNotes.clear();
  }

  private evictIdleSessions(keepThreadId: string): void {
    const idle = [...this.sessions.values()]
      .filter(
        (item) =>
          item.threadId !== keepThreadId &&
          !item.running &&
          item.interceptor.pendingCount === 0,
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    while (idle.length > this.maxIdleSessions) {
      const victim = idle.shift();
      if (!victim) break;
      void this.disposeSession(victim.threadId);
    }
  }

  private async ensureSession(threadId: string): Promise<ActiveSession> {
    const existing = this.sessions.get(threadId);
    if (existing) {
      existing.lastActiveAt = Date.now();
      return existing;
    }
    const inflight = this.initializing.get(threadId);
    if (inflight) return inflight;

    const creating = this.createSession(threadId).finally(() => {
      this.initializing.delete(threadId);
    });
    this.initializing.set(threadId, creating);
    return creating;
  }

  private async createSession(threadId: string): Promise<ActiveSession> {
    const thread = this.requireThread(threadId);
    const workspace = this.database.getWorkspace(thread.workspaceId);
    if (!workspace) throw new Error("Workspace not found");
    const model = await this.resolveModel(thread);
    if (!model)
      throw new Error(
        "Add a model provider in Settings before starting a chat",
      );

    const sessionManager =
      thread.sessionFilePath && existsSync(thread.sessionFilePath)
        ? SessionManager.open(
            thread.sessionFilePath,
            undefined,
            workspace.rootPath,
          )
        : SessionManager.create(
            workspace.rootPath,
            getSessionDir(thread.workspaceId),
            { id: threadId },
          );

    let active: ActiveSession;
    const buffer = new FrameBuffer(this.emit, threadId);
    const interceptor = new ToolInterceptor({
      workspaceRoot: workspace.rootPath,
      threadId,
      policy: () =>
        this.database.getThread(threadId)?.approvalPolicy ??
        this.database.getSetting("approvalPolicy", "read-only-auto"),
      requestApproval: (payload) => this.requestApproval(threadId, payload),
      beforeTool: async () => {
        await this.sessions.get(threadId)?.runBefore;
      },
      hooks: this.hooks,
    });

    const chat = isChatThread(thread);
    let rawTools: AnyToolDefinition[] = [];
    let systemPromptSections: string[] = [];
    if (!chat) {
      [rawTools, systemPromptSections] = await Promise.all([
        this.toolRegistry.resolveTools({
          threadId,
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootPath,
        }),
        this.contextBuilder.buildSystemPromptSections({
          threadId,
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootPath,
          workspaceName: workspace.name,
        }),
      ]);
    }
    const tools = rawTools.map((tool) => interceptor.wrap(tool));

    const agentDir = join(getDataDir(), "agent");
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const systemPrompt = chat
      ? ""
      : (readSystemPromptOverride(agentDir) ?? KIP_SYSTEM_PROMPT);
    const settingsManager = SettingsManager.create(
      workspace.rootPath,
      agentDir,
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: workspace.rootPath,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: "",
      systemPromptOverride: () => systemPrompt,
      appendSystemPrompt: systemPromptSections,
      ...(chat ? { extensionFactories: [createChatPromptExtension()] } : {}),
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: workspace.rootPath,
      modelRuntime: this.registry.runtime,
      model: model as never,
      thinkingLevel: thread.thinkingLevel,
      sessionManager,
      settingsManager,
      resourceLoader,
      noTools: chat ? "all" : "builtin",
      customTools: tools,
      tools: tools.map((tool) => tool.name),
    });

    const path = session.sessionManager.getSessionFile();
    if (path && path !== thread.sessionFilePath) {
      this.database.updateThread(threadId, { sessionFilePath: path });
    }

    active = {
      threadId,
      session,
      interceptor,
      unsubscribe: () => {},
      running: false,
      lastActiveAt: Date.now(),
      currentTurn: null,
      textBlockId: null,
      thinkingBlockId: null,
      thinkingStartedAt: null,
      toolStartedAt: new Map(),
      firstPrompt: null,
      buffer,
      queued: [],
      runBefore: null,
      retryAttempt: 0,
      retryFailure: null,
      pendingRecovery: null,
      abortedRetryReason: null,
    };

    this.installGatewayStreamGuard(active, settingsManager);

    active.unsubscribe = session.subscribe((event) =>
      this.onSessionEvent(active, event),
    );
    this.sessions.set(threadId, active);
    this.evictIdleSessions(threadId);
    return active;
  }

  private async resolveModel(thread: ThreadSummary) {
    await this.registry.syncWithDatabase();
    let model = this.registry.getModel(thread.modelProvider, thread.modelId);
    if (model) return model;
    const fallback = await this.registry.ensureDefault();
    if (!fallback) return undefined;
    model = this.registry.getModel(fallback.provider, fallback.modelId);
    if (model) {
      this.database.updateThread(thread.id, {
        modelProvider: fallback.provider,
        modelId: fallback.modelId,
      });
    }
    return model;
  }

  private requestApproval(
    threadId: string,
    payload: ToolApprovalPayload,
  ): void {
    const active = this.sessions.get(threadId);
    if (!active) return;
    active.buffer.flush();
    const block = findToolBlock(active.currentTurn, payload.toolCallId);
    if (block) block.status = "awaiting_approval";
    this.emit(threadId, {
      kind: "tool_approval_required",
      turnId: active.currentTurn?.id ?? "",
      approval: payload,
    });
  }

  private onSessionEvent(
    active: ActiveSession,
    event: AgentSessionEvent,
  ): void {
    switch (event.type) {
      case "message_start": {
        if (event.message.role === "user") {
          this.onUserMessage(active, textOf(event.message.content));
          return;
        }
        if (event.message.role !== "assistant") return;
        if (!active.currentTurn) {
          const turn: ChatTurn = {
            id: `turn_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
            role: "assistant",
            blocks: [],
            createdAt: Date.now(),
          };
          active.currentTurn = turn;
          this.emit(active.threadId, { kind: "turn_start", turn });
        }
        active.textBlockId = null;
        active.thinkingBlockId = null;
        active.thinkingStartedAt = null;
        return;
      }
      case "message_update": {
        const assistantEvent = event.assistantMessageEvent;
        if (assistantEvent.type === "text_delta" && active.currentTurn) {
          const blockId = this.ensureTextBlock(active);
          active.buffer.push(
            "text_delta",
            active.currentTurn.id,
            blockId,
            assistantEvent.delta,
          );
        } else if (
          assistantEvent.type === "thinking_start" &&
          active.currentTurn
        ) {
          this.ensureThinkingBlock(active);
        } else if (
          assistantEvent.type === "thinking_delta" &&
          active.currentTurn
        ) {
          const blockId = this.ensureThinkingBlock(active);
          active.buffer.push(
            "thinking_delta",
            active.currentTurn.id,
            blockId,
            assistantEvent.delta,
          );
        } else if (
          assistantEvent.type === "thinking_end" &&
          active.currentTurn
        ) {
          active.buffer.flush();
          const blockId = this.ensureThinkingBlock(active);
          const durationMs =
            active.thinkingStartedAt === null
              ? 0
              : Math.max(0, Date.now() - active.thinkingStartedAt);
          const block = active.currentTurn.blocks.find(
            (item) => item.id === blockId,
          );
          if (block?.type === "thinking") {
            block.isComplete = true;
            block.durationMs = durationMs > 0 ? durationMs : undefined;
          }
          // Reset so another thinking block later in the same turn gets its own id and timer.
          active.thinkingBlockId = null;
          active.thinkingStartedAt = null;
          this.emit(active.threadId, {
            kind: "thinking_done",
            turnId: active.currentTurn.id,
            blockId,
            durationMs,
          });
        }
        return;
      }
      case "tool_execution_start": {
        if (!active.currentTurn) return;
        active.buffer.flush();
        active.toolStartedAt.set(event.toolCallId, Date.now());
        const args = (event.args ?? {}) as Record<string, unknown>;
        const block: ToolCallBlock = {
          type: "tool_call",
          id: event.toolCallId,
          toolName: event.toolName,
          args,
          status: "running",
          summaryLabel: summarizeToolCall(
            event.toolName,
            args,
            this.database.getWorkspace(
              this.requireThread(active.threadId).workspaceId,
            )?.rootPath ?? "",
          ),
        };
        active.currentTurn.blocks.push(block);
        this.emit(active.threadId, {
          kind: "tool_start",
          turnId: active.currentTurn.id,
          block,
        });
        return;
      }
      case "tool_execution_end": {
        if (!active.currentTurn) return;
        active.buffer.flush();
        const startedAt = active.toolStartedAt.get(event.toolCallId);
        active.toolStartedAt.delete(event.toolCallId);
        const durationMs =
          typeof event.durationMs === "number" && event.durationMs > 0
            ? event.durationMs
            : startedAt !== undefined
              ? Math.max(0, Date.now() - startedAt)
              : 0;
        const meta = active.interceptor.getMeta(event.toolCallId);
        const block = findToolBlock(active.currentTurn, event.toolCallId);
        const denial =
          event.isError &&
          /denied|blocked by Kip/i.test(textOf(event.result?.content));
        if (block) {
          block.status = denial
            ? "denied"
            : event.isError
              ? "error"
              : "completed";
          block.durationMs = durationMs > 0 ? durationMs : undefined;
          block.summaryLabel = meta?.summaryLabel ?? block.summaryLabel;
          block.risk = meta?.risk;
          block.outsideWorkspace = meta?.outsideWorkspace;
          block.diff = meta?.diff;
          block.output = textOf(event.result?.content);
        }
        this.emit(active.threadId, {
          kind: "tool_end",
          turnId: active.currentTurn.id,
          toolCallId: event.toolCallId,
          status: denial ? "denied" : event.isError ? "error" : "completed",
          output: textOf(event.result?.content),
          diff: meta?.diff,
          durationMs,
          summaryLabel:
            meta?.summaryLabel ?? block?.summaryLabel ?? "Tool call",
        });
        return;
      }
      case "agent_end": {
        const failure = lastAssistantFailure(event.messages);
        if (failure) active.retryFailure = failure;
        // A retry follows, and the retry budget running out is reported by
        // auto_retry_end, which carries the final error.
        if (event.willRetry || active.retryAttempt > 0) return;
        if (!failure) return;
        const providerId = this.activeProviderId(active);
        if (
          providerId &&
          this.providerActivity.onFailure &&
          !active.pendingRecovery
        ) {
          const reportStatus = (notice: GatewayStatusNotice) =>
            this.emitGatewayStatus(active.threadId, providerId, notice);
          void Promise.resolve(
            this.providerActivity.onFailure(
              providerId,
              {
                kind: inferFailureKind(failure),
                message: failure,
                willRetry: false,
              },
              reportStatus,
            ),
          ).catch(() => undefined);
        }
        this.sealThinking(active);
        this.emit(active.threadId, { kind: "turn_error", message: failure });
        return;
      }
      case "auto_retry_start": {
        active.buffer.flush();
        this.sealThinking(active);
        active.retryAttempt = event.attempt;
        this.emit(active.threadId, {
          kind: "retry_start",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          message: event.errorMessage,
        });
        const providerId = this.activeProviderId(active);
        if (providerId && this.providerActivity.onFailure) {
          const reportStatus = (notice: GatewayStatusNotice) =>
            this.emitGatewayStatus(active.threadId, providerId, notice);
          const recovery = Promise.resolve(
            this.providerActivity.onFailure(
              providerId,
              {
                kind: inferFailureKind(event.errorMessage),
                message: event.errorMessage,
                willRetry: true,
                attempt: event.attempt,
                maxAttempts: event.maxAttempts,
              },
              reportStatus,
            ),
          )
            .then((result) => {
              if (result?.abortRetry && active.session.isRetrying) {
                active.abortedRetryReason =
                  result.message ||
                  event.errorMessage ||
                  "The local gateway could not be restarted";
                active.session.abortRetry();
              }
              return result;
            })
            .catch(() => undefined);
          active.pendingRecovery = recovery;
          void recovery.finally(() => {
            if (active.pendingRecovery === recovery) {
              active.pendingRecovery = null;
            }
          });
        }
        return;
      }
      case "auto_retry_end": {
        active.retryAttempt = 0;
        const abortedReason = active.abortedRetryReason;
        active.abortedRetryReason = null;
        this.emit(active.threadId, {
          kind: "retry_end",
          attempt: event.attempt,
          success: event.success,
        });
        // A user stop request cancels the retry silently; a watchdog-aborted
        // retry still surfaces the degraded gateway reason to the user.
        if (event.success) return;
        if (event.finalError === "Retry cancelled" && !abortedReason) return;
        this.sealThinking(active);
        this.emit(active.threadId, {
          kind: "turn_error",
          message:
            abortedReason ||
            event.finalError ||
            active.retryFailure ||
            "The agent run failed",
        });
        return;
      }
      case "agent_settled": {
        active.buffer.flush();
        active.running = false;
        active.toolStartedAt.clear();
        if (active.queued.length) {
          active.queued = [];
          this.emitQueue(active);
        }
        this.emit(active.threadId, {
          kind: "usage_update",
          usage: toSharedUsage(active.session.getContextUsage()),
        });
        this.emit(active.threadId, { kind: "turn_complete" });
        void this.recordRunChanges(active).catch(() => undefined);
        const firstAssistantText = active.currentTurn
          ? active.currentTurn.blocks
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("\n")
              .trim()
          : "";
        active.currentTurn = null;
        active.textBlockId = null;
        active.thinkingBlockId = null;
        active.retryAttempt = 0;
        active.retryFailure = null;
        if (active.firstPrompt) {
          const firstPrompt = active.firstPrompt;
          const fallbackTitle = titleFromPrompt(firstPrompt);
          active.firstPrompt = null;
          this.database.updateThread(active.threadId, { title: fallbackTitle });
          this.emit(active.threadId, {
            kind: "thread_title_updated",
            title: fallbackTitle,
          });
          void this.enhanceThreadTitle(
            active.threadId,
            firstPrompt,
            firstAssistantText,
            fallbackTitle,
          );
        }
        return;
      }
      default:
        return;
    }
  }

  private async enhanceThreadTitle(
    threadId: string,
    userText: string,
    assistantText: string,
    fallbackTitle: string,
  ): Promise<void> {
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: userText },
    ];
    if (assistantText) {
      messages.push({ role: "assistant", content: assistantText });
    }
    const aiTitle = await generateTitleWithPlugins(this.database, {
      mode: "initial",
      messages,
    });
    if (!aiTitle) return;
    // Never overwrite a title the user renamed while the request was in flight.
    const current = this.database.getThread(threadId);
    if (!current || current.title !== fallbackTitle) return;
    this.database.updateThread(threadId, { title: aiTitle });
    this.emit(threadId, { kind: "thread_title_updated", title: aiTitle });
  }

  async regenerateThreadTitle(threadId: string): Promise<string | null> {
    const { turns } = await this.loadTurns(threadId);
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const turn of turns) {
      const content = turn.blocks
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (!content) continue;
      messages.push({ role: turn.role, content });
    }
    if (!messages.some((m) => m.role === "user")) return null;
    const aiTitle = await generateTitleWithPlugins(this.database, {
      mode: "conversation",
      messages: messages.slice(-10),
    });
    if (!aiTitle) return null;
    this.database.updateThread(threadId, { title: aiTitle });
    this.emit(threadId, { kind: "thread_title_updated", title: aiTitle });
    return aiTitle;
  }

  /**
   * Pi emits message_start for every user message, including the one that
   * started the run. Only messages we queued mid-run split the transcript.
   */
  private onUserMessage(active: ActiveSession, text: string): void {
    const index = active.queued.findIndex((entry) =>
      text.startsWith(entry.promptText),
    );
    if (index === -1) return;
    const [entry] = active.queued.splice(index, 1);
    this.emitQueue(active);
    if (!entry) return;
    active.buffer.flush();
    active.currentTurn = null;
    active.textBlockId = null;
    active.thinkingBlockId = null;
    active.thinkingStartedAt = null;
    this.emit(active.threadId, {
      kind: "user_turn",
      turn: {
        id: `user_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
        role: "user",
        blocks: [{ type: "text", id: `utxt_${entry.id}`, text: entry.text }],
        attachments: entry.attachments,
        createdAt: Date.now(),
      },
    });
  }

  private ensureTextBlock(active: ActiveSession): string {
    if (active.textBlockId) return active.textBlockId;
    const id = `txt_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
    active.currentTurn?.blocks.push({ type: "text", id, text: "" });
    active.textBlockId = id;
    return id;
  }

  private ensureThinkingBlock(active: ActiveSession): string {
    if (active.thinkingBlockId) return active.thinkingBlockId;
    const id = `thk_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
    active.currentTurn?.blocks.push({
      type: "thinking",
      id,
      thinking: "",
      isComplete: false,
    });
    active.thinkingBlockId = id;
    active.thinkingStartedAt = Date.now();
    return id;
  }

  /** Closes an in-flight thinking block so a failed attempt stops shimmering. */
  private sealThinking(active: ActiveSession): void {
    const turn = active.currentTurn;
    const blockId = active.thinkingBlockId;
    if (!turn || !blockId) return;
    const durationMs =
      active.thinkingStartedAt === null
        ? 0
        : Math.max(0, Date.now() - active.thinkingStartedAt);
    const block = turn.blocks.find((item) => item.id === blockId);
    if (block?.type === "thinking") {
      block.isComplete = true;
      block.durationMs = durationMs > 0 ? durationMs : undefined;
    }
    active.thinkingBlockId = null;
    active.thinkingStartedAt = null;
    this.emit(active.threadId, {
      kind: "thinking_done",
      turnId: turn.id,
      blockId,
      durationMs,
    });
  }

  private emitGatewayStatus(
    threadId: string,
    providerId: string,
    notice: GatewayStatusNotice,
  ): void {
    this.emit(threadId, {
      kind: "gateway_status",
      providerId,
      phase: notice.phase,
      message: notice.message,
      attempt: notice.attempt,
      maxAttempts: notice.maxAttempts,
      startedAt: notice.startedAt,
      timeoutMs: notice.timeoutMs,
    });
  }

  private activeProviderId(active: ActiveSession): string | null {
    const modelProvider = active.session.model?.provider;
    if (modelProvider) return modelProvider;
    return this.database.getThread(active.threadId)?.modelProvider ?? null;
  }

  /**
   * Wraps the session's stream function so locally managed gateways get:
   * - Tighter first-byte and stream-idle stall timeouts (instead of Pi's 5m default)
   * - Serialization behind any in-flight restart so retries hit the fresh process
   * - Zero interference with remote API providers (policy === null passes through)
   */
  private installGatewayStreamGuard(
    active: ActiveSession,
    settingsManager: SettingsManager,
  ): void {
    const baseStream = active.session.agent.streamFunction;
    active.session.agent.streamFunction = async (
      streamModel,
      llmContext,
      streamOptions,
    ) => {
      const providerId = streamModel.provider;
      const policy = this.providerActivity.requestPolicy?.(providerId) ?? null;
      if (!policy) {
        return baseStream(streamModel, llmContext, streamOptions);
      }

      const reportStatus = (notice: GatewayStatusNotice) =>
        this.emitGatewayStatus(active.threadId, providerId, notice);

      const outerSignal = streamOptions?.signal;
      try {
        if (active.pendingRecovery) {
          const result = await raceWithSignal(
            active.pendingRecovery,
            outerSignal,
          );
          if (result && result.abortRetry) {
            return syntheticErrorStream(
              streamModel,
              result.message || "The local gateway could not be restarted.",
            );
          }
        }
        await this.providerActivity.beforeAttempt?.(providerId, {
          signal: outerSignal,
          reportStatus,
        });
      } catch (error) {
        if (outerSignal?.aborted) {
          return syntheticErrorStream(
            streamModel,
            "Request was aborted",
            "aborted",
          );
        }
        const message =
          error instanceof Error
            ? error.message
            : "The local gateway is unavailable.";
        return syntheticErrorStream(streamModel, message, "error");
      }

      const configuredTimeout = settingsManager.getHttpIdleTimeoutMs();
      const effectiveConfigured =
        configuredTimeout === 0 ? Number.POSITIVE_INFINITY : configuredTimeout;
      const firstByteTimeoutMs = Math.min(
        policy.firstByteTimeoutMs,
        effectiveConfigured,
      );
      const streamIdleTimeoutMs = Math.min(
        policy.streamIdleTimeoutMs,
        effectiveConfigured,
      );

      const attemptController = new AbortController();
      const onOuterAbort = () => attemptController.abort(outerSignal?.reason);
      if (outerSignal?.aborted) {
        attemptController.abort(outerSignal.reason);
      } else {
        outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
      }

      let stalledReason: string | null = null;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      const clearStallTimer = () => {
        if (stallTimer !== null) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
      };
      const armStallTimer = (ms: number, reason: string) => {
        clearStallTimer();
        if (!Number.isFinite(ms) || ms <= 0) return;
        stallTimer = setTimeout(() => {
          stallTimer = null;
          if (outerSignal?.aborted) return;
          stalledReason = reason;
          attemptController.abort(new Error(reason));
        }, ms);
        (stallTimer as { unref?: () => void }).unref?.();
      };

      // Until the first stream event the run only shows a timer, so say what
      // it is waiting for and how long it may wait.
      let waiting = true;
      const endWaiting = () => {
        if (!waiting) return;
        waiting = false;
        reportStatus({ phase: "ready", message: "" });
      };
      reportStatus({
        phase: "waiting",
        message: policy.waitingMessage || "Waiting for the local gateway",
        startedAt: Date.now(),
        ...(Number.isFinite(firstByteTimeoutMs)
          ? { timeoutMs: firstByteTimeoutMs }
          : {}),
      });

      const cleanup = () => {
        clearStallTimer();
        outerSignal?.removeEventListener("abort", onOuterAbort);
        endWaiting();
      };

      armStallTimer(
        firstByteTimeoutMs,
        `Local gateway timed out waiting for response (${formatTimeoutLabel(firstByteTimeoutMs)})`,
      );

      let innerStream: Awaited<ReturnType<typeof baseStream>>;
      try {
        innerStream = await baseStream(streamModel, llmContext, {
          ...streamOptions,
          signal: attemptController.signal,
          ...(Number.isFinite(firstByteTimeoutMs)
            ? { timeoutMs: firstByteTimeoutMs }
            : {}),
        } as typeof streamOptions);
      } catch (error) {
        cleanup();
        throw error;
      }

      return wrapMonitoredStream(innerStream, {
        onEvent: (event) => {
          // pi-ai pushes "start" once the response headers arrive; content
          // events follow. Either one means the gateway answered.
          endWaiting();
          if (event.type === "done" || event.type === "error") {
            cleanup();
            if (event.type === "done") {
              this.providerActivity.onSuccess?.(providerId);
            }
          } else {
            armStallTimer(
              streamIdleTimeoutMs,
              `Local gateway stream timed out (no data for ${formatTimeoutLabel(streamIdleTimeoutMs)})`,
            );
          }
        },
        onFinally: cleanup,
        getStallReason: () => (outerSignal?.aborted ? null : stalledReason),
      });
    };
  }

  private requireThread(threadId: string): ThreadSummary {
    const thread = this.database.getThread(threadId);
    if (!thread) throw new Error("Thread not found");
    return thread;
  }
}

export function readSystemPromptOverride(agentDir: string): string | undefined {
  const filePath = join(agentDir, "SYSTEM.md");
  if (!existsSync(filePath)) return undefined;
  try {
    const content = readFileSync(filePath, "utf8")
      .replace(/^\uFEFF/, "")
      .trim();
    return content || undefined;
  } catch {
    return undefined;
  }
}

function toRunChanges(stored: StoredRunChanges): RunChanges {
  return {
    id: stored.id,
    threadId: stored.threadId,
    files: stored.files,
    added: stored.files.reduce((sum, file) => sum + file.added, 0),
    removed: stored.files.reduce((sum, file) => sum + file.removed, 0),
    createdAt: stored.createdAt,
  };
}

function findToolBlock(
  turn: ChatTurn | null,
  toolCallId: string,
): ToolCallBlock | undefined {
  if (!turn) return undefined;
  for (const block of turn.blocks) {
    if (block.type === "tool_call" && block.id === toolCallId) return block;
  }
  return undefined;
}

/** The error message of a run's final assistant message, if that run failed. */
function lastAssistantFailure(messages: readonly unknown[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as
      { role?: string; stopReason?: string; errorMessage?: string } | undefined;
    if (!message || message.role !== "assistant") continue;
    if (message.stopReason !== "error") return null;
    return message.errorMessage || "The agent run failed";
  }
  return null;
}

/** Chat threads have no tools, no system prompt, and write nothing to the workspace. */
function isChatThread(thread: { mode: ThreadMode }): boolean {
  return thread.mode === "chat";
}

function inferFailureKind(message: string): GatewayFailureKind {
  if (/stalled|no data/i.test(message)) return "stall";
  if (/timed? out|timeout|etimedout/i.test(message)) return "timeout";
  if (
    /econnrefused|econnreset|epipe|connection|socket|fetch failed|unable to connect|other side closed|stream ended without|stream disconnected/i.test(
      message,
    )
  ) {
    return "transport";
  }
  if (/\b50[0234]\b|bad gateway|service unavailable|gateway timeout|server.?error/i.test(message)) {
    return "server_error";
  }
  return "unknown";
}

function formatTimeoutLabel(ms: number): string {
  if (ms >= 1_000) return `${Math.round(ms / 1_000)}s`;
  return `${Math.max(1, Math.round(ms))}ms`;
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("Request was aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Request was aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function syntheticErrorStream<T>(
  model: { api: string; provider: string; id: string },
  errorMessage: string,
  stopReason: "error" | "aborted" = "error",
): T {
  const finalMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
  const event = {
    type: "error",
    reason: stopReason,
    error: finalMessage,
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield event;
    },
    result: async () => finalMessage,
  } as unknown as T;
}

/**
 * Wraps a Pi AssistantMessageEventStream so every event resets the stall timer,
 * and a stall-triggered abort is rewritten into a retryable timeout error
 * (whereas a real user abort stays `aborted`).
 */
function wrapMonitoredStream<
  TStream extends AsyncIterable<{
    type: string;
    reason?: string;
    error?: { stopReason?: string; errorMessage?: string };
  }> & { result: () => Promise<unknown> },
>(
  inner: TStream,
  hooks: {
    onEvent: (event: { type: string }) => void;
    onFinally: () => void;
    getStallReason: () => string | null;
  },
): TStream {
  let rewrittenResult: unknown | undefined;

  const rewriteErrorMessage = (
    message: { stopReason?: string; errorMessage?: string } | undefined,
  ) => {
    if (!message) return message;
    const stallReason = hooks.getStallReason();
    if (stallReason) {
      return {
        ...message,
        stopReason: "error",
        errorMessage: stallReason,
      };
    }
    // Bun's raw connect failures (e.g. "Unable to connect...") may not match
    // Pi's retryable error pattern; normalize so Pi triggers retry & recovery.
    if (
      message.stopReason === "error" &&
      message.errorMessage &&
      /unable to connect|econnrefused|econnreset/i.test(message.errorMessage) &&
      !/connection.?error|connection.?refused|timed? out/i.test(
        message.errorMessage,
      )
    ) {
      return {
        ...message,
        errorMessage: `${message.errorMessage} (connection error)`,
      };
    }
    return message;
  };

  return {
    async *[Symbol.asyncIterator]() {
      try {
        for await (const rawEvent of inner) {
          hooks.onEvent(rawEvent);
          if (rawEvent.type === "error") {
            const rewritten = rewriteErrorMessage(rawEvent.error);
            if (rewritten !== rawEvent.error) {
              rewrittenResult = rewritten;
              yield {
                ...rawEvent,
                reason: rewritten?.stopReason ?? rawEvent.reason,
                error: rewritten,
              };
              continue;
            }
          }
          yield rawEvent;
        }
      } finally {
        hooks.onFinally();
      }
    },
    async result() {
      const base = await inner.result();
      if (rewrittenResult !== undefined) return rewrittenResult;
      const rewritten = rewriteErrorMessage(
        base as { stopReason?: string; errorMessage?: string } | undefined,
      );
      return rewritten ?? base;
    },
  } as unknown as TStream;
}
