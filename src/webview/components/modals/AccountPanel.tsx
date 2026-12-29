import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Fingerprint,
  KeyRound,
  Laptop,
  Link2,
  Loader2,
  Lock,
  LogOut,
  QrCode,
  RefreshCw,
  Server,
  ShieldAlert,
  Unlink,
} from "lucide-react";
import type {
  AccountStatus,
  DeviceSignInChallenge,
} from "../../../shared/types";
import {
  ACCOUNT_FEATURE_ENABLED,
  DEFAULT_ACCOUNT_SERVER_URL,
} from "../../../shared/build-config";
import { request } from "../../rpc-client";
import { useUiStore } from "../../stores/ui-store";

type SignInMode = "passkey" | "device";

interface Notice {
  tone: "ok" | "error" | "info";
  text: string;
}

const DEFAULT_SERVER_URL = DEFAULT_ACCOUNT_SERVER_URL;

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

function formatCountdown(expiresAt: number, now: number): string {
  const remainSec = Math.max(0, Math.floor((expiresAt - now) / 1000));
  const min = Math.floor(remainSec / 60);
  const sec = remainSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function appLabel(appId?: string): string | null {
  if (!appId) return null;
  if (appId === "web") return "Console";
  return appId.charAt(0).toUpperCase() + appId.slice(1);
}

export function AccountPanel() {
  const account = useUiStore((state) => state.account);
  const setAccount = useUiStore((state) => state.setAccount);
  const refreshSettings = useUiStore((state) => state.refresh);
  const refreshProviders = useUiStore((state) => state.refreshProviders);

  const [mode, setMode] = useState<SignInMode>("passkey");
  const [serverUrl, setServerUrl] = useState(
    account?.serverUrl ?? DEFAULT_SERVER_URL,
  );
  const [connectUrlInput, setConnectUrlInput] = useState(
    account?.serverUrl ?? DEFAULT_SERVER_URL,
  );
  const [deviceName, setDeviceName] = useState(account?.deviceName ?? "");
  const [showRecovery, setShowRecovery] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showDeviceSettings, setShowDeviceSettings] = useState(false);

  const [recoveryEmail, setRecoveryEmail] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [unlockKey, setUnlockKey] = useState("");

  const [deviceChallenge, setDeviceChallenge] =
    useState<DeviceSignInChallenge | null>(null);
  const [deviceNow, setDeviceNow] = useState(() => Date.now());
  const [copiedCode, setCopiedCode] = useState(false);

  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const pollActiveRef = useRef(false);

  useEffect(() => {
    let active = true;
    const shouldRefreshRemote = Boolean(
      useUiStore.getState().account?.signedIn,
    );
    void request("getAccountStatus", { refreshRemote: shouldRefreshRemote })
      .then((status) => {
        if (!active) return;
        setAccount(status);
        setServerUrl(status.serverUrl);
        if (status.serverUrl) {
          setConnectUrlInput(status.serverUrl);
        }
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
    if (account.serverUrl) {
      setConnectUrlInput(account.serverUrl);
    }
    setDeviceName(account.deviceName);
  }, [account?.serverUrl, account?.deviceName]);

  const applySyncedUi = async (status: AccountStatus) => {
    setAccount(status);
    await Promise.all([refreshSettings(), refreshProviders()]);
  };

  // Device Code Flow polling + countdown
  useEffect(() => {
    if (!deviceChallenge || mode !== "device" || account?.signedIn) {
      pollActiveRef.current = false;
      return;
    }

    pollActiveRef.current = true;
    const intervalMs = Math.max(1500, (deviceChallenge.interval || 2) * 1000);
    let stopped = false;

    const tick = setInterval(() => {
      setDeviceNow(Date.now());
    }, 1000);

    const pollLoop = async () => {
      while (!stopped && pollActiveRef.current) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        if (stopped || !pollActiveRef.current) break;
        try {
          const res = await request("pollDeviceSignIn", {
            deviceCode: deviceChallenge.deviceCode,
          });
          if (stopped) break;
          if (res.status === "approved" && res.account) {
            stopped = true;
            setDeviceChallenge(null);
            await applySyncedUi(res.account);
            setNotice({
              tone: "ok",
              text: res.account.vaultUnlocked
                ? "Signed in and synced configuration."
                : "Signed in. Enter your recovery key to unlock encrypted sync.",
            });
            break;
          }
          if (res.status === "denied") {
            stopped = true;
            setDeviceChallenge(null);
            setNotice({
              tone: "error",
              text: "Sign-in request was declined on the approving device.",
            });
            break;
          }
          if (res.status === "expired") {
            stopped = true;
            setDeviceChallenge(null);
            setNotice({
              tone: "info",
              text: "Device code expired. Generate a new code to try again.",
            });
            break;
          }
        } catch (error) {
          if (stopped) break;
          stopped = true;
          setNotice({
            tone: "error",
            text:
              error instanceof Error
                ? error.message
                : "Device sign-in polling failed.",
          });
          break;
        }
      }
    };

    void pollLoop();

    return () => {
      stopped = true;
      pollActiveRef.current = false;
      clearInterval(tick);
    };
  }, [deviceChallenge, mode, account?.signedIn]);

  const handleBrowserSignIn = async () => {
    setBusy("browser");
    setNotice(null);
    try {
      const next = await request("startBrowserSignIn", {
        serverUrl: serverUrl.trim() || undefined,
        deviceName: deviceName.trim() || undefined,
      });
      await applySyncedUi(next);
      setNotice({
        tone: "ok",
        text: next.vaultUnlocked
          ? "Signed in and configuration synced."
          : "Signed in. Enter your recovery key to unlock encrypted sync.",
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Browser sign-in did not complete.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleCancelBrowserSignIn = async () => {
    try {
      await request("cancelAccountSignIn", undefined);
    } catch {
      // ignore
    }
  };

  const handleStartDeviceSignIn = async () => {
    setBusy("device");
    setNotice(null);
    try {
      const challenge = await request("startDeviceSignIn", {
        serverUrl: serverUrl.trim() || undefined,
        deviceName: deviceName.trim() || undefined,
      });
      setDeviceChallenge(challenge);
      setDeviceNow(Date.now());
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Failed to start QR / device sign-in.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleSelectMode = (nextMode: SignInMode) => {
    setMode(nextMode);
    setNotice(null);
    if (nextMode === "device" && !deviceChallenge && busy === null) {
      void handleStartDeviceSignIn();
    }
  };

  const handleCopyUserCode = async () => {
    if (!deviceChallenge) return;
    try {
      await navigator.clipboard.writeText(deviceChallenge.userCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleRecoveryLogin = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    setBusy("recovery");
    try {
      const next = await request("loginWithRecoveryKey", {
        email: recoveryEmail.trim(),
        recoveryKey: recoveryKey.trim(),
        serverUrl: serverUrl.trim() || undefined,
        deviceName: deviceName.trim() || undefined,
      });
      await applySyncedUi(next);
      setRecoveryKey("");
      setNotice({
        tone: "ok",
        text: "Signed in with recovery key and configuration synced.",
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Recovery key sign-in failed.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleUnlockVault = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    setBusy("unlock");
    try {
      const next = await request("unlockAccountVault", {
        recoveryKey: unlockKey.trim(),
      });
      await applySyncedUi(next);
      setUnlockKey("");
      setNotice({
        tone: "ok",
        text: "Encrypted vault unlocked and configuration synced.",
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Failed to unlock vault. Check your recovery key.",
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
      setDeviceChallenge(null);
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

  const handleConnectServer = async (event: FormEvent) => {
    event.preventDefault();
    const target = connectUrlInput.trim();
    if (!target) return;
    setBusy("connect");
    setNotice(null);
    try {
      const next = await request("connectAccountServer", { serverUrl: target });
      setAccount(next);
      setServerUrl(next.serverUrl);
      setConnectUrlInput(next.serverUrl);
      setNotice({
        tone: "ok",
        text: `Connected to ${hostFromUrl(next.serverUrl)}. Sign in below to sync.`,
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Enter a valid https:// account server URL.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnectServer = async () => {
    setBusy("disconnect");
    setNotice(null);
    try {
      const next = await request("disconnectAccountServer", undefined);
      setAccount(next);
      setServerUrl(next.serverUrl);
      setConnectUrlInput(next.serverUrl);
      setDeviceChallenge(null);
      setShowAdvanced(false);
      setNotice({
        tone: "info",
        text: "Account server disconnected. Kip is back in pure-local mode.",
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Failed to disconnect server.",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleOpenConsole = async () => {
    try {
      await request("openAccountConsole", {
        serverUrl: serverUrl.trim() || undefined,
      });
    } catch {
      // ignore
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

  const signedIn = Boolean(account?.signedIn && account.email);
  const effectiveServerUrl = (
    serverUrl ||
    account?.serverUrl ||
    DEFAULT_SERVER_URL
  ).trim();
  const hasConfiguredServer = Boolean(effectiveServerUrl);
  const canDisconnectServer = !ACCOUNT_FEATURE_ENABLED && !signedIn;
  const avatarLetter = (
    account?.displayName?.[0] ??
    account?.email?.[0] ??
    "A"
  ).toUpperCase();
  const summary = account?.summary ?? {
    preferences: 0,
    providers: 0,
    mcpServers: 0,
    plugins: 0,
    skills: 0,
  };

  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-semibold">Account</h2>
          <p className="mt-1 max-w-[440px] text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            Optional self-hosted account for syncing providers, MCP servers,
            plugins, skills, and preferences with end-to-end encryption.
          </p>
        </div>
        {hasConfiguredServer && (
          <button
            type="button"
            onClick={() => void handleOpenConsole()}
            className="btn-ghost h-7 shrink-0 rounded-[7px] px-2 text-[11.5px]"
            title="Open account web console"
          >
            <span>{hostFromUrl(effectiveServerUrl)}</span>
            <ExternalLink size={11} strokeWidth={1.6} />
          </button>
        )}
      </div>

      {!signedIn && !hasConfiguredServer ? (
        <div className="mt-4">
          <form
            onSubmit={(event) => void handleConnectServer(event)}
            className="rounded-[11px] border hairline bg-[var(--bg-subtle)] p-4"
          >
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              Connect a self-hosted account server
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
              Enter your identity server URL, or click{" "}
              <span className="font-medium text-[var(--text-primary)]">
                Connect Kip
              </span>{" "}
              in your server’s web console to configure automatically.
            </p>
            <div className="mt-3 flex items-center gap-2">
              <input
                type="url"
                required
                autoFocus
                value={connectUrlInput}
                onChange={(event) => setConnectUrlInput(event.target.value)}
                placeholder="https://id.example.com"
                className="settings-input flex-1 font-mono text-[12px]"
              />
              <button
                type="submit"
                disabled={busy !== null || !connectUrlInput.trim()}
                className="btn-primary h-8.5 shrink-0 rounded-[8px] px-3.5 text-[12.5px]"
              >
                {busy === "connect" ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Link2 size={13} strokeWidth={1.7} />
                )}
                Connect
              </button>
            </div>
            <div className="mt-3 flex items-center gap-1.5 border-t hairline pt-2.5 text-[11.5px] text-[var(--text-muted)]">
              <Lock size={11} strokeWidth={1.6} className="shrink-0" />
              <span>
                Pure-local by default. Kip makes zero account requests until you
                connect a server.
              </span>
            </div>
          </form>

          {notice && <NoticeBanner notice={notice} />}
        </div>
      ) : !signedIn ? (
        <div className="mt-4">
          <div className="inline-flex rounded-[9px] border hairline bg-[var(--bg-sidebar)] p-0.5">
            {(
              [
                { id: "passkey", label: "Passkey (Browser)", Icon: Fingerprint },
                { id: "device", label: "QR / Code", Icon: QrCode },
              ] as Array<{
                id: SignInMode;
                label: string;
                Icon: typeof Fingerprint;
              }>
            ).map(({ id, label, Icon }) => (
              <button
                type="button"
                key={id}
                onClick={() => handleSelectMode(id)}
                className={`inline-flex h-7 items-center gap-1.5 rounded-[7px] px-3 text-[12px] transition-colors ${
                  mode === id
                    ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon size={12} strokeWidth={1.6} />
                {label}
              </button>
            ))}
          </div>

          {mode === "passkey" ? (
            <div className="mt-3.5 rounded-[11px] border hairline bg-[var(--bg-subtle)] p-4">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    Sign in with Passkey
                  </div>
                  <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                    Opens your browser on{" "}
                    <span className="font-mono text-[11.5px]">
                      {hostFromUrl(serverUrl)}
                    </span>{" "}
                    for Touch ID or Bitwarden Passkey, then returns to Kip
                    automatically.
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {busy === "browser" ? (
                    <>
                      <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                        <Loader2 size={12} className="animate-spin" />
                        Waiting…
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCancelBrowserSignIn()}
                        className="btn-secondary h-8 rounded-[8px] px-3 text-[12px]"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void handleBrowserSignIn()}
                      className="btn-primary h-8.5 rounded-[8px] px-3.5 text-[12.5px]"
                    >
                      <Fingerprint size={13} strokeWidth={1.7} />
                      Sign in with Browser
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-3 flex items-center gap-1.5 border-t hairline pt-2.5 text-[11.5px] text-[var(--text-muted)]">
                <Lock size={11} strokeWidth={1.6} className="shrink-0" />
                <span>
                  Vault key is sealed end-to-end (ECDH + AES-256-GCM); server
                  never sees plaintext.
                </span>
              </div>
            </div>
          ) : (
            <div className="mt-3.5 rounded-[11px] border hairline bg-[var(--bg-subtle)] p-4">
              {busy === "device" && !deviceChallenge ? (
                <div className="flex h-36 items-center justify-center gap-2 text-[12.5px] text-[var(--text-secondary)]">
                  <Loader2 size={14} className="animate-spin" />
                  Generating pairing code…
                </div>
              ) : deviceChallenge ? (
                <div className="flex items-center gap-4">
                  <div
                    className="h-[124px] w-[124px] shrink-0 overflow-hidden rounded-[9px] border hairline bg-white p-1.5"
                    dangerouslySetInnerHTML={{
                      __html: deviceChallenge.qrSvg,
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                      Scan with your phone or open{" "}
                      <span className="font-mono text-[11.5px]">
                        {hostFromUrl(serverUrl)}/device
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                      Ideal for Windows or devices without Passkey. Approve on
                      an already signed-in device.
                    </p>
                    <div className="mt-2.5 flex items-center gap-2">
                      <span className="rounded-[7px] border hairline bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-[16px] font-semibold tracking-[0.14em] text-[var(--text-primary)]">
                        {deviceChallenge.userCode}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyUserCode()}
                        className="btn-secondary h-7.5 rounded-[7px] px-2 text-[11.5px]"
                      >
                        {copiedCode ? (
                          <Check size={12} strokeWidth={1.8} />
                        ) : (
                          <Copy size={12} strokeWidth={1.6} />
                        )}
                        {copiedCode ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleStartDeviceSignIn()}
                        className="btn-ghost h-7.5 rounded-[7px] px-2 text-[11.5px]"
                        title="Generate a new code"
                      >
                        <RefreshCw size={11} strokeWidth={1.6} />
                      </button>
                    </div>
                    <div className="mt-2 flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                      <Loader2 size={10} className="animate-spin" />
                      <span>
                        Waiting for approval · expires in{" "}
                        {formatCountdown(deviceChallenge.expiresAt, deviceNow)}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    Generate a QR code and pairing code to sign in from another
                    device.
                  </span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleStartDeviceSignIn()}
                    className="btn-primary h-8 shrink-0 rounded-[8px] px-3 text-[12px]"
                  >
                    <QrCode size={12} strokeWidth={1.6} />
                    Generate code
                  </button>
                </div>
              )}
            </div>
          )}

          {notice && <NoticeBanner notice={notice} />}

          {/* Collapsible Recovery Key fallback */}
          <div className="mt-3 space-y-1.5">
            <div>
              <button
                type="button"
                onClick={() => setShowRecovery((v) => !v)}
                className="btn-ghost h-7 rounded-[7px] px-1.5 text-[11.5px]"
              >
                {showRecovery ? (
                  <ChevronDown size={12} strokeWidth={1.6} />
                ) : (
                  <ChevronRight size={12} strokeWidth={1.6} />
                )}
                <KeyRound size={11} strokeWidth={1.5} />
                <span>Sign in with recovery key</span>
              </button>

              {showRecovery && (
                <form
                  onSubmit={(event) => void handleRecoveryLogin(event)}
                  className="mt-2 space-y-2.5 rounded-[10px] border hairline bg-[var(--bg-sidebar)] p-3"
                >
                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="block">
                      <span className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                        Email
                      </span>
                      <input
                        type="email"
                        required
                        value={recoveryEmail}
                        onChange={(event) =>
                          setRecoveryEmail(event.target.value)
                        }
                        placeholder="you@example.com"
                        className="settings-input text-[12px]"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                        Recovery key
                      </span>
                      <input
                        type="password"
                        required
                        value={recoveryKey}
                        onChange={(event) => setRecoveryKey(event.target.value)}
                        placeholder="SJ-XXXX-XXXX-..."
                        className="settings-input font-mono text-[11.5px]"
                      />
                    </label>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--text-muted)]">
                      Break-glass sign-in without a browser or Passkey.
                    </span>
                    <button
                      type="submit"
                      disabled={busy !== null}
                      className="btn-secondary h-7.5 shrink-0 rounded-[7px] px-3 text-[12px]"
                    >
                      {busy === "recovery" && (
                        <Loader2 size={11} className="animate-spin" />
                      )}
                      Sign in
                    </button>
                  </div>
                </form>
              )}
            </div>

            <div>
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
                <div className="mt-2 space-y-2.5 rounded-[10px] border hairline bg-[var(--bg-sidebar)] p-3">
                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="block">
                      <span className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                        Identity server
                      </span>
                      <input
                        type="url"
                        value={serverUrl}
                        onChange={(event) => setServerUrl(event.target.value)}
                        placeholder={
                          DEFAULT_SERVER_URL || "https://id.example.com"
                        }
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
                  {canDisconnectServer && (
                    <div className="flex items-center justify-between border-t hairline pt-2">
                      <span className="text-[11px] text-[var(--text-muted)]">
                        Remove server URL and hide Account UI.
                      </span>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleDisconnectServer()}
                        className="btn-ghost h-7 rounded-[7px] px-2 text-[11.5px] hover:text-[var(--status-err)]"
                      >
                        <Unlink size={11} strokeWidth={1.6} />
                        Disconnect server
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="mt-4 space-y-3.5">
          {/* Identity & primary sync actions */}
          <div className="flex items-center gap-3 rounded-[11px] border hairline bg-[var(--bg-subtle)] px-3.5 py-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border hairline bg-[var(--bg-elevated)] text-[13px] font-semibold text-[var(--text-primary)]">
              {avatarLetter}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                  {account?.displayName || account?.email}
                </span>
                {account?.displayName && account.email && (
                  <span className="truncate text-[11.5px] text-[var(--text-muted)]">
                    {account.email}
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[var(--text-muted)]">
                {account?.vaultUnlocked ? (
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
                ) : (
                  <span className="inline-flex items-center gap-1 text-[var(--status-err)]">
                    <ShieldAlert size={11} strokeWidth={1.6} />
                    Vault locked
                  </span>
                )}
                {account && account.revision > 0 && (
                  <span className="font-mono text-[11px]">
                    Rev #{account.revision}
                  </span>
                )}
                <span className="truncate font-mono text-[11px]">
                  {hostFromUrl(account?.serverUrl ?? DEFAULT_SERVER_URL)}
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={
                  busy !== null || account?.syncing || !account?.vaultUnlocked
                }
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

          {/* Vault locked prompt (when Passkey PRF wasn't available during browser sign-in) */}
          {!account?.vaultUnlocked && (
            <form
              onSubmit={(event) => void handleUnlockVault(event)}
              className="space-y-2.5 rounded-[10px] border border-[color-mix(in_srgb,var(--status-err)_28%,transparent)] bg-[color-mix(in_srgb,var(--status-err)_6%,transparent)] p-3.5"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert
                  size={14}
                  strokeWidth={1.6}
                  className="mt-0.5 shrink-0 text-[var(--status-err)]"
                />
                <div className="text-[12px] leading-relaxed text-[var(--text-primary)]">
                  Your account is signed in, but the encryption vault key wasn’t
                  transferred automatically. Enter your recovery key once to
                  unlock encrypted sync on this device.
                </div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  required
                  value={unlockKey}
                  onChange={(event) => setUnlockKey(event.target.value)}
                  placeholder="SJ-XXXX-XXXX-..."
                  className="settings-input flex-1 font-mono text-[11.5px]"
                />
                <button
                  type="submit"
                  disabled={busy !== null || !unlockKey.trim()}
                  className="btn-primary h-8 shrink-0 rounded-[8px] px-3 text-[12px]"
                >
                  {busy === "unlock" && (
                    <Loader2 size={11} className="animate-spin" />
                  )}
                  Unlock vault
                </button>
              </div>
            </form>
          )}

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
                {account.sessions.map((session) => {
                  const badge = appLabel(session.appId);
                  return (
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
                        {badge && (
                          <span className="rounded-full border hairline px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {badge}
                          </span>
                        )}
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
                  );
                })}
              </div>
            </div>
          )}

          {/* Device name & Web Console */}
          <div className="flex items-center justify-between border-t hairline pt-2.5">
            <button
              type="button"
              onClick={() => setShowDeviceSettings((v) => !v)}
              className="btn-ghost h-7 rounded-[7px] px-1.5 text-[11.5px]"
            >
              {showDeviceSettings ? (
                <ChevronDown size={12} strokeWidth={1.6} />
              ) : (
                <ChevronRight size={12} strokeWidth={1.6} />
              )}
              <Laptop size={11} strokeWidth={1.5} />
              <span>Device name</span>
            </button>

            <button
              type="button"
              onClick={() => void handleOpenConsole()}
              className="btn-ghost h-7 rounded-[7px] px-2 text-[11.5px]"
            >
              <span>Manage Passkeys &amp; invites</span>
              <ExternalLink size={11} strokeWidth={1.6} />
            </button>
          </div>

          {showDeviceSettings && (
            <div className="flex items-end gap-2 rounded-[10px] border hairline bg-[var(--bg-sidebar)] p-3">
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
          )}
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
