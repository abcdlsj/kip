/**
 * Strongly typed Electrobun RPC contract.
 * Request/response pairs are used for state changes; streamed agent output is a
 * one-way message so it can be coalesced on the Bun side.
 */
import type {
  AccountStatus,
  AccountSyncResult,
  AgentStreamEnvelope,
  DeviceSignInChallenge,
  DeviceSignInPollResult,
  ApprovalPolicy,
  ChatTurn,
  CliInstallStatus,
  CliTuiLayout,
  ContextUsage,
  CreateThreadInput,
  CuePermission,
  CuePresetStatus,
  FileSuggestion,
  McpServerConfig,
  McpServerStatus,
  ModelOption,
  PluginMarketplace,
  PluginProbeResult,
  PluginSummary,
  ProviderModel,
  ProviderProtocol,
  ProviderRecord,
  RunChanges,
  SendPromptInput,
  SettingsSnapshot,
  SkillSummary,
  SyncConfig,
  SyncProvider,
  ThemeMode,
  ThinkingLevel,
  ThreadMode,
  ThreadSummary,
  UpdateHandoffAppState,
  UpdateHandoffPayload,
  UpdateStatus,
  WindowAction,
  Workspace,
} from "./types";

export interface SaveProviderInput {
  id: string;
  displayName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  models: ProviderModel[];
}

export interface UpdateSettingsInput {
  theme?: ThemeMode;
  approvalPolicy?: ApprovalPolicy;
  defaultProvider?: string;
  defaultModelId?: string;
  defaultThinkingLevel?: ThinkingLevel;
  sidebarCollapsed?: boolean;
  cliTuiLayout?: CliTuiLayout;
}

