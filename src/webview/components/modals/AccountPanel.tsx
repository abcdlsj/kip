import { useEffect, useState, type FormEvent } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  LogOut,
  RefreshCw,
  Server,
} from "lucide-react";
import type { AccountStatus } from "../../../shared/types";
import { request } from "../../rpc-client";
import { useUiStore } from "../../stores/ui-store";

type AuthMode = "login" | "register";

interface Notice {
  tone: "ok" | "error" | "info";
  text: string;
}

function formatRelativeTime(timestamp: number | null): string {
  if (!timestamp) return "Never";
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 15) return "Just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function AccountPanel() {
  const account = useUiStore((state) => state.account);
  const setAccount = useUiStore((state) => state.setAccount);
  const refreshSettings = useUiStore((state) => state.refresh);
  const refreshProviders = useUiStore((state) => state.refreshProviders);

  const [mode, setMode] = useState<AuthMode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [serverUrl, setServerUrl] = useState(
    account?.serverUrl ?? "https://kip-sync.songjian.li",
  );
  const [deviceName, setDeviceName] = useState(account?.deviceName ?? "");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showSecurity, setShowSecurity] = useState(false);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");

  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let active = true;
    void request("getAccountStatus", { refreshRemote: true })
      .then((status) => {
        if (!active) return;
        setAccount(status);
        setServerUrl(status.serverUrl);
        setDeviceName(status.deviceName);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [setAccount]);

  useEffect(() => {
    if (!account) return;
    setServerUrl(account.serverUrl);
    setDeviceName(account.deviceName);
  }, [account?.serverUrl, account?.deviceName]);

  const applySyncedUi = async (status: AccountStatus) => {
    setAccount(status);
    await Promise.all([refreshSettings(), refreshProviders()]);
  };

  const handleAuthSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);

    if (mode === "register" && password !== confirmPassword) {
      setNotice({ tone: "error", text: "Passwords do not match." });
      return;
    }

    setBusy("auth");
    try {
      const next =
        mode === "register"
          ? await request("registerAccount", {
              email: email.trim(),
              password,
              serverUrl: serverUrl.trim() || undefined,
              deviceName: deviceName.trim() || undefined,
            })
          : await request("loginAccount", {
              email: email.trim(),
              password,
              serverUrl: serverUrl.trim() || undefined,
              deviceName: deviceName.trim() || undefined,
            });
      await applySyncedUi(next);
      setPassword("");
      setConfirmPassword("");
      setNotice({
        tone: "ok",
        text:
          mode === "register"
            ? "Account created and configuration synced."
            : "Signed in and configuration synced.",
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Authentication failed. Please try again.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleSyncNow = async () => {
    setBusy("sync");
    setNotice(null);
    try {
      const { status, result } = await request("syncAccountNow", undefined);
      await applySyncedUi(status);
      const action =
        result.pulled && result.pushed
          ? "Merged and synced"
          : result.pulled
            ? "Pulled latest config"
            : result.pushed
              ? "Pushed local changes"
              : "Already up to date";
      setNotice({
        tone: "ok",
        text: `${action} · Rev #${result.revision}.`,
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error ? error.message : "Configuration sync failed.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleLogout = async () => {
    setBusy("logout");
    setNotice(null);
    try {
      const next = await request("logoutAccount", undefined);
      setAccount(next);
      setNotice({ tone: "info", text: "Signed out on this device." });
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof Error ? error.message : "Sign out failed.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleOptionChange = async (patch: {
    autoSync?: boolean;
    includeSecrets?: boolean;
    deviceName?: string;
  }) => {
    setBusy("options");
    setNotice(null);
    try {
      const next = await request("updateAccountOptions", patch);
      setAccount(next);
      if (patch.deviceName !== undefined) {
        setNotice({ tone: "ok", text: "Device name updated." });
      }
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error ? error.message : "Failed to update option.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setBusy(`revoke:${sessionId}`);
    setNotice(null);
    try {
      const next = await request("revokeAccountSession", { sessionId });
      setAccount(next);
      setNotice({ tone: "info", text: "Device session revoked." });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error ? error.message : "Failed to revoke session.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleChangePassword = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    if (newPassword !== confirmNewPassword) {
      setNotice({ tone: "error", text: "New passwords do not match." });
      return;
    }
    setBusy("password");
    try {
      const next = await request("changeAccountPassword", {
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      });
      setAccount(next);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setNotice({
        tone: "ok",
        text: "Password updated. Other devices will need to sign in again.",
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Failed to change password.",
      });
    } finally {
      setBusy(null);
    }
  };

  const signedIn = Boolean(account?.signedIn && account.email);
  const avatarLetter = (account?.email?.[0] ?? "K").toUpperCase();
  const summary = account?.summary ?? {
    preferences: 0,
    providers: 0,
    mcpServers: 0,
    plugins: 0,
    skills: 0,
  };

  return (
    <div>
      <h2 className="text-[15px] font-semibold">Account</h2>
      <p className="mt-1 max-w-[460px] text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
        Sync providers, MCP servers, plugins, skills, and preferences across
        devices with end-to-end encryption.
      </p>

      {!signedIn ? (
        <form onSubmit={(event) => void handleAuthSubmit(event)} className="mt-4">
          <div className="inline-flex rounded-[9px] border hairline bg-[var(--bg-sidebar)] p-0.5">
            {(
              [
                { id: "login", label: "Sign in" },
                { id: "register", label: "Create account" },
              ] as Array<{ id: AuthMode; label: string }>
            ).map((item) => (
              <button
                type="button"
                key={item.id}
                onClick={() => {
                  setMode(item.id);
                  setNotice(null);
                }}
                className={`h-7 rounded-[7px] px-3 text-[12px] transition-colors ${
                  mode === item.id
                    ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="mt-3.5 space-y-2.5 rounded-[11px] border hairline bg-[var(--bg-subtle)] p-4">
            <label className="block">
              <span className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                Email
              </span>
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@example.com"
                className="settings-input"
              />
            </label>

            <label className="block">
              <span className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                Password
              </span>
              <input
                type="password"
                required
                minLength={8}
                autoComplete={
                  mode === "register" ? "new-password" : "current-password"
                }
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={
                  mode === "register" ? "At least 8 characters" : "••••••••"
                }
                className="settings-input"
              />
            </label>

            {mode === "register" && (
              <label className="block">
                <span className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                  Confirm password
                </span>
                <input
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                  placeholder="Repeat password"
                  className="settings-input"
                />
              </label>
            )}

            <div className="flex items-center justify-between gap-3 pt-1">
              <span className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                <Lock size={11} strokeWidth={1.6} className="shrink-0" />
                Encrypted locally with AES-256-GCM before upload.
              </span>
              <button
                type="submit"
                disabled={busy !== null}
                className="btn-primary h-8 shrink-0 rounded-[8px] px-3.5 text-[12.5px]"
              >
                {busy === "auth" && (
                  <Loader2 size={12} className="animate-spin" />
                )}
                {mode === "register" ? "Create account" : "Sign in"}
              </button>
            </div>
          </div>

          {notice && <NoticeBanner notice={notice} />}

          <div className="mt-3">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="btn-ghost h-7 rounded-[7px] px-1.5 text-[11.5px]"
            >
              {showAdvanced ? (
                <ChevronDown size={12} strokeWidth={1.6} />
              ) : (
                <ChevronRight size={12} strokeWidth={1.6} />
              )}
              <Server size={11} strokeWidth={1.5} />
              <span>Sync server &amp; device</span>
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                ({hostFromUrl(serverUrl)})
              </span>
            </button>

            {showAdvanced && (
              <div className="mt-2 grid grid-cols-2 gap-2.5 rounded-[10px] border hairline bg-[var(--bg-sidebar)] p-3">
                <label className="block">
                  <span className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    Sync server
                  </span>
                  <input
                    type="url"
                    value={serverUrl}
                    onChange={(event) => setServerUrl(event.target.value)}
                    placeholder="https://kip-sync.songjian.li"
                    className="settings-input font-mono text-[11.5px]"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    Device name
                  </span>
                  <input
                    type="text"
                    value={deviceName}
                    onChange={(event) => setDeviceName(event.target.value)}
                    placeholder="MacBook Pro"
                    className="settings-input text-[12px]"
                  />
                </label>
              </div>
            )}
          </div>
        </form>
      ) : (
        <div className="mt-4 space-y-3.5">
          {/* Identity & primary sync actions */}
          <div className="flex items-center gap-3 rounded-[11px] border hairline bg-[var(--bg-subtle)] px-3.5 py-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border hairline bg-[var(--bg-elevated)] text-[13px] font-semibold text-[var(--text-primary)]">
              {avatarLetter}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                {account?.email}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                  <CheckCircle2
                    size={11}
                    strokeWidth={1.6}
                    className="text-[var(--status-ok)]"
                  />
                  {account?.syncing
                    ? "Syncing…"
                    : account?.lastSyncedAt
                      ? `Synced ${formatRelativeTime(account.lastSyncedAt)}`
                      : "Ready to sync"}
                </span>
                {account && account.revision > 0 && (
                  <span className="font-mono text-[11px]">
                    Rev #{account.revision}
                  </span>
                )}
                <span className="truncate font-mono text-[11px]">
                  {hostFromUrl(account?.serverUrl ?? "")}
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={busy !== null || account?.syncing}
                onClick={() => void handleSyncNow()}
                className="btn-primary h-7.5 rounded-[7px] px-2.5 text-[12px]"
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.6}
                  className={
                    busy === "sync" || account?.syncing ? "animate-spin" : ""
                  }
                />
                Sync now
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleLogout()}
                title="Sign out"
                className="btn-secondary h-7.5 rounded-[7px] px-2.5 text-[12px]"
              >
                <LogOut size={12} strokeWidth={1.6} />
                Sign out
              </button>
            </div>
          </div>

          {notice ? (
            <NoticeBanner notice={notice} />
          ) : account?.lastError ? (
            <NoticeBanner notice={{ tone: "error", text: account.lastError }} />
          ) : null}

          {/* Synced items summary */}
          <div className="grid grid-cols-5 gap-1.5 rounded-[10px] border hairline bg-[var(--bg-sidebar)] p-2.5">
            {(
              [
                { label: "Prefs", count: summary.preferences },
                { label: "Providers", count: summary.providers },
                { label: "MCP", count: summary.mcpServers },
                { label: "Plugins", count: summary.plugins },
                { label: "Skills", count: summary.skills },
              ] as const
            ).map((item) => (
              <div
                key={item.label}
                className="rounded-[7px] bg-[var(--bg-elevated)] px-2 py-1.5 text-center"
              >
                <div className="font-mono text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {item.count}
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  {item.label}
                </div>
              </div>
            ))}
          </div>

          {/* Sync preferences */}
          <div className="space-y-2 rounded-[10px] border hairline px-3.5 py-3">
            <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={account?.autoSync ?? true}
                disabled={busy !== null}
                onChange={(event) =>
                  void handleOptionChange({ autoSync: event.target.checked })
                }
                className="h-3.5 w-3.5 accent-[var(--accent-ink)]"
              />
              <span>Automatically sync configuration changes</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={account?.includeSecrets ?? true}
                disabled={busy !== null}
                onChange={(event) =>
                  void handleOptionChange({
                    includeSecrets: event.target.checked,
                  })
                }
                className="h-3.5 w-3.5 accent-[var(--accent-ink)]"
              />
              <span>
                Include provider API keys &amp; MCP secrets{" "}
                <span className="text-[11.5px] text-[var(--text-muted)]">
                  (end-to-end encrypted)
                </span>
              </span>
            </label>
          </div>

          {/* Active devices */}
          {account && account.sessions.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <h3 className="text-[12px] font-medium text-[var(--text-secondary)]">
                  Signed-in devices ({account.sessions.length})
                </h3>
              </div>
              <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-[10px] border hairline">
                {account.sessions.map((session) => (
                  <div
                    key={session.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-[12px]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Laptop
                        size={13}
                        strokeWidth={1.5}
                        className="shrink-0 text-[var(--text-muted)]"
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {session.deviceName}
                      </span>
                      {session.current && (
                        <span className="rounded-full bg-[var(--bg-active)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                          This device
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {formatRelativeTime(session.lastSeenAt)}
                      </span>
                      {!session.current && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handleRevokeSession(session.id)}
                          className="btn-ghost h-6 rounded-[6px] px-1.5 text-[11px] hover:text-[var(--status-err)]"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Collapsible Security & device settings */}
          <div className="border-t hairline pt-2.5">
            <button
              type="button"
              onClick={() => setShowSecurity((v) => !v)}
              className="btn-ghost h-7 rounded-[7px] px-1.5 text-[11.5px]"
            >
              {showSecurity ? (
                <ChevronDown size={12} strokeWidth={1.6} />
              ) : (
                <ChevronRight size={12} strokeWidth={1.6} />
              )}
              <KeyRound size={11} strokeWidth={1.5} />
              <span>Device name &amp; password</span>
            </button>

            {showSecurity && (
              <div className="mt-2.5 space-y-3 rounded-[10px] border hairline bg-[var(--bg-sidebar)] p-3.5">
                <div className="flex items-end gap-2">
                  <label className="min-w-0 flex-1">
                    <span className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                      This device name
                    </span>
                    <input
                      type="text"
                      value={deviceName}
                      onChange={(event) => setDeviceName(event.target.value)}
                      className="settings-input text-[12px]"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={busy !== null || !deviceName.trim()}
                    onClick={() =>
                      void handleOptionChange({ deviceName: deviceName.trim() })
                    }
                    className="btn-secondary h-8 shrink-0 rounded-[8px] px-3 text-[12px]"
                  >
                    Save
                  </button>
                </div>

                <form
                  onSubmit={(event) => void handleChangePassword(event)}
                  className="space-y-2 border-t hairline pt-3"
                >
                  <p className="text-[11.5px] font-medium text-[var(--text-primary)]">
                    Change password
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      type="password"
                      required
                      value={currentPassword}
                      onChange={(event) =>
                        setCurrentPassword(event.target.value)
                      }
                      placeholder="Current password"
                      className="settings-input text-[12px]"
                    />
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={newPassword}
                      onChange={(event) => setNewPassword(event.target.value)}
                      placeholder="New (8+ chars)"
                      className="settings-input text-[12px]"
                    />
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={confirmNewPassword}
                      onChange={(event) =>
                        setConfirmNewPassword(event.target.value)
                      }
                      placeholder="Confirm new"
                      className="settings-input text-[12px]"
                    />
                  </div>
                  <div className="flex items-center justify-between pt-0.5">
                    <span className="text-[11px] text-[var(--text-muted)]">
                      Re-wraps your vault key without losing synced config.
                    </span>
                    <button
                      type="submit"
                      disabled={busy !== null}
                      className="btn-secondary h-7.5 rounded-[7px] px-3 text-[12px]"
                    >
                      {busy === "password" && (
                        <Loader2 size={11} className="animate-spin" />
                      )}
                      Update password
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function NoticeBanner({ notice }: { notice: Notice }) {
  const toneClass =
    notice.tone === "error"
      ? "border-[color-mix(in_srgb,var(--status-err)_28%,transparent)] bg-[color-mix(in_srgb,var(--status-err)_8%,transparent)] text-[var(--status-err)]"
      : notice.tone === "ok"
        ? "border-[color-mix(in_srgb,var(--status-ok)_28%,transparent)] bg-[color-mix(in_srgb,var(--status-ok)_8%,transparent)] text-[var(--text-primary)]"
        : "hairline bg-[var(--bg-subtle)] text-[var(--text-secondary)]";
  return (
    <div
      className={`mt-2.5 rounded-[9px] border px-3 py-2 text-[12px] ${toneClass}`}
    >
      {notice.text}
    </div>
  );
}
