/**
 * Account authentication and end-to-end encrypted cross-device configuration sync
 * (Account Protocol v1).
 *
 * Syncs Kip configuration per account:
 * - Preferences (`theme`, `approvalPolicy`, default model/thinking, sidebar/TUI)
 * - Custom providers (and optionally their API keys, encrypted client-side)
 * - MCP servers (`~/.kip/mcp.json`)
 * - Plugin settings & enabled/accepted state (excluding machine-local `deviceId`)
 * - User skills (`disabledSkills` + `<dataDir>/skills/<slug>/SKILL.md`)
 *
 * Authentication & E2EE model (Passwordless-first):
 * - Primary: Passkey Browser PKCE SSO (`/authorize` -> loopback callback + ephemeral ECDH MVK handoff).
 * - Cross-device: Device Code Flow (QR + 8-char code `XXXX-XXXX` + ephemeral ECDH MVK handoff).
 * - Break-glass: Recovery Key (`SJ-XXXX-...`) stored in a password manager.
 * - Per-app key isolation: `AppKey("kip") = HKDF-SHA256(MVK, "songjian.id.v1", "songjian.app:kip", 32)`.
 * - Config snapshots encrypted with AES-256-GCM + AAD `config:v1:kip:default:<revision>`.
 * - Local access token, rotating refresh token, and MVK are stored in the OS keychain (`keychain.ts`).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type {
  AccountSessionInfo,
  AccountStatus,
  AccountSyncResult,
  AccountSyncSummary,
  ApprovalPolicy,
  CliTuiLayout,
  DeviceSignInChallenge,
  DeviceSignInPollResult,
  McpServerConfig,
  ProviderModel,
  ProviderProtocol,
  ThemeMode,
  ThinkingLevel,
} from "../../shared/types";
import { loadMcpConfigs, saveMcpConfigs } from "../mcp/config";
import { DEFAULT_ACCOUNT_SERVER_URL } from "../../shared/build-config";
import { DEFAULT_SETTINGS, getDataDir, type KipDatabase } from "../storage/db";
import { deleteApiKey, getApiKey, setApiKey } from "../storage/keychain";

export { DEFAULT_ACCOUNT_SERVER_URL };
const APP_ID = "kip";
const CONFIG_NAMESPACE = "default";

const HKDF_APP_SALT = "songjian.id.v1";
const HKDF_ECDH_SALT = "songjian.id.ecdh.v1";
const HKDF_RECOVERY_SALT = "songjian.id.recovery.v1";

const AUTO_SYNC_DEBOUNCE_MS = 2_500;
const BROWSER_SIGNIN_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_CONFLICT_RETRIES = 3;
const MAX_USER_SKILL_BYTES = 64 * 1024;
const SKILL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const KEYCHAIN_ACCESS_TOKEN = "account.access-token";
const KEYCHAIN_REFRESH_TOKEN = "account.refresh-token";
const KEYCHAIN_VAULT_KEY = "account.vault-key";
const LEGACY_KEYCHAIN_SESSION_TOKEN = "account.session-token";

const SETTING_SERVER_URL = "account.serverUrl";
const SETTING_EMAIL = "account.email";
const SETTING_DISPLAY_NAME = "account.displayName";
const SETTING_USER_ID = "account.userId";
const SETTING_SESSION_ID = "account.sessionId";
const SETTING_DEVICE_ID = "account.deviceId";
const SETTING_DEVICE_NAME = "account.deviceName";
const SETTING_ACCESS_EXPIRES_AT = "account.accessTokenExpiresAt";
const SETTING_AUTO_SYNC = "account.autoSync";
const SETTING_INCLUDE_SECRETS = "account.includeSecrets";
const SETTING_REVISION = "account.revision";
const SETTING_LAST_SYNCED_AT = "account.lastSyncedAt";
const SETTING_LAST_SYNCED_BY = "account.lastSyncedByDevice";
const SETTING_LAST_HASH = "account.lastHash";
const SETTING_SYNC_META = "account.syncMeta";

const SYNCED_PREFERENCE_KEYS = [
  "theme",
  "approvalPolicy",
  "defaultProvider",
  "defaultModelId",
  "defaultThinkingLevel",
  "sidebarCollapsed",
  "cliTuiLayout",
] as const;

export interface SecretStore {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
}

const defaultSecretStore: SecretStore = {
  get: (key) => getApiKey(key),
  set: (key, value) => setApiKey(key, value),
  delete: (key) => deleteApiKey(key),
};

export interface AccountSyncHooks {
  onStatusChange?: (status: AccountStatus) => void;
  onConfigApplied?: (info: { revision: number; syncedAt: number }) => Promise<void> | void;
}

export interface AccountSyncOptions {
  database: KipDatabase;
  dataDir?: string;
  enabled?: boolean;
  defaultServerUrl?: string;
  secretStore?: SecretStore;
  fetchImpl?: typeof fetch;
  openExternal?: (url: string) => boolean | void;
  appVersion?: string;
  now?: () => number;
  debounceMs?: number;
  hooks?: AccountSyncHooks;
}

export interface SyncedPreferences {
  theme?: ThemeMode;
  approvalPolicy?: ApprovalPolicy;
  defaultProvider?: string;
  defaultModelId?: string;
  defaultThinkingLevel?: ThinkingLevel;
  sidebarCollapsed?: boolean;
  cliTuiLayout?: CliTuiLayout;
}

export interface SyncedProviderEntry {
  id: string;
  displayName?: string;
  protocol?: ProviderProtocol;
  baseUrl?: string;
  models?: ProviderModel[];
  apiKey?: string;
  updatedAt: number;
  deletedAt?: number;
}

export interface SyncedMcpEntry {
  id: string;
  config?: McpServerConfig;
  updatedAt: number;
  deletedAt?: number;
}

export interface SyncedPluginEntry {
  values: Record<string, unknown>;
  updatedAt: number;
}

export interface SyncedUserSkillEntry {
  content?: string;
  updatedAt: number;
  deletedAt?: number;
}

export interface SyncedConfigPayload {
  version: 1;
  updatedAt: number;
  deviceName: string;
  preferences: {
    value: SyncedPreferences;
    updatedAt: number;
  };
  providers: Record<string, SyncedProviderEntry>;
  mcpServers: Record<string, SyncedMcpEntry>;
  plugins: Record<string, SyncedPluginEntry>;
  skills: {
    disabledIds: string[];
    disabledUpdatedAt: number;
    userSkills: Record<string, SyncedUserSkillEntry>;
  };
}

interface LocalSyncMeta {
  preferencesUpdatedAt: number;
  disabledSkillsUpdatedAt: number;
  providerUpdatedAt: Record<string, number>;
  providerDeletedAt: Record<string, number>;
  mcpUpdatedAt: Record<string, number>;
  mcpDeletedAt: Record<string, number>;
  pluginUpdatedAt: Record<string, number>;
  skillUpdatedAt: Record<string, number>;
  skillDeletedAt: Record<string, number>;
}

interface RemoteSnapshot {
  appId: string;
  namespace: string;
  revision: number;
  ciphertext: string;
  iv: string;
  contentHash: string;
  summary: Record<string, unknown>;
  sizeBytes: number;
  updatedAt: number;
  updatedByDevice: string;
}

interface SealedVaultKeyEnvelope {
  v: 1;
  epk: string;
  iv: string;
  ct: string;
}

interface VaultWrapDto {
  id: string;
  kind: string;
  refId: string;
  wrappedMvk: string;
  kdfParams: Record<string, unknown>;
  updatedAt: number;
}

interface UserDto {
  id: string;
  email: string;
  displayName: string;
  isOwner: boolean;
  plan: string;
  prfSalt: string;
  createdAt: number;
}

interface SessionDto {
  id: string;
  appId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  appVersion: string;
  createdAt?: number;
  lastSeenAt: number;
  isCurrent?: boolean;
}

interface TokenAuthResponse {
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  user: UserDto;
  session: SessionDto;
  sealedVaultKey?: SealedVaultKeyEnvelope | null;
  vaultWraps?: VaultWrapDto[];
}

interface MeResponse {
  user: UserDto;
  currentSessionId: string;
  currentAppId: string;
  sessions: SessionDto[];
  apps: Array<{
    appId: string;
    namespace: string;
    revision: number;
    sizeBytes: number;
    summary: Record<string, unknown>;
    updatedAt: number;
    updatedByDevice: string;
  }>;
  vaultWraps: VaultWrapDto[];
}

interface GetConfigResponse {
  revision: number;
  unchanged: boolean;
  updatedAt?: number;
  snapshot: RemoteSnapshot | null;
}

interface PutConfigResponse {
  ok: boolean;
  revision: number;
  unchanged: boolean;
  updatedAt: number;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function toBytes(str: string): Uint8Array<ArrayBuffer> {
  const encoded = TEXT_ENCODER.encode(str);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

function copyBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(input.byteLength));
  out.set(input);
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  return copyBytes(new Uint8Array(Buffer.from(input, "base64url")));
}

function normalizeUserCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function generateVaultKey(): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(out);
  return out;
}

export function parseRecoveryKey(input: string): Uint8Array<ArrayBuffer> {
  const cleaned = input
    .trim()
    .toUpperCase()
    .replace(/^SJ-?/, "")
    .replace(/[^A-Z2-7]/g, "");
  if (cleaned.length < 32) {
    throw new Error("Invalid recovery key format (expected SJ-XXXX-...).");
  }
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid character in recovery key.");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (out.length !== 20) {
    throw new Error("Recovery key length is invalid.");
  }
  return copyBytes(new Uint8Array(out));
}

export function formatRecoveryKey(secret: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let b32 = "";
  for (const byte of secret) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      b32 += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    b32 += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  const groups = b32.match(/.{1,4}/g) ?? [];
  return `SJ-${groups.join("-")}`;
}

async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
  lengthBytes = 32,
): Promise<Uint8Array<ArrayBuffer>> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    copyBytes(ikm),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: copyBytes(salt), info: toBytes(info) },
    baseKey,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

export async function deriveAppKey(
  mvk: Uint8Array,
  appId = APP_ID,
): Promise<Uint8Array<ArrayBuffer>> {
  return hkdfSha256(mvk, toBytes(HKDF_APP_SALT), `songjian.app:${appId}`, 32);
}

export async function deriveRecoveryKeys(recoverySecret: Uint8Array): Promise<{
  authVerifier: string;
  wrapKey: Uint8Array<ArrayBuffer>;
}> {
  const authBytes = await hkdfSha256(
    recoverySecret,
    toBytes(HKDF_RECOVERY_SALT),
    "songjian.id.recovery.auth.v1",
    32,
  );
  const wrapKey = await hkdfSha256(
    recoverySecret,
    toBytes(HKDF_RECOVERY_SALT),
    "songjian.id.recovery.wrap.v1",
    32,
  );
  return { authVerifier: bytesToBase64Url(authBytes), wrapKey };
}

export async function unwrapMvkWithRecoveryKey(
  wrappedMvk: string,
  recoverySecret: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const parts = wrappedMvk.split(":");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) {
    throw new Error("Unsupported vault wrap format.");
  }
  const { wrapKey } = await deriveRecoveryKeys(recoverySecret);
  const key = await crypto.subtle.importKey(
    "raw",
    wrapKey,
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  try {
    const raw = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64UrlToBytes(parts[1]),
        additionalData: toBytes("mvk-wrap:v1:recovery"),
      },
      key,
      base64UrlToBytes(parts[2]),
    );
    const bytes = new Uint8Array(raw);
    if (bytes.length !== 32) throw new Error("Invalid MVK length.");
    return bytes;
  } catch {
    throw new Error("Recovery key could not unlock your vault.");
  }
}

export async function unsealMvkFromPeer(
  envelope: SealedVaultKeyEnvelope,
  myPrivateKey: CryptoKey,
  context: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const senderPub = await crypto.subtle.importKey(
    "raw",
    base64UrlToBytes(envelope.epk),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: senderPub },
      myPrivateKey,
      256,
    ),
  );
  const wrapKey = await hkdfSha256(
    shared,
    toBytes(HKDF_ECDH_SALT),
    `songjian.id.handoff.v1:${context}`,
    32,
  );
  const aesKey = await crypto.subtle.importKey(
    "raw",
    wrapKey,
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const raw = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64UrlToBytes(envelope.iv),
      additionalData: toBytes(`handoff:v1:${context}`),
    },
    aesKey,
    base64UrlToBytes(envelope.ct),
  );
  const bytes = new Uint8Array(raw);
  if (bytes.length !== 32) throw new Error("Unsealed MVK has invalid length.");
  return bytes;
}

export async function encryptJsonPayload(
  mvk: Uint8Array,
  payload: unknown,
  revision = 1,
): Promise<{ ciphertext: string; iv: string; contentHash: string }> {
  const appKey = await deriveAppKey(mvk, APP_ID);
  const plaintext = toBytes(JSON.stringify(payload));
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const key = await crypto.subtle.importKey(
    "raw",
    appKey,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const aad = toBytes(`config:v1:${APP_ID}:${CONFIG_NAMESPACE}:${revision}`);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      plaintext,
    ),
  );
  const ciphertext = bytesToBase64Url(encrypted);
  const contentHash = createHash("sha256").update(ciphertext).digest("hex");
  return {
    ciphertext,
    iv: bytesToBase64Url(iv),
    contentHash,
  };
}

export async function decryptJsonPayload<T>(
  mvk: Uint8Array,
  ciphertext: string,
  iv: string,
  revision = 1,
): Promise<T> {
  const appKey = await deriveAppKey(mvk, APP_ID);
  const key = await crypto.subtle.importKey(
    "raw",
    appKey,
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const aad = toBytes(`config:v1:${APP_ID}:${CONFIG_NAMESPACE}:${revision}`);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64UrlToBytes(iv), additionalData: aad },
    key,
    base64UrlToBytes(ciphertext),
  );
  return JSON.parse(TEXT_DECODER.decode(decrypted)) as T;
}

function renderLoopbackHtml(title: string, message: string, ok: boolean): Response {
  const iconSvg = ok
    ? `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><g><g><path d="M3 12A9 9 0 1 1 21 12A9 9 0 1 1 3 12Z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></g><g><path d="M7.652 12.385L10.705 15.438L16.348 9.24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></g></g></svg>`
    : `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><g><g><path d="M3 12A9 9 0 1 1 21 12A9 9 0 1 1 3 12Z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></g><g><path d="M12 6.5L12 12.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></g><g><path d="M10.4 16.75A1.6 1.6 0 1 1 13.6 16.75A1.6 1.6 0 1 1 10.4 16.75Z" fill="currentColor"/></g></g></svg>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Kip</title>
  <link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&display=swap" rel="stylesheet">
  <style>
    :root{color-scheme:light dark;--bg:#fafafa;--surface:#fff;--border:#e4e4e7;--text:#09090b;--muted:#71717a;--tone:${ok ? "#15803d" : "#b91c1c"};--tone-bg:${ok ? "#f0fdf4" : "#fef2f2"};--tone-border:${ok ? "#bbf7d0" : "#fecaca"}}
    @media(prefers-color-scheme:dark){:root{--bg:#09090b;--surface:#111113;--border:#232326;--text:#fafafa;--muted:#a1a1aa;--tone:${ok ? "#4ade80" : "#f87171"};--tone-bg:${ok ? "rgba(74,222,128,.08)" : "rgba(248,113,113,.08)"};--tone-border:${ok ? "rgba(74,222,128,.22)" : "rgba(248,113,113,.22)"}}}
    *{box-sizing:border-box}
    body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;font-family:"Geist",-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:var(--bg);color:var(--text);-webkit-font-smoothing:antialiased;letter-spacing:-0.006em}
    .card{width:100%;max-width:340px;padding:24px;border-radius:12px;background:var(--surface);border:1px solid var(--border);text-align:center}
    .badge{width:38px;height:38px;margin:0 auto 14px;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;color:var(--tone);background:var(--tone-bg);border:1px solid var(--tone-border)}
    h1{margin:0 0 6px;font-size:16px;font-weight:600;letter-spacing:-0.02em}
    p{margin:0;font-size:13px;line-height:1.5;color:var(--muted)}
  </style></head><body><div class="card"><div class="badge">${iconSvg}</div><h1>${title}</h1><p>${message}</p></div></body></html>`;
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/** Deterministic JSON stringification for content-equality checks. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const next = (value as Record<string, unknown>)[key];
      if (next !== undefined) out[key] = canonicalize(next);
    }
    return out;
  }
  return value;
}

/** Computes a stable hash of the synced config contents (ignoring envelope timestamps). */
export function hashSyncedPayload(payload: SyncedConfigPayload): string {
  const normalized = canonicalize({
    version: payload.version,
    preferences: payload.preferences.value,
    providers: payload.providers,
    mcpServers: payload.mcpServers,
    plugins: payload.plugins,
    skills: {
      disabledIds: [...payload.skills.disabledIds].sort(),
      userSkills: payload.skills.userSkills,
    },
  });
  return createHash("sha256")
    .update(JSON.stringify(normalized))
    .digest("hex");
}