export interface KipRPCSchema {
  bun: {
    requests: {
      listWorkspaces: { params: void; response: Workspace[] };
      pickAndCreateWorkspace: { params: void; response: Workspace | null };
      removeWorkspace: { params: { workspaceId: string }; response: void };
      listWorkspaceFiles: {
        params: { workspaceId: string; query: string };
        response: FileSuggestion[];
      };

      listThreads: {
        params: { workspaceId: string };
        response: ThreadSummary[];
      };
      createThread: { params: CreateThreadInput; response: ThreadSummary };
      loadThreadTurns: {
        params: { threadId: string };
        response: { turns: ChatTurn[]; usage: ContextUsage };
      };
      deleteThread: { params: { threadId: string }; response: void };
      renameThread: {
        params: { threadId: string; title: string };
        response: void;
      };
      regenerateThreadTitle: {
        params: { threadId: string };
        response: { title: string | null };
      };
      setThreadModel: {
        params: { threadId: string; provider: string; modelId: string };
        response: void;
      };
      setThinkingLevel: {
        params: { threadId: string; level: ThinkingLevel };
        response: void;
      };
      setThreadMode: {
        params: { threadId: string; mode: ThreadMode };
        response: void;
      };
      setThreadApprovalPolicy: {
        params: { threadId: string; policy: ApprovalPolicy | null };
        response: void;
      };
      compactThread: { params: { threadId: string }; response: ContextUsage };

      sendPrompt: { params: SendPromptInput; response: { accepted: boolean } };
      /** Returns the text of queued messages that were dropped, so the view can restore them. */
      abortThread: {
        params: { threadId: string };
        response: { restored: string[] };
      };
      resolveToolApproval: {
        params: {
          threadId: string;
          toolCallId: string;
          approved: boolean;
          rememberForSession?: boolean;
          /** Optional reason shown to the model when the call is denied. */
          reason?: string;
        };
        response: void;
      };
      /** Rewinds the thread to before the given user message and sends new text. */
      editPrompt: {
        params: { threadId: string; userIndex: number; text: string };
        response: { accepted: boolean };
      };
      getRunChanges: {
        params: { threadId: string };
        response: RunChanges | null;
      };
      undoRunChanges: {
        params: { threadId: string; runId: string };
        response: { ok: boolean; error?: string; next: RunChanges | null };
      };

      getSettings: { params: void; response: SettingsSnapshot };
      updateSettings: {
        params: UpdateSettingsInput;
        response: SettingsSnapshot;
      };
      setProviderApiKey: {
        params: { provider: string; apiKey: string };
        response: { valid: boolean };
      };
      removeProviderApiKey: { params: { provider: string }; response: void };
      listProviders: { params: void; response: ProviderRecord[] };
      saveProvider: { params: SaveProviderInput; response: ProviderRecord };
      deleteProvider: { params: { provider: string }; response: void };
      testProvider: {
        params: { provider: string };
        response: { connected: boolean; latencyMs?: number; error?: string };
      };
      fetchProviderModels: {
        params: { baseUrl: string; apiKey?: string };
        response: { models: ProviderModel[]; error?: string };
      };
      listPlugins: { params: void; response: PluginSummary[] };
      /** The shipped catalog: who wrote each plugin, what it may touch, the notice. */
      getMarketplace: { params: void; response: PluginMarketplace };
      /** Opens a plugin's own window; the plugin supplies the page and its logic. */
      openPluginWindow: { params: { plugin: string }; response: void };
      updatePlugin: {
        params: {
          plugin: string;
          enabled?: boolean;
          /** Records that the user accepted this plugin's permissions. */
          accepted?: boolean;
          values?: Record<string, string>;
        };
        response: PluginSummary;
      };
      probePlugin: {
        params: { plugin: string; values: Record<string, string> };
        response: PluginProbeResult;
      };
      getAvailableModels: { params: void; response: ModelOption[] };

      getSyncConfig: { params: void; response: SyncConfig };
      updateSyncConfig: {
        params: {
          provider?: SyncProvider;
          enabled: boolean;
          endpoint?: string;
          region?: string;
          bucket?: string;
          prefix?: string;
          accessKeyId?: string;
          secretAccessKey?: string;
          googleClientId?: string;
          googleClientSecret?: string;
          googleFolderName?: string;
        };
        response: { connected: boolean; error?: string };
      };
      connectGoogleDrive: {
        params: {
          clientId: string;
          clientSecret?: string;
          folderName?: string;
        };
        response: { connected: boolean; email?: string | null; error?: string };
      };
      disconnectGoogleDrive: { params: void; response: void };
      triggerSync: {
        params: void;
        response: { pushed: number; pulled: number; syncedAt: number };
      };

      exportThreadMarkdown: {
        params: { threadId: string };
        response: { savedPath: string | null };
      };
      exportFullBackupBundle: {
        params: void;
        response: { savedPath: string | null };
      };
      importBackupBundle: {
        params: void;
        response: { importedThreads: number };
      };

      windowControl: { params: { action: WindowAction }; response: void };

      /** Seamless Ed25519 auto-updater endpoints. */
      updaterGetStatus: { params: void; response: UpdateStatus };
      updaterCheckNow: { params: void; response: UpdateStatus };
      updaterDownloadUpdate: { params: void; response: UpdateStatus };
      updaterCommitRestart: {
        params: { appState: UpdateHandoffAppState };
        response: { started: boolean };
      };
      updaterTakeHandoff: {
        params: void;
        response: UpdateHandoffPayload | null;
      };
      /** Opens the release page in the default browser when in-place apply is unavailable. */
      openUpdatePage: { params: void; response: { opened: boolean } };
      /** Agents still working, so the restart gate can defer interrupting them. */
      getRunningThreadCount: { params: void; response: number };

      /** Command-line (`kip`) PATH installation management. */
      getCliStatus: { params: void; response: CliInstallStatus };
      installCli: { params: void; response: CliInstallStatus };
      uninstallCli: { params: void; response: CliInstallStatus };

      /** Model Context Protocol (MCP) server configuration & tool discovery. */
      listMcpServers: { params: void; response: McpServerStatus[] };
      saveMcpServer: { params: McpServerConfig; response: McpServerStatus };
      deleteMcpServer: { params: { id: string }; response: void };
      testMcpServer: { params: { id: string }; response: McpServerStatus };
      refreshMcpTools: { params: { id?: string }; response: McpServerStatus[] };

      /** Local & workspace SKILL.md discovery and toggling. */
      listSkills: {
        params: { workspaceId?: string };
        response: SkillSummary[];
      };
      setSkillEnabled: {
        params: { id: string; enabled: boolean; workspaceId?: string };
        response: SkillSummary[];
      };

      /** One-click `cue` Computer Use preset & macOS permission boundary check. */
      getCueStatus: { params: void; response: CuePresetStatus };
      requestCuePermission: {
        params: { permission: CuePermission };
        response: void;
      };
      setCueEnabled: {
        params: { enabled: boolean; binaryPath?: string; args?: string[] };
        response: CuePresetStatus;
      };

      /** Account & end-to-end encrypted cross-device configuration sync. */
      getAccountStatus: {
        params: { refreshRemote?: boolean } | void;
        response: AccountStatus;
      };
      connectAccountServer: {
        params: { serverUrl: string };
        response: AccountStatus;
      };
      disconnectAccountServer: {
        params: void;
        response: AccountStatus;
      };
      takePendingNavigation: {
        params: void;
        response: { tab: "account" } | null;
      };
      startBrowserSignIn: {
        params: {
          serverUrl?: string;
          deviceName?: string;
        } | void;
        response: AccountStatus;
      };
      cancelAccountSignIn: { params: void; response: void };
      startDeviceSignIn: {
        params: {
          serverUrl?: string;
          deviceName?: string;
        } | void;
        response: DeviceSignInChallenge;
      };
      pollDeviceSignIn: {
        params: { deviceCode: string };
        response: DeviceSignInPollResult;
      };
      loginWithRecoveryKey: {
        params: {
          email: string;
          recoveryKey: string;
          serverUrl?: string;
          deviceName?: string;
        };
        response: AccountStatus;
      };
      unlockAccountVault: {
        params: { recoveryKey: string };
        response: AccountStatus;
      };
      openAccountConsole: {
        params: { serverUrl?: string } | void;
        response: { opened: boolean };
      };
      logoutAccount: { params: void; response: AccountStatus };
      syncAccountNow: {
        params: void;
        response: { status: AccountStatus; result: AccountSyncResult };
      };
      updateAccountOptions: {
        params: {
          serverUrl?: string;
          deviceName?: string;
          autoSync?: boolean;
          includeSecrets?: boolean;
        };
        response: AccountStatus;
      };
      revokeAccountSession: {
        params: { sessionId: string };
        response: AccountStatus;
      };
    };
    messages: {};
  };
  webview: {
    requests: {};
    messages: {
      agentStreamEvent: AgentStreamEnvelope;
      syncStatus: { state: "idle" | "running" | "error"; message?: string };
      /** Pushed when account sign-in/sync state changes. */
      accountStatus: AccountStatus;
      /** Pushed when remote account config has been applied locally. */
      configSynced: { revision: number; syncedAt: number };
      /** Pushed when a deep link asks the view to open a specific Settings tab. */
      openSettings: { tab: "account" };
      /** Sent when the user clicks the notch indicator. */
      focusThread: { threadId: string };
      /** Window chrome state for the in-app buttons on Windows and Linux. */
      windowState: { maximized: boolean };
      /** Pushed whenever the update check changes state. */
      updateStatus: UpdateStatus;
    };
  };
}
