import { useEffect, useState } from "react";
import { AppShell } from "./components/layout/AppShell";
import { Logo } from "./components/layout/Logo";
import { CommandPalette } from "./components/modals/CommandPalette";
import { SettingsModal } from "./components/modals/SettingsModal";
import { initAutoUpdateListeners } from "./lib/auto-update";
import { stopThread } from "./lib/send";
import { applyUpdateHandoff } from "./lib/update-handoff";
import {
  onAccountStatus,
  onAgentStream,
  onConfigSynced,
  onFocusThread,
  onOpenSettings,
  onSyncStatus,
  onWindowState,
  request,
} from "./rpc-client";
import { useChatStore } from "./stores/chat-store";
import { useUiStore } from "./stores/ui-store";
import { useWorkspaceStore } from "./stores/workspace-store";

export default function App() {
  const [booted, setBooted] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const activeThreadId = useWorkspaceStore((state) => state.activeThreadId);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await Promise.all([
        useUiStore.getState().initialize(),
        useWorkspaceStore.getState().initialize(),
      ]);
      try {
        const handoff = await request("updaterTakeHandoff", undefined);
        if (handoff && !cancelled) {
          await applyUpdateHandoff(handoff);
        }
      } catch {
        // Best-effort handoff restore must never block boot.
      }
      try {
        const pendingNav = await request("takePendingNavigation", undefined);
        if (pendingNav && !cancelled) {
          useUiStore.getState().openSettings(pendingNav.tab);
        }
      } catch {
        // Best-effort deep-link navigation restore must never block boot.
      }
      if (!cancelled) setBooted(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!booted || !activeThreadId) return;
    void useChatStore
      .getState()
      .load(activeThreadId)
      .catch(() => undefined);
  }, [activeThreadId, booted]);

  useEffect(() => {
    return onAgentStream(({ threadId, event }) => {
      useChatStore.getState().applyEvent(threadId, event);
      useWorkspaceStore.getState().applyStreamMeta(threadId, {
        kind: event.kind,
        title: event.kind === "thread_title_updated" ? event.title : undefined,
      });
      if (event.kind === "turn_start") {
        useWorkspaceStore.getState().markThreadNonEmpty(threadId);
        useWorkspaceStore.getState().setThreadRunning(threadId, true);
      } else if (
        event.kind === "turn_complete" ||
        event.kind === "turn_error"
      ) {
        const workspace = useWorkspaceStore.getState();
        workspace.setThreadRunning(threadId, false);
        if (threadId !== workspace.activeThreadId || !document.hasFocus()) {
          workspace.markUnread(threadId);
        }
        // The run may have changed files; refresh the branch and dirty count.
        void workspace.refreshWorkspaces();
      }
    });
  }, []);

  useEffect(() => {
    let lastSyncAt = 0;
    const silentSync = () => {
      const now = Date.now();
      if (now - lastSyncAt < 2000) return;
      lastSyncAt = now;
      const workspace = useWorkspaceStore.getState();
      const active = workspace.activeThreadId;
      void workspace.syncSilently().then(() => {
        const nextActive =
          useWorkspaceStore.getState().activeThreadId ?? active;
        if (nextActive) {
          void useChatStore.getState().reloadSilently(nextActive);
        }
      });
    };
    const onFocus = () => {
      const { activeThreadId: active, selectThread } =
        useWorkspaceStore.getState();
      if (active) selectThread(active);
      silentSync();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") silentSync();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") silentSync();
    }, 15_000);
    const off = onFocusThread(({ threadId }) => {
      void useWorkspaceStore.getState().openThread(threadId);
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(interval);
      off();
    };
  }, []);

  useEffect(() => {
    return onSyncStatus(({ state, message }) => {
      useUiStore.getState().setSyncState(state, message);
    });
  }, []);

  useEffect(() => {
    const offStatus = onAccountStatus((status) => {
      useUiStore.getState().setAccount(status);
    });
    const offSynced = onConfigSynced(() => {
      const ui = useUiStore.getState();
      void Promise.all([ui.refresh(), ui.refreshProviders()]);
    });
    const offOpenSettings = onOpenSettings(({ tab }) => {
      useUiStore.getState().openSettings(tab);
      void request("takePendingNavigation", undefined).catch(() => undefined);
    });
    return () => {
      offStatus();
      offSynced();
      offOpenSettings();
    };
  }, []);

  useEffect(() => {
    return initAutoUpdateListeners();
  }, []);

  useEffect(() => {
    return onWindowState(({ maximized }) => {
      useUiStore.getState().setWindowMaximized(maximized);
    });
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      const ui = useUiStore.getState();
      const workspace = useWorkspaceStore.getState();
      if (event.key === "Escape") {
        if (ui.commandOpen) {
          ui.setCommandOpen(false);
          return;
        }
        if (ui.settingsOpen) {
          ui.closeSettings();
          return;
        }
        const threadId = workspace.activeThreadId;
        const view = threadId
          ? useChatStore.getState().threads[threadId]
          : undefined;
        if (threadId && view?.running) {
          void stopThread(threadId);
        }
        return;
      }
      if (!meta) return;
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        ui.setCommandOpen(!ui.commandOpen);
      } else if (event.key.toLowerCase() === "n") {
        event.preventDefault();
        void workspace.newThread();
      } else if (event.key.toLowerCase() === "b") {
        event.preventDefault();
        void ui.toggleSidebar();
      } else if (event.key === ",") {
        event.preventDefault();
        ui.openSettings();
      } else if (event.key === "Enter") {
        const threadId = workspace.activeThreadId;
        if (!threadId) return;
        // Typing fields own ⌘↵; high-risk calls need an explicit click.
        const target = event.target as HTMLElement | null;
        if (target?.closest("input, textarea, [contenteditable='true']"))
          return;
        const view = useChatStore.getState().threads[threadId];
        const pending = view?.approvals[0];
        if (!pending || pending.risk === "high-risk") return;
        event.preventDefault();
        void useChatStore
          .getState()
          .resolveApproval(threadId, pending.toolCallId, true, false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  if (!booted) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-[var(--bg-canvas)]">
        <div className="pulse-dot">
          <Logo size={44} />
        </div>
        <p className="text-meta text-[var(--text-muted)]">KIP</p>
      </div>
    );
  }

  return (
    <>
      <AppShell scrolled={scrolled} onScrolled={setScrolled} />
      <SettingsModal />
      <CommandPalette />
    </>
  );
}