function entryTimestamp(entry: { updatedAt: number; deletedAt?: number }): number {
  return Math.max(entry.updatedAt || 0, entry.deletedAt || 0);
}

function isDeleted(entry: { updatedAt: number; deletedAt?: number }): boolean {
  return Boolean(entry.deletedAt && entry.deletedAt >= (entry.updatedAt || 0));
}

export function mergeConfigPayloads(
  local: SyncedConfigPayload,
  remote: SyncedConfigPayload,
  now: number,
  deviceName: string,
): SyncedConfigPayload {
  const preferences =
    remote.preferences.updatedAt > local.preferences.updatedAt
      ? {
          value: { ...local.preferences.value, ...remote.preferences.value },
          updatedAt: remote.preferences.updatedAt,
        }
      : {
          value: { ...remote.preferences.value, ...local.preferences.value },
          updatedAt: local.preferences.updatedAt,
        };

  const providers: Record<string, SyncedProviderEntry> = {};
  const providerIds = new Set([
    ...Object.keys(local.providers),
    ...Object.keys(remote.providers),
  ]);
  for (const id of providerIds) {
    const l = local.providers[id];
    const r = remote.providers[id];
    if (l && !r) {
      providers[id] = l;
    } else if (!l && r) {
      providers[id] = r;
    } else if (l && r) {
      const winner = entryTimestamp(r) > entryTimestamp(l) ? r : l;
      const other = winner === r ? l : r;
      if (isDeleted(winner)) {
        providers[id] = {
          id,
          updatedAt: winner.updatedAt,
          deletedAt: winner.deletedAt,
        };
      } else {
        providers[id] = {
          ...winner,
          // Keep an existing API key when the winning device opted out of syncing secrets.
          apiKey: winner.apiKey ?? other.apiKey,
        };
      }
    }
  }

  const mcpServers: Record<string, SyncedMcpEntry> = {};
  const mcpIds = new Set([
    ...Object.keys(local.mcpServers),
    ...Object.keys(remote.mcpServers),
  ]);
  for (const id of mcpIds) {
    const l = local.mcpServers[id];
    const r = remote.mcpServers[id];
    if (l && !r) mcpServers[id] = l;
    else if (!l && r) mcpServers[id] = r;
    else if (l && r) {
      mcpServers[id] = entryTimestamp(r) > entryTimestamp(l) ? r : l;
    }
  }

  const plugins: Record<string, SyncedPluginEntry> = {};
  const pluginIds = new Set([
    ...Object.keys(local.plugins),
    ...Object.keys(remote.plugins),
  ]);
  for (const id of pluginIds) {
    const l = local.plugins[id];
    const r = remote.plugins[id];
    if (l && !r) plugins[id] = l;
    else if (!l && r) plugins[id] = r;
    else if (l && r) {
      plugins[id] = r.updatedAt > l.updatedAt ? r : l;
    }
  }

  const disabledWinsRemote =
    remote.skills.disabledUpdatedAt > local.skills.disabledUpdatedAt;
  const disabledIds = disabledWinsRemote
    ? [...remote.skills.disabledIds]
    : [...local.skills.disabledIds];
  const disabledUpdatedAt = disabledWinsRemote
    ? remote.skills.disabledUpdatedAt
    : local.skills.disabledUpdatedAt;

  const userSkills: Record<string, SyncedUserSkillEntry> = {};
  const skillSlugs = new Set([
    ...Object.keys(local.skills.userSkills),
    ...Object.keys(remote.skills.userSkills),
  ]);
  for (const slug of skillSlugs) {
    if (!SKILL_SLUG_RE.test(slug)) continue;
    const l = local.skills.userSkills[slug];
    const r = remote.skills.userSkills[slug];
    if (l && !r) userSkills[slug] = l;
    else if (!l && r) userSkills[slug] = r;
    else if (l && r) {
      userSkills[slug] = entryTimestamp(r) > entryTimestamp(l) ? r : l;
    }
  }

  return {
    version: 1,
    updatedAt: now,
    deviceName,
    preferences,
    providers,
    mcpServers,
    plugins,
    skills: {
      disabledIds: [...new Set(disabledIds)].sort(),
      disabledUpdatedAt,
      userSkills,
    },
  };
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

export function normalizeServerUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  const value = trimmed || DEFAULT_ACCOUNT_SERVER_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Please enter a valid sync server URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Sync server URL must not contain credentials.");
  }
  if (parsed.protocol !== "https:") {
    if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) {
      throw new Error("Sync server URL must use https:// (or http:// for localhost).");
    }
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

function defaultDeviceName(): string {
  try {
    return hostname().replace(/\.local$/i, "").trim() || "This device";
  } catch {
    return "This device";
  }
}

interface PendingDeviceFlow {
  deviceCode: string;
  userCode: string;
  ecdhPrivateKey: CryptoKey;
  expiresAt: number;
}

function detectPlatform(): string {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return process.platform || "desktop";
}

function defaultOpenExternal(url: string): boolean {
  try {
    if (process.platform === "darwin") {
      Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
      return true;
    }
    if (process.platform === "win32") {
      Bun.spawn(["cmd", "/c", "start", "", url], {
        stdout: "ignore",
        stderr: "ignore",
      });
      return true;
    }
    Bun.spawn(["xdg-open", url], { stdout: "ignore", stderr: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export class AccountSyncService {
  private readonly database: KipDatabase;
  private readonly dataDir?: string;
  private readonly enabled: boolean;
  private readonly defaultServerUrl: string;
  private readonly secrets: SecretStore;
  private readonly fetchImpl: typeof fetch;
  private readonly openExternal: (url: string) => boolean | void;
  private readonly appVersion: string;
  private readonly nowFn: () => number;
  private readonly debounceMs: number;
  private readonly hooks: AccountSyncHooks;

  private syncing = false;
  private lastError: string | null = null;
  private cachedSessions: AccountSessionInfo[] = [];
  private inFlightSync: Promise<AccountSyncResult> | null = null;
  private inFlightRefresh: Promise<string> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private activeBrowserCancel: (() => void) | null = null;
  private pendingDeviceFlows = new Map<string, PendingDeviceFlow>();
  private disposed = false;

  constructor(options: AccountSyncOptions) {
    this.database = options.database;
    this.dataDir = options.dataDir;
    this.enabled = options.enabled ?? true;
    this.defaultServerUrl =
      options.defaultServerUrl ?? DEFAULT_ACCOUNT_SERVER_URL;
    this.secrets = options.secretStore ?? defaultSecretStore;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.openExternal = options.openExternal ?? defaultOpenExternal;
    this.appVersion = options.appVersion ?? "";
    this.nowFn = options.now ?? (() => Date.now());
    this.debounceMs = options.debounceMs ?? AUTO_SYNC_DEBOUNCE_MS;
    this.hooks = options.hooks ?? {};
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new Error(
        "Account sync is disabled in this build. Rebuild with ACCOUNT_URL set to enable it.",
      );
    }
  }

  private resolvedDataDir(): string {
    return this.dataDir ?? getDataDir();
  }

  private getServerUrl(): string {
    const stored = this.database.getSetting<string>(
      SETTING_SERVER_URL,
      this.defaultServerUrl,
    );
    return stored || this.defaultServerUrl;
  }

  /**
   * True when account sync has been activated either at build time (`ACCOUNT_URL`)
   * or at runtime (server URL saved or active session). When false, Kip performs
   * zero OS keychain reads, background timers, or network calls.
   */
  isActivated(): boolean {
    if (!this.enabled) return false;
    return Boolean(
      this.getServerUrl() ||
        this.database.getSetting<string | null>(SETTING_USER_ID, null),
    );
  }

  private getDeviceId(): string {
    const existing = this.database.getSetting<string>(SETTING_DEVICE_ID, "");
    if (existing) return existing;
    const raw = new Uint8Array(12);
    crypto.getRandomValues(raw);
    const created = `kip_${bytesToBase64Url(raw)}`;
    this.database.setSetting(SETTING_DEVICE_ID, created);
    return created;
  }

  private getDeviceName(): string {
    return (
      this.database.getSetting<string>(SETTING_DEVICE_NAME, "") ||
      defaultDeviceName()
    );
  }

  private getAutoSync(): boolean {
    return this.database.getSetting<boolean>(SETTING_AUTO_SYNC, true);
  }

  private getIncludeSecrets(): boolean {
    return this.database.getSetting<boolean>(SETTING_INCLUDE_SECRETS, true);
  }

  private getRevision(): number {
    return this.database.getSetting<number>(SETTING_REVISION, 0);
  }

  private readMeta(): LocalSyncMeta {
    const raw = this.database.getSetting<Partial<LocalSyncMeta> | null>(
      SETTING_SYNC_META,
      null,
    );
    return {
      preferencesUpdatedAt: raw?.preferencesUpdatedAt ?? 0,
      disabledSkillsUpdatedAt: raw?.disabledSkillsUpdatedAt ?? 0,
      providerUpdatedAt: { ...(raw?.providerUpdatedAt ?? {}) },
      providerDeletedAt: { ...(raw?.providerDeletedAt ?? {}) },
      mcpUpdatedAt: { ...(raw?.mcpUpdatedAt ?? {}) },
      mcpDeletedAt: { ...(raw?.mcpDeletedAt ?? {}) },
      pluginUpdatedAt: { ...(raw?.pluginUpdatedAt ?? {}) },
      skillUpdatedAt: { ...(raw?.skillUpdatedAt ?? {}) },
      skillDeletedAt: { ...(raw?.skillDeletedAt ?? {}) },
    };
  }

  private writeMeta(meta: LocalSyncMeta): void {
    this.database.setSetting(SETTING_SYNC_META, meta);
  }

  private async getSessionTokens(): Promise<{
    accessToken: string;
    refreshToken: string;
    vaultKey: Uint8Array | null;
  } | null> {
    const [accessToken, refreshToken, vaultKeyB64] = await Promise.all([
      this.secrets.get(KEYCHAIN_ACCESS_TOKEN),
      this.secrets.get(KEYCHAIN_REFRESH_TOKEN),
      this.secrets.get(KEYCHAIN_VAULT_KEY),
    ]);
    if (!accessToken || !refreshToken) return null;
    let vaultKey: Uint8Array | null = null;
    if (vaultKeyB64) {
      try {
        const decoded = base64UrlToBytes(vaultKeyB64);
        if (decoded.length === 32) vaultKey = decoded;
      } catch {
        vaultKey = null;
      }
    }
    return { accessToken, refreshToken, vaultKey };
  }

  private async getValidAccessToken(forceRefresh = false): Promise<string> {
    const tokens = await this.getSessionTokens();
    if (!tokens) throw new ApiHttpError(401, "Not signed in.");

    const expiresAt = this.database.getSetting<number>(
      SETTING_ACCESS_EXPIRES_AT,
      0,
    );
    const shouldRefresh =
      forceRefresh || (expiresAt > 0 && expiresAt - this.nowFn() < 45_000);
    if (!shouldRefresh) return tokens.accessToken;

    if (this.inFlightRefresh) return this.inFlightRefresh;
    const refreshPromise = (async () => {
      const resp = await this.apiRequest<{
        accessToken: string;
        accessTokenExpiresAt: number;
        refreshToken: string;
        user: UserDto;
        session: SessionDto;
      }>("POST", "/v1/auth/token/refresh", {
        refreshToken: tokens.refreshToken,
      });
      await Promise.all([
        this.secrets.set(KEYCHAIN_ACCESS_TOKEN, resp.accessToken),
        this.secrets.set(KEYCHAIN_REFRESH_TOKEN, resp.refreshToken),
      ]);
      this.database.setSetting(
        SETTING_ACCESS_EXPIRES_AT,
        resp.accessTokenExpiresAt,
      );
      this.database.setSetting(SETTING_EMAIL, resp.user.email);
      this.database.setSetting(SETTING_DISPLAY_NAME, resp.user.displayName);
      this.database.setSetting(SETTING_SESSION_ID, resp.session.id);
      return resp.accessToken;
    })().finally(() => {
      if (this.inFlightRefresh === refreshPromise) {
        this.inFlightRefresh = null;
      }
    });
    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  private async authedRawRequest(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    let token = await this.getValidAccessToken(false);
    let resp = await this.rawApiRequest(method, path, body, token);
    if (resp.status === 401) {
      token = await this.getValidAccessToken(true);
      resp = await this.rawApiRequest(method, path, body, token);
    }
    return resp;
  }

  private async authedRequest<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const resp = await this.authedRawRequest(method, path, body);
    if (!resp.ok) {
      await throwResponseError(resp);
    }
    return (await resp.json()) as T;
  }

  private async clearLocalSession(): Promise<void> {
    await Promise.all([
      this.secrets.delete(KEYCHAIN_ACCESS_TOKEN),
      this.secrets.delete(KEYCHAIN_REFRESH_TOKEN),
      this.secrets.delete(KEYCHAIN_VAULT_KEY),
      this.secrets.delete(LEGACY_KEYCHAIN_SESSION_TOKEN),
    ]);
    this.database.deleteSetting(SETTING_EMAIL);
    this.database.deleteSetting(SETTING_DISPLAY_NAME);
    this.database.deleteSetting(SETTING_USER_ID);
    this.database.deleteSetting(SETTING_SESSION_ID);
    this.database.deleteSetting(SETTING_ACCESS_EXPIRES_AT);
    this.database.deleteSetting(SETTING_REVISION);
    this.database.deleteSetting(SETTING_LAST_SYNCED_AT);
    this.database.deleteSetting(SETTING_LAST_SYNCED_BY);
    this.database.deleteSetting(SETTING_LAST_HASH);
    this.cachedSessions = [];
  }

  private emitStatus(): void {
    if (!this.hooks.onStatusChange) return;
    void this.getStatus({ refreshRemote: false })
      .then((status) => this.hooks.onStatusChange?.(status))
      .catch(() => {});
  }

  computeSummary(): AccountSyncSummary {
    let preferences = 0;
    for (const key of SYNCED_PREFERENCE_KEYS) {
      if (this.database.getSetting<unknown>(key, undefined) !== undefined) {
        preferences += 1;
      }
    }
    const providers = this.database.listProviders().length;
    const mcpServers = loadMcpConfigs(this.resolvedDataDir()).length;
    const plugins = Object.keys(this.collectPluginEntries(this.readMeta())).length;
    const skills = Object.keys(this.readUserSkillsOnDisk()).length;
    return { preferences, providers, mcpServers, plugins, skills };
  }

  async getStatus(
    options: { refreshRemote?: boolean } = {},
  ): Promise<AccountStatus> {
    if (!this.isActivated()) {
      return this.buildStatusObject(false, false, null, null, null, null);
    }
    const tokens = await this.getSessionTokens();
    const email = this.database.getSetting<string | null>(SETTING_EMAIL, null);
    const displayName = this.database.getSetting<string | null>(
      SETTING_DISPLAY_NAME,
      null,
    );
    const userId = this.database.getSetting<string | null>(SETTING_USER_ID, null);
    const sessionId = this.database.getSetting<string | null>(
      SETTING_SESSION_ID,
      null,
    );
    const signedIn = Boolean(tokens && email && userId);
    const vaultUnlocked = Boolean(signedIn && tokens?.vaultKey);

    if (signedIn && options.refreshRemote) {
      try {
        const me = await this.authedRequest<MeResponse>("GET", "/v1/auth/me");
        this.cachedSessions = (me.sessions ?? []).map((s) => ({
          id: s.id,
          appId: s.appId,
          platform: s.platform,
          deviceName: s.deviceName,
          createdAt: s.createdAt ?? s.lastSeenAt,
          lastSeenAt: s.lastSeenAt,
          current: Boolean(s.isCurrent || s.id === sessionId),
        }));
        const kipApp = (me.apps ?? []).find(
          (a) => a.appId === APP_ID && a.namespace === CONFIG_NAMESPACE,
        );
        if (kipApp) {
          this.database.setSetting(
            SETTING_LAST_SYNCED_BY,
            kipApp.updatedByDevice || null,
          );
        }
        this.database.setSetting(SETTING_EMAIL, me.user.email);
        this.database.setSetting(SETTING_DISPLAY_NAME, me.user.displayName);
        this.lastError = null;
      } catch (error) {
        if (isUnauthorizedError(error)) {
          await this.clearLocalSession();
          this.lastError = "Session expired. Please sign in again.";
          return this.buildStatusObject(false, false, null, null, null, null);
        }
        this.lastError =
          error instanceof Error ? error.message : "Failed to reach account server.";
      }
    }

    return this.buildStatusObject(
      signedIn,
      vaultUnlocked,
      this.database.getSetting<string | null>(SETTING_EMAIL, email),
      this.database.getSetting<string | null>(SETTING_DISPLAY_NAME, displayName),
      userId,
      sessionId,
    );
  }

  private buildStatusObject(
    signedIn: boolean,
    vaultUnlocked: boolean,
    email: string | null,
    displayName: string | null,
    userId: string | null,
    sessionId: string | null,
  ): AccountStatus {
    return {
      signedIn,
      vaultUnlocked,
      email: signedIn ? email : null,
      displayName: signedIn ? displayName : null,
      userId: signedIn ? userId : null,
      sessionId: signedIn ? sessionId : null,
      serverUrl: this.getServerUrl(),
      deviceName: this.getDeviceName(),
      autoSync: this.getAutoSync(),
      includeSecrets: this.getIncludeSecrets(),
      revision: signedIn ? this.getRevision() : 0,
      lastSyncedAt: signedIn
        ? this.database.getSetting<number | null>(SETTING_LAST_SYNCED_AT, null)
        : null,
      lastSyncedByDevice: signedIn
        ? this.database.getSetting<string | null>(SETTING_LAST_SYNCED_BY, null)
        : null,
      lastError: this.lastError,
      syncing: this.syncing,
      sessions: signedIn ? [...this.cachedSessions] : [],
      summary: this.computeSummary(),
    };
  }

  /** Saves a self-hosted server URL and activates the account UI at runtime. */
  async connectServer(serverUrl: string): Promise<AccountStatus> {
    this.assertEnabled();
    const normalized = normalizeServerUrl(serverUrl);
    this.database.setSetting(SETTING_SERVER_URL, normalized);
    this.lastError = null;
    const status = await this.getStatus({ refreshRemote: false });
    this.hooks.onStatusChange?.(status);
    return status;
  }

  /** Signs out (if needed) and clears the saved server URL, hiding runtime account UI. */
  async disconnectServer(): Promise<AccountStatus> {
    this.cancelScheduledSync();
    this.cancelBrowserSignIn();
    if (this.isActivated()) {
      try {
        const tokens = await this.getSessionTokens();
        if (tokens) {
          await this.authedRequest("POST", "/v1/auth/logout", {});
        }
      } catch {
        // Always disconnect locally even if the network is unreachable.
      }
      await this.clearLocalSession();
    }
    this.database.deleteSetting(SETTING_SERVER_URL);
    this.lastError = null;
    const status = await this.getStatus({ refreshRemote: false });
    this.hooks.onStatusChange?.(status);
    return status;
  }

  /** Opens the account web console (Passkeys, invites, connected apps). */
  openConsole(serverUrl?: string): { opened: boolean } {
    this.assertEnabled();
    const target = normalizeServerUrl(serverUrl ?? this.getServerUrl());
    const ok = this.openExternal(target);
    return { opened: ok !== false };
  }

  /** Cancels an in-flight Browser PKCE SSO loopback wait, if any. */
  cancelBrowserSignIn(): void {
    const cancel = this.activeBrowserCancel;
    this.activeBrowserCancel = null;
    if (cancel) cancel();
  }

  /**
   * Primary passwordless sign-in: opens `<serverUrl>/authorize` in the user's
   * default browser (with Passkey support), listens on an ephemeral loopback
   * port, exchanges the PKCE code, and unseals MVK via ephemeral ECDH P-256.
   */
  async startBrowserSignIn(input?: {
    serverUrl?: string;
    deviceName?: string;
  }): Promise<AccountStatus> {
    this.assertEnabled();
    this.cancelBrowserSignIn();

    const serverUrl = normalizeServerUrl(input?.serverUrl ?? this.getServerUrl());
    const deviceName = (input?.deviceName ?? "").trim() || this.getDeviceName();
    this.database.setSetting(SETTING_SERVER_URL, serverUrl);
    this.database.setSetting(SETTING_DEVICE_NAME, deviceName);

    const codeVerifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const codeChallenge = bytesToBase64Url(
      new Uint8Array(await crypto.subtle.digest("SHA-256", toBytes(codeVerifier))),
    );
    const state = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const ecdhPair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const ecdhPub = bytesToBase64Url(
      new Uint8Array(await crypto.subtle.exportKey("raw", ecdhPair.publicKey)),
    );

    let settled = false;
    let resolveCallback!: (val: { code?: string; error?: string }) => void;
    const callbackPromise = new Promise<{ code?: string; error?: string }>(
      (resolve) => {
        resolveCallback = (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
      },
    );

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/callback") {
          return new Response("Not found", { status: 404 });
        }
        const returnedState = url.searchParams.get("state");
        const error = url.searchParams.get("error");
        const code = url.searchParams.get("code");
        if (returnedState !== state) {
          resolveCallback({ error: "Sign-in state mismatch. Please try again." });
          return renderLoopbackHtml(
            "Sign-in failed",
            "State verification failed. You can close this tab and retry in Kip.",
            false,
          );
        }
        if (error || !code) {
          resolveCallback({ error: error || "Authorization was cancelled." });
          return renderLoopbackHtml(
            "Sign-in cancelled",
            "You can close this tab and return to Kip.",
            false,
          );
        }
        resolveCallback({ code });
        return renderLoopbackHtml(
          "Signed in to Kip",
          "Account connected. You can close this tab and return to Kip.",
          true,
        );
      },
    });

    const redirectUri = `http://127.0.0.1:${server.port}/callback`;
    const authUrl = new URL(`${serverUrl}/authorize`);
    authUrl.searchParams.set("app_id", APP_ID);
    authUrl.searchParams.set("device_id", this.getDeviceId());
    authUrl.searchParams.set("device_name", deviceName);
    authUrl.searchParams.set("platform", detectPlatform());
    if (this.appVersion) authUrl.searchParams.set("app_version", this.appVersion);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("ecdh_pub", ecdhPub);

    const timer = setTimeout(() => {
      resolveCallback({ error: "Browser sign-in timed out after 3 minutes." });
    }, BROWSER_SIGNIN_TIMEOUT_MS);

    this.activeBrowserCancel = () => {
      resolveCallback({ error: "Sign-in cancelled." });
    };

    try {
      this.openExternal(authUrl.toString());
      const cb = await callbackPromise;
      if (cb.error || !cb.code) {
        throw new Error(cb.error || "Sign-in failed.");
      }

      const tokenResp = await this.apiRequest<TokenAuthResponse>(
        "POST",
        "/v1/oauth/token",
        {
          code: cb.code,
          codeVerifier,
          redirectUri,
        },
      );

      let mvk: Uint8Array | null = null;
      if (tokenResp.sealedVaultKey) {
        mvk = await unsealMvkFromPeer(
          tokenResp.sealedVaultKey,
          ecdhPair.privateKey,
          `oauth:${codeChallenge}`,
        );
      }

      await this.persistSession(tokenResp, mvk);
      this.lastError = null;
      if (mvk) {
        await this.syncNow();
      }
      const status = await this.getStatus({ refreshRemote: true });
      this.hooks.onStatusChange?.(status);
      return status;
    } finally {
      clearTimeout(timer);
      this.activeBrowserCancel = null;
      try {
        // Graceful stop so the browser receives the loopback confirmation HTML cleanly.
        void server.stop(false);
      } catch {
        // Ignore stop errors
      }
    }
  }

  /**
   * Cross-device sign-in (Windows / no-Passkey devices): starts a Device Code Flow
   * and returns an inline QR SVG + 8-character code (`XXXX-XXXX`) to approve on phone/Mac.
   */
  async startDeviceSignIn(input?: {
    serverUrl?: string;
    deviceName?: string;
  }): Promise<DeviceSignInChallenge> {
    this.assertEnabled();
    const serverUrl = normalizeServerUrl(input?.serverUrl ?? this.getServerUrl());
    const deviceName = (input?.deviceName ?? "").trim() || this.getDeviceName();
    this.database.setSetting(SETTING_SERVER_URL, serverUrl);
    this.database.setSetting(SETTING_DEVICE_NAME, deviceName);

    const ecdhPair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const ecdhPub = bytesToBase64Url(
      new Uint8Array(await crypto.subtle.exportKey("raw", ecdhPair.publicKey)),
    );

    const started = await this.apiRequest<DeviceSignInChallenge>(
      "POST",
      "/v1/device/start",
      {
        appId: APP_ID,
        deviceId: this.getDeviceId(),
        deviceName,
        platform: detectPlatform(),
        appVersion: this.appVersion,
        ecdhPub,
      },
    );

    // Prune expired pending entries
    const now = this.nowFn();
    for (const [k, v] of this.pendingDeviceFlows) {
      if (v.expiresAt < now) this.pendingDeviceFlows.delete(k);
    }

    this.pendingDeviceFlows.set(started.deviceCode, {
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      ecdhPrivateKey: ecdhPair.privateKey,
      expiresAt: started.expiresAt,
    });

    return started;
  }

  /** Polls an active Device Code Flow and completes sign-in + ECDH MVK handoff once approved. */
  async pollDeviceSignIn(deviceCode: string): Promise<DeviceSignInPollResult> {
    this.assertEnabled();
    const pending = this.pendingDeviceFlows.get(deviceCode);
    if (!pending) {
      return { status: "expired" };
    }

    const resp = await this.rawApiRequest("POST", "/v1/device/poll", {
      deviceCode,
    });
    if (resp.status === 202) {
      return { status: "pending" };
    }
    if (resp.status === 403) {
      this.pendingDeviceFlows.delete(deviceCode);
      return { status: "denied" };
    }
    if (resp.status === 410 || resp.status === 404) {
      this.pendingDeviceFlows.delete(deviceCode);
      return { status: "expired" };
    }
    if (!resp.ok) {
      await throwResponseError(resp);
    }

    const body = (await resp.json()) as TokenAuthResponse & { status: string };
    if (body.status !== "approved") {
      return { status: "pending" };
    }

    this.pendingDeviceFlows.delete(deviceCode);
    let mvk: Uint8Array | null = null;
    if (body.sealedVaultKey) {
      mvk = await unsealMvkFromPeer(
        body.sealedVaultKey,
        pending.ecdhPrivateKey,
        `device:${normalizeUserCode(pending.userCode)}`,
      );
    }

    await this.persistSession(body, mvk);
    this.lastError = null;
    if (mvk) {
      await this.syncNow();
    }
    const account = await this.getStatus({ refreshRemote: true });
    this.hooks.onStatusChange?.(account);
    return { status: "approved", account };
  }

  /** Break-glass sign-in with Email + Recovery Key (`SJ-XXXX-...`) without needing a browser. */
  async loginWithRecoveryKey(input: {
    email: string;
    recoveryKey: string;
    serverUrl?: string;
    deviceName?: string;
  }): Promise<AccountStatus> {
    this.assertEnabled();
    const serverUrl = normalizeServerUrl(input.serverUrl ?? this.getServerUrl());
    const email = input.email.trim().toLowerCase();
    const deviceName = (input.deviceName ?? "").trim() || this.getDeviceName();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("Please enter a valid email address.");
    }

    const secret = parseRecoveryKey(input.recoveryKey);
    const { authVerifier } = await deriveRecoveryKeys(secret);

    this.database.setSetting(SETTING_SERVER_URL, serverUrl);
    this.database.setSetting(SETTING_DEVICE_NAME, deviceName);

    const response = await this.apiRequest<TokenAuthResponse>(
      "POST",
      "/v1/auth/recovery/login",
      {
        email,
        authVerifier,
        appId: APP_ID,
        deviceId: this.getDeviceId(),
        deviceName,
        platform: detectPlatform(),
        appVersion: this.appVersion,
      },
    );

    const recWrap = (response.vaultWraps ?? []).find(
      (w) => w.kind === "recovery_key",
    );
    if (!recWrap) {
      throw new Error("No recovery vault wrap found on this account.");
    }
    const mvk = await unwrapMvkWithRecoveryKey(recWrap.wrappedMvk, secret);

    await this.persistSession(response, mvk);
    this.lastError = null;
    await this.syncNow();
    const status = await this.getStatus({ refreshRemote: true });
    this.hooks.onStatusChange?.(status);
    return status;
  }

  /**
   * Unlocks the E2EE vault with Recovery Key when a browser/device signed in
   * without Passkey PRF (so `sealedVaultKey` wasn't transferred automatically).
   */
  async unlockVault(recoveryKey: string): Promise<AccountStatus> {
    this.assertEnabled();
    const secret = parseRecoveryKey(recoveryKey);
    const wrapsResp = await this.authedRequest<{ vaultWraps: VaultWrapDto[] }>(
      "GET",
      "/v1/vault/wraps",
    );
    const recWrap = (wrapsResp.vaultWraps ?? []).find(
      (w) => w.kind === "recovery_key",
    );
    if (!recWrap) {
      throw new Error("No recovery vault wrap found on this account.");
    }
    const mvk = await unwrapMvkWithRecoveryKey(recWrap.wrappedMvk, secret);
    await this.secrets.set(KEYCHAIN_VAULT_KEY, bytesToBase64Url(mvk));
    this.lastError = null;
    await this.syncNow();
    const status = await this.getStatus({ refreshRemote: true });
    this.hooks.onStatusChange?.(status);
    return status;
  }

  private async persistSession(
    response: TokenAuthResponse,
    vaultKey: Uint8Array | null,
  ): Promise<void> {
    const ops: Array<Promise<void>> = [
      this.secrets.set(KEYCHAIN_ACCESS_TOKEN, response.accessToken),
      this.secrets.set(KEYCHAIN_REFRESH_TOKEN, response.refreshToken),
    ];
    if (vaultKey) {
      ops.push(this.secrets.set(KEYCHAIN_VAULT_KEY, bytesToBase64Url(vaultKey)));
    } else {
      ops.push(this.secrets.delete(KEYCHAIN_VAULT_KEY));
    }
    await Promise.all(ops);

    this.database.setSetting(SETTING_EMAIL, response.user.email);
    this.database.setSetting(SETTING_DISPLAY_NAME, response.user.displayName);
    this.database.setSetting(SETTING_USER_ID, response.user.id);
    this.database.setSetting(SETTING_SESSION_ID, response.session.id);
    this.database.setSetting(
      SETTING_ACCESS_EXPIRES_AT,
      response.accessTokenExpiresAt,
    );
    this.database.setSetting(SETTING_REVISION, 0);
    this.database.deleteSetting(SETTING_LAST_HASH);
  }

  async logout(): Promise<AccountStatus> {
    this.cancelScheduledSync();
    this.cancelBrowserSignIn();
    try {
      const tokens = await this.getSessionTokens();
      if (tokens) {
        await this.authedRequest("POST", "/v1/auth/logout", {});
      }
    } catch {
      // Always sign out locally even if the network is unreachable.
    }
    await this.clearLocalSession();
    this.lastError = null;
    const status = await this.getStatus({ refreshRemote: false });
    this.hooks.onStatusChange?.(status);
    return status;
  }

  async updateOptions(input: {
    serverUrl?: string;
    deviceName?: string;
    autoSync?: boolean;
    includeSecrets?: boolean;
  }): Promise<AccountStatus> {
    if (input.serverUrl !== undefined) {
      this.database.setSetting(
        SETTING_SERVER_URL,
        normalizeServerUrl(input.serverUrl),
      );
    }
    if (input.deviceName !== undefined) {
      const cleaned = input.deviceName.trim().slice(0, 80);
      if (cleaned) this.database.setSetting(SETTING_DEVICE_NAME, cleaned);
    }
    if (input.autoSync !== undefined) {
      this.database.setSetting(SETTING_AUTO_SYNC, input.autoSync);
      if (!input.autoSync) this.cancelScheduledSync();
    }
    if (input.includeSecrets !== undefined) {
      this.database.setSetting(SETTING_INCLUDE_SECRETS, input.includeSecrets);
    }
    const status = await this.getStatus({ refreshRemote: false });
    this.hooks.onStatusChange?.(status);
    if (
      status.signedIn &&
      status.vaultUnlocked &&
      input.includeSecrets !== undefined &&
      status.autoSync
    ) {
      this.scheduleAutoSync();
    }
    return status;
  }

  async revokeSession(sessionId: string): Promise<AccountStatus> {
    this.assertEnabled();
    const tokens = await this.getSessionTokens();
    if (!tokens) throw new Error("You are not signed in.");
    const currentSessionId = this.database.getSetting<string | null>(
      SETTING_SESSION_ID,
      null,
    );
    await this.authedRequest(
      "DELETE",
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
    );
    if (sessionId === currentSessionId) {
      await this.clearLocalSession();
      const status = await this.getStatus({ refreshRemote: false });
      this.hooks.onStatusChange?.(status);
      return status;
    }
    return this.getStatus({ refreshRemote: true });
  }

  /** Records a local configuration change timestamp/tombstone and schedules auto-sync. */
  recordMutation(
    kind:
      | { type: "preferences" }
      | { type: "provider"; id: string; deleted?: boolean }
      | { type: "mcp"; id: string; deleted?: boolean }
      | { type: "plugin"; id: string }
      | { type: "skillsDisabled" }
      | { type: "userSkill"; slug: string; deleted?: boolean },
  ): void {
    if (!this.isActivated()) return;
    const now = this.nowFn();
    const meta = this.readMeta();
    switch (kind.type) {
      case "preferences":
        meta.preferencesUpdatedAt = now;
        break;
      case "provider":
        if (kind.deleted) {
          meta.providerDeletedAt[kind.id] = now;
          delete meta.providerUpdatedAt[kind.id];
        } else {
          meta.providerUpdatedAt[kind.id] = now;
          delete meta.providerDeletedAt[kind.id];
        }
        break;
      case "mcp":
        if (kind.deleted) {
          meta.mcpDeletedAt[kind.id] = now;
          delete meta.mcpUpdatedAt[kind.id];
        } else {
          meta.mcpUpdatedAt[kind.id] = now;
          delete meta.mcpDeletedAt[kind.id];
        }
        break;
      case "plugin":
        meta.pluginUpdatedAt[kind.id] = now;
        break;
      case "skillsDisabled":
        meta.disabledSkillsUpdatedAt = now;
        break;
      case "userSkill":
        if (kind.deleted) {
          meta.skillDeletedAt[kind.slug] = now;
          delete meta.skillUpdatedAt[kind.slug];
        } else {
          meta.skillUpdatedAt[kind.slug] = now;
          delete meta.skillDeletedAt[kind.slug];
        }
        break;
    }
    this.writeMeta(meta);
    this.scheduleAutoSync();
  }

  scheduleAutoSync(): void {
    if (!this.enabled || this.disposed) return;
    if (!this.getAutoSync()) return;
    if (!this.database.getSetting<string | null>(SETTING_EMAIL, null)) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow().catch(() => {
        // Errors are captured into `lastError` and pushed via status updates.
      });
    }, this.debounceMs);
  }

  cancelScheduledSync(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /** Best-effort startup sync when signed in and auto-sync is enabled. */
  startBackgroundSync(): void {
    if (!this.isActivated() || this.disposed || !this.getAutoSync()) return;
    if (!this.database.getSetting<string | null>(SETTING_EMAIL, null)) return;
    void this.syncNow().catch(() => {});
  }

  dispose(): void {
    this.disposed = true;
    this.cancelScheduledSync();
    this.cancelBrowserSignIn();
    this.pendingDeviceFlows.clear();
  }

  async syncNow(): Promise<AccountSyncResult> {
    this.assertEnabled();
    if (this.inFlightSync) return this.inFlightSync;
    const promise = this.runSync().finally(() => {
      if (this.inFlightSync === promise) this.inFlightSync = null;
    });
    this.inFlightSync = promise;
    return promise;
  }

  private async runSync(): Promise<AccountSyncResult> {
    this.cancelScheduledSync();
    const tokens = await this.getSessionTokens();
    if (!tokens) {
      throw new Error("Sign in to sync your configuration.");
    }
    if (!tokens.vaultKey) {
      throw new Error("Vault is locked. Enter your Recovery Key to unlock sync.");
    }
    const vaultKey = tokens.vaultKey;

    this.syncing = true;
    this.lastError = null;
    this.emitStatus();

    const configPath = `/v1/apps/${APP_ID}/config/${CONFIG_NAMESPACE}`;

    try {
      const localRevision = this.getRevision();
      const remoteResp = await this.authedRequest<GetConfigResponse>(
        "GET",
        localRevision > 0
          ? `${configPath}?sinceRevision=${localRevision}`
          : configPath,
      );

      let activeRevision = remoteResp.revision;
      let remotePayload: SyncedConfigPayload | null = null;
      let remoteHash: string | null = null;
      let pulled = false;
      let merged = false;

      if (remoteResp.snapshot) {
        remotePayload = await decryptJsonPayload<SyncedConfigPayload>(
          vaultKey,
          remoteResp.snapshot.ciphertext,
          remoteResp.snapshot.iv,
          remoteResp.snapshot.revision,
        );
        remoteHash = hashSyncedPayload(remotePayload);
      }

      const localPayload = await this.exportLocalPayload();
      const localHashBefore = hashSyncedPayload(localPayload);

      let candidate = localPayload;
      if (remotePayload) {
        if (remoteHash !== localHashBefore) {
          candidate = mergeConfigPayloads(
            localPayload,
            remotePayload,
            this.nowFn(),
            this.getDeviceName(),
          );
          await this.applyPayloadLocally(candidate);
          pulled = true;
          merged = hashSyncedPayload(candidate) !== remoteHash;
        } else {
          candidate = remotePayload;
        }
      }

      let candidateHash = hashSyncedPayload(candidate);
      let pushed = false;
      const lastKnownHash = this.database.getSetting<string>(
        SETTING_LAST_HASH,
        "",
      );
      let syncedByDevice =
        remoteResp.snapshot?.updatedByDevice ?? this.getDeviceName();

      const needsPush =
        activeRevision === 0 ||
        (remotePayload
          ? candidateHash !== remoteHash
          : candidateHash !== lastKnownHash);

      if (needsPush) {
        let baseRevision = activeRevision;
        for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt += 1) {
          const nextRevision = baseRevision + 1;
          const encrypted = await encryptJsonPayload(
            vaultKey,
            candidate,
            nextRevision,
          );
          const putResp = await this.authedRawRequest("PUT", configPath, {
            baseRevision,
            ciphertext: encrypted.ciphertext,
            iv: encrypted.iv,
            contentHash: encrypted.contentHash,
            summary: this.computeSummary(),
            deviceName: this.getDeviceName(),
          });

          if (putResp.ok) {
            const body = (await putResp.json()) as PutConfigResponse;
            activeRevision = body.revision;
            syncedByDevice = this.getDeviceName();
            pushed = !body.unchanged;
            break;
          }

          if (putResp.status === 409) {
            const conflict = (await putResp.json().catch(() => ({}))) as {
              revision?: number;
              latest?: RemoteSnapshot | null;
            };
            if (!conflict.latest) {
              throw new Error("Sync conflict occurred; please try again.");
            }
            const latestRemote = await decryptJsonPayload<SyncedConfigPayload>(
              vaultKey,
              conflict.latest.ciphertext,
              conflict.latest.iv,
              conflict.latest.revision,
            );
            const latestLocal = await this.exportLocalPayload();
            candidate = mergeConfigPayloads(
              latestLocal,
              latestRemote,
              this.nowFn(),
              this.getDeviceName(),
            );
            await this.applyPayloadLocally(candidate);
            candidateHash = hashSyncedPayload(candidate);
            pulled = true;
            merged = true;
            baseRevision = conflict.latest.revision;
            if (candidateHash === hashSyncedPayload(latestRemote)) {
              activeRevision = baseRevision;
              syncedByDevice = conflict.latest.updatedByDevice;
              break;
            }
            continue;
          }

          await throwResponseError(putResp);
        }
      }

      const syncedAt = this.nowFn();
      this.database.setSetting(SETTING_REVISION, activeRevision);
      this.database.setSetting(SETTING_LAST_SYNCED_AT, syncedAt);
      this.database.setSetting(SETTING_LAST_SYNCED_BY, syncedByDevice);
      this.database.setSetting(SETTING_LAST_HASH, candidateHash);

      if (pulled && this.hooks.onConfigApplied) {
        await this.hooks.onConfigApplied({ revision: activeRevision, syncedAt });
      }

      return {
        revision: activeRevision,
        pushed,
        pulled,
        merged,
        syncedAt,
        summary: this.computeSummary(),
      };
    } catch (error) {
      if (isUnauthorizedError(error)) {
        await this.clearLocalSession();
        this.lastError = "Session expired. Please sign in again.";
      } else {
        this.lastError =
          error instanceof Error ? error.message : "Configuration sync failed.";
      }
      throw error;
    } finally {
      this.syncing = false;
      this.emitStatus();
    }
  }

  private collectPluginEntries(
    meta: LocalSyncMeta,
  ): Record<string, SyncedPluginEntry> {
    const rows = this.database.db
      .query<{ key: string; value_json: string; updated_at: number }, []>(
        "SELECT key, value_json, updated_at FROM kv_settings WHERE key LIKE 'plugin.%'",
      )
      .all();

    const grouped: Record<string, SyncedPluginEntry> = {};
    for (const row of rows) {
      const parts = row.key.split(".");
      if (parts.length < 3) continue;
      const pluginId = parts[1];
      const field = parts.slice(2).join(".");
      // Device IDs stay machine-local so two Macs don't collide on plugin APIs.
      if (!pluginId || !field || field === "deviceId") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value_json);
      } catch {
        continue;
      }
      const hasRecorded = (meta.pluginUpdatedAt[pluginId] ?? 0) > 0;
      const entry =
        grouped[pluginId] ??
        (grouped[pluginId] = {
          values: {},
          updatedAt: meta.pluginUpdatedAt[pluginId] ?? 0,
        });
      entry.values[field] = parsed;
      if (!hasRecorded && row.updated_at > entry.updatedAt) {
        entry.updatedAt = row.updated_at;
      }
    }
    return grouped;
  }

  private readUserSkillsOnDisk(): Record<
    string,
    { content: string; mtimeMs: number }
  > {
    const dir = join(this.resolvedDataDir(), "skills");
    if (!existsSync(dir)) return {};
    const out: Record<string, { content: string; mtimeMs: number }> = {};
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return {};
    }
    for (const slug of entries) {
      if (!SKILL_SLUG_RE.test(slug)) continue;
      const file = join(dir, slug, "SKILL.md");
      if (!existsSync(file)) continue;
      try {
        const stat = statSync(file);
        if (!stat.isFile() || stat.size > MAX_USER_SKILL_BYTES) continue;
        const content = readFileSync(file, "utf8");
        out[slug] = { content, mtimeMs: Math.floor(stat.mtimeMs) };
      } catch {
        // Skip unreadable skill files.
      }
    }
    return out;
  }

  async exportLocalPayload(): Promise<SyncedConfigPayload> {
    const meta = this.readMeta();
    const includeSecrets = this.getIncludeSecrets();
    const now = this.nowFn();

    // 1. Preferences
    // Untouched factory defaults seeded by `KipDatabase` must not outrank real
    // synced preferences from another device, so only non-default values count
    // when no explicit local preference mutation has been recorded yet.
    const prefValue: SyncedPreferences = {};
    const hasPrefTimestamp = meta.preferencesUpdatedAt > 0;
    let prefUpdatedAt = meta.preferencesUpdatedAt;
    const prefRows = this.database.db
      .query<{ key: string; value_json: string; updated_at: number }, string[]>(
        `SELECT key, value_json, updated_at FROM kv_settings WHERE key IN (${SYNCED_PREFERENCE_KEYS.map(() => "?").join(", ")})`,
      )
      .all(...SYNCED_PREFERENCE_KEYS);
    for (const row of prefRows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value_json);
      } catch {
        continue;
      }
      (prefValue as Record<string, unknown>)[row.key] = parsed;
      if (
        !hasPrefTimestamp &&
        parsed !== DEFAULT_SETTINGS[row.key] &&
        row.updated_at > prefUpdatedAt
      ) {
        prefUpdatedAt = row.updated_at;
      }
    }

    // 2. Providers (+ optional API keys)
    const providers: Record<string, SyncedProviderEntry> = {};
    const localProviders = this.database.listProviders();
    const createdRows = this.database.db
      .query<{ id: string; created_at: number }, []>(
        "SELECT id, created_at FROM custom_providers",
      )
      .all();
    const providerCreatedMap = new Map(
      createdRows.map((row) => [row.id, row.created_at]),
    );
    for (const record of localProviders) {
      const apiKey = includeSecrets
        ? ((await this.secrets.get(record.id)) ?? undefined)
        : undefined;
      providers[record.id] = {
        id: record.id,
        displayName: record.displayName,
        protocol: record.protocol,
        baseUrl: record.baseUrl,
        models: record.models,
        ...(apiKey ? { apiKey } : {}),
        updatedAt:
          meta.providerUpdatedAt[record.id] ??
          providerCreatedMap.get(record.id) ??
          now,
      };
    }
    for (const [id, deletedAt] of Object.entries(meta.providerDeletedAt)) {
      if (!providers[id]) {
        providers[id] = { id, updatedAt: 0, deletedAt };
      }
    }

    // 3. MCP servers
    const mcpServers: Record<string, SyncedMcpEntry> = {};
    const localMcp = loadMcpConfigs(this.resolvedDataDir());
    for (const cfg of localMcp) {
      const sanitized: McpServerConfig = includeSecrets
        ? cfg
        : {
            ...cfg,
            env: undefined,
            headers: undefined,
          };
      mcpServers[cfg.id] = {
        id: cfg.id,
        config: sanitized,
        updatedAt: meta.mcpUpdatedAt[cfg.id] ?? 1,
      };
    }
    for (const [id, deletedAt] of Object.entries(meta.mcpDeletedAt)) {
      if (!mcpServers[id]) {
        mcpServers[id] = { id, updatedAt: 0, deletedAt };
      }
    }

    // 4. Plugins
    const plugins = this.collectPluginEntries(meta);

    // 5. Skills
    const disabledRow = this.database.db
      .query<{ value_json: string; updated_at: number }, []>(
        "SELECT value_json, updated_at FROM kv_settings WHERE key = 'disabledSkills'",
      )
      .get();
    let disabledIds: string[] = [];
    let disabledUpdatedAt = meta.disabledSkillsUpdatedAt;
    if (disabledRow) {
      try {
        const parsed = JSON.parse(disabledRow.value_json);
        if (Array.isArray(parsed)) {
          disabledIds = parsed.filter(
            (item): item is string => typeof item === "string",
          );
        }
      } catch {
        disabledIds = [];
      }
      if (meta.disabledSkillsUpdatedAt === 0 && disabledRow.updated_at > disabledUpdatedAt) {
        disabledUpdatedAt = disabledRow.updated_at;
      }
    }

    const userSkills: Record<string, SyncedUserSkillEntry> = {};
    const diskSkills = this.readUserSkillsOnDisk();
    for (const [slug, info] of Object.entries(diskSkills)) {
      userSkills[slug] = {
        content: info.content,
        updatedAt: Math.max(meta.skillUpdatedAt[slug] ?? 0, info.mtimeMs),
      };
    }
    for (const [slug, deletedAt] of Object.entries(meta.skillDeletedAt)) {
      if (!userSkills[slug] && SKILL_SLUG_RE.test(slug)) {
        userSkills[slug] = { updatedAt: 0, deletedAt };
      }
    }

    return {
      version: 1,
      updatedAt: now,
      deviceName: this.getDeviceName(),
      preferences: {
        value: prefValue,
        updatedAt: prefUpdatedAt,
      },
      providers,
      mcpServers,
      plugins,
      skills: {
        disabledIds: [...new Set(disabledIds)].sort(),
        disabledUpdatedAt,
        userSkills,
      },
    };
  }

  async applyPayloadLocally(payload: SyncedConfigPayload): Promise<void> {
    const includeSecrets = this.getIncludeSecrets();
    const meta = this.readMeta();

    // 1. Apply preferences
    for (const key of SYNCED_PREFERENCE_KEYS) {
      const value = payload.preferences.value[key];
      if (value !== undefined) {
        this.database.setSetting(key, value);
      }
    }
    meta.preferencesUpdatedAt = payload.preferences.updatedAt;

    // 2. Apply providers (+ optional E2EE API keys)
    for (const [id, entry] of Object.entries(payload.providers)) {
      if (isDeleted(entry)) {
        this.database.deleteProvider(id);
        await this.secrets.delete(id);
        meta.providerDeletedAt[id] = entry.deletedAt ?? entry.updatedAt;
        delete meta.providerUpdatedAt[id];
      } else if (entry.displayName && entry.protocol && entry.baseUrl) {
        this.database.saveProvider({
          id: entry.id,
          displayName: entry.displayName,
          protocol: entry.protocol,
          baseUrl: entry.baseUrl,
          models: Array.isArray(entry.models) ? entry.models : [],
        });
        if (includeSecrets && entry.apiKey) {
          await this.secrets.set(id, entry.apiKey);
        }
        meta.providerUpdatedAt[id] = entry.updatedAt;
        delete meta.providerDeletedAt[id];
      }
    }

    // 3. Apply MCP servers
    const existingMcp = new Map(
      loadMcpConfigs(this.resolvedDataDir()).map((cfg) => [cfg.id, cfg]),
    );
    const nextMcp: McpServerConfig[] = [];
    for (const [id, entry] of Object.entries(payload.mcpServers)) {
      if (isDeleted(entry)) {
        meta.mcpDeletedAt[id] = entry.deletedAt ?? entry.updatedAt;
        delete meta.mcpUpdatedAt[id];
        continue;
      }
      if (!entry.config) continue;
      const localExisting = existingMcp.get(id);
      const mergedConfig: McpServerConfig = includeSecrets
        ? entry.config
        : {
            ...entry.config,
            env: localExisting?.env,
            headers: localExisting?.headers,
          };
      nextMcp.push(mergedConfig);
      meta.mcpUpdatedAt[id] = entry.updatedAt;
      delete meta.mcpDeletedAt[id];
    }
    if (Object.keys(payload.mcpServers).length > 0) {
      saveMcpConfigs(nextMcp, this.resolvedDataDir());
    }

    // 4. Apply plugin settings (never touch machine-local deviceId)
    for (const [pluginId, entry] of Object.entries(payload.plugins)) {
      for (const [field, value] of Object.entries(entry.values)) {
        if (!field || field === "deviceId") continue;
        this.database.setSetting(`plugin.${pluginId}.${field}`, value);
      }
      meta.pluginUpdatedAt[pluginId] = entry.updatedAt;
    }

    // 5. Apply disabled skills + user SKILL.md files
    if (payload.skills.disabledUpdatedAt > 0 || payload.skills.disabledIds.length > 0) {
      this.database.setSetting("disabledSkills", payload.skills.disabledIds);
      meta.disabledSkillsUpdatedAt = payload.skills.disabledUpdatedAt;
    }

    const skillsRoot = join(this.resolvedDataDir(), "skills");
    for (const [slug, entry] of Object.entries(payload.skills.userSkills)) {
      if (!SKILL_SLUG_RE.test(slug)) continue;
      const skillDir = join(skillsRoot, slug);
      const skillFile = join(skillDir, "SKILL.md");
      if (isDeleted(entry)) {
        if (existsSync(skillDir)) {
          rmSync(skillDir, { recursive: true, force: true });
        }
        meta.skillDeletedAt[slug] = entry.deletedAt ?? entry.updatedAt;
        delete meta.skillUpdatedAt[slug];
      } else if (
        typeof entry.content === "string" &&
        Buffer.byteLength(entry.content, "utf8") <= MAX_USER_SKILL_BYTES
      ) {
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(skillFile, entry.content, "utf8");
        if (entry.updatedAt > 0) {
          try {
            const ts = new Date(entry.updatedAt);
            utimesSync(skillFile, ts, ts);
          } catch {
            // Best-effort mtime alignment.
          }
        }
        meta.skillUpdatedAt[slug] = entry.updatedAt;
        delete meta.skillDeletedAt[slug];
      }
    }

    this.writeMeta(meta);
  }

  private async rawApiRequest(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<Response> {
    const url = `${this.getServerUrl()}${path}`;
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;

    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Network request failed";
      throw new Error(`Could not reach sync server (${detail}).`);
    }
  }

  private async apiRequest<T>(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<T> {
    const response = await this.rawApiRequest(method, path, body, token);
    if (!response.ok) {
      await throwResponseError(response);
    }
    return (await response.json()) as T;
  }
}

class ApiHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isUnauthorizedError(error: unknown): boolean {
  return error instanceof ApiHttpError && error.status === 401;
}

async function throwResponseError(response: Response): Promise<never> {
  let message = `Account server error (${response.status}).`;
  try {
    const data = (await response.json()) as { message?: string; error?: string };
    if (typeof data?.message === "string" && data.message.trim()) {
      message = data.message.trim();
    } else if (typeof data?.error === "string" && data.error.trim()) {
      message = data.error.trim();
    }
  } catch {
    // Keep default status message.
  }
  throw new ApiHttpError(response.status, message);
}
