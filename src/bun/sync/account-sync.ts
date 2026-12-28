/**
 * Account authentication and end-to-end encrypted cross-device configuration sync.
 *
 * Syncs Kip configuration per account via the Cloudflare Worker + D1 service:
 * - Preferences (`theme`, `approvalPolicy`, default model/thinking, sidebar/TUI)
 * - Custom providers (and optionally their API keys, encrypted client-side)
 * - MCP servers (`~/.kip/mcp.json`)
 * - Plugin settings & enabled/accepted state (excluding machine-local `deviceId`)
 * - User skills (`disabledSkills` + `<dataDir>/skills/<slug>/SKILL.md`)
 *
 * End-to-end encryption model:
 * - Each account generates a random 256-bit Master Vault Key (MVK) on registration.
 * - The MVK is wrapped with PBKDF2-SHA256(password, kdfSalt, 100k) + AES-256-GCM
 *   before being stored on the server; changing password only re-wraps the MVK.
 * - Configuration snapshots are encrypted client-side with AES-256-GCM under MVK.
 * - Local session token and MVK are kept in the OS keychain (`keychain.ts`).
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
  McpServerConfig,
  ProviderModel,
  ProviderProtocol,
  ThemeMode,
  ThinkingLevel,
} from "../../shared/types";
import { loadMcpConfigs, saveMcpConfigs } from "../mcp/config";
import { DEFAULT_SETTINGS, getDataDir, type KipDatabase } from "../storage/db";
import { deleteApiKey, getApiKey, setApiKey } from "../storage/keychain";

export const DEFAULT_ACCOUNT_SERVER_URL = "https://kip-sync.songjian.li";

const PBKDF2_ITERATIONS = 100_000;
const AUTO_SYNC_DEBOUNCE_MS = 2_500;
const MAX_CONFLICT_RETRIES = 3;
const MAX_USER_SKILL_BYTES = 64 * 1024;
const SKILL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const KEYCHAIN_SESSION_TOKEN = "account.session-token";
const KEYCHAIN_VAULT_KEY = "account.vault-key";

const SETTING_SERVER_URL = "account.serverUrl";
const SETTING_EMAIL = "account.email";
const SETTING_USER_ID = "account.userId";
const SETTING_SESSION_ID = "account.sessionId";
const SETTING_DEVICE_NAME = "account.deviceName";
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
  secretStore?: SecretStore;
  fetchImpl?: typeof fetch;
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
  revision: number;
  ciphertext: string;
  iv: string;
  sha256: string;
  sizeBytes: number;
  updatedAt: number;
  updatedByDevice: string;
}

interface AuthResponse {
  token: string;
  sessionId: string;
  user: { id: string; email: string; createdAt: number };
  vault: { kdfSalt: string; wrappedVaultKey: string };
  configRevision: number;
  configUpdatedAt: number | null;
}

interface MeResponse {
  user: { id: string; email: string; createdAt: number };
  vault: { kdfSalt: string; wrappedVaultKey: string };
  config: {
    revision: number;
    updatedAt: number;
    updatedByDevice: string;
    sizeBytes: number;
  } | null;
  sessions: AccountSessionInfo[];
}

interface GetConfigResponse {
  revision: number;
  unchanged: boolean;
  updatedAt?: number;
  updatedByDevice?: string;
  snapshot: RemoteSnapshot | null;
}

interface PutConfigResponse {
  revision: number;
  updatedAt: number;
  sha256: string;
  updatedByDevice: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function base64UrlToBytes(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, "base64url"));
}

export function generateVaultKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

async function deriveKeyEncryptionKey(
  password: string,
  salt: Uint8Array,
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function wrapVaultKey(
  vaultKey: Uint8Array,
  password: string,
): Promise<{ kdfSalt: string; wrappedVaultKey: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const kek = await deriveKeyEncryptionKey(password, salt);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      kek,
      vaultKey as BufferSource,
    ),
  );
  return {
    kdfSalt: bytesToBase64Url(salt),
    wrappedVaultKey: `v1:${bytesToBase64Url(iv)}:${bytesToBase64Url(encrypted)}`,
  };
}

export async function unwrapVaultKey(
  wrappedVaultKey: string,
  password: string,
  kdfSalt: string,
): Promise<Uint8Array> {
  const parts = wrappedVaultKey.split(":");
  const ivPart = parts[1];
  const ctPart = parts[2];
  if (parts.length !== 3 || parts[0] !== "v1" || !ivPart || !ctPart) {
    throw new Error("Unsupported vault key format.");
  }
  const iv = base64UrlToBytes(ivPart);
  const ciphertext = base64UrlToBytes(ctPart);
  const salt = base64UrlToBytes(kdfSalt);
  const kek = await deriveKeyEncryptionKey(password, salt);
  try {
    const raw = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      kek,
      ciphertext as BufferSource,
    );
    const bytes = new Uint8Array(raw);
    if (bytes.length !== 32) {
      throw new Error("Invalid vault key length.");
    }
    return bytes;
  } catch {
    throw new Error("Unable to unlock account encryption key.");
  }
}

export async function encryptJsonPayload(
  vaultKey: Uint8Array,
  payload: unknown,
): Promise<{ ciphertext: string; iv: string; sha256: string }> {
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey(
    "raw",
    vaultKey as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      plaintext,
    ),
  );
  const ciphertext = bytesToBase64Url(encrypted);
  const sha256 = createHash("sha256").update(ciphertext).digest("hex");
  return {
    ciphertext,
    iv: bytesToBase64Url(iv),
    sha256,
  };
}

export async function decryptJsonPayload<T>(
  vaultKey: Uint8Array,
  ciphertext: string,
  iv: string,
): Promise<T> {
  const key = await crypto.subtle.importKey(
    "raw",
    vaultKey as BufferSource,
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64UrlToBytes(iv) as BufferSource },
    key,
    base64UrlToBytes(ciphertext) as BufferSource,
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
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

export function normalizeServerUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  const value = trimmed || DEFAULT_ACCOUNT_SERVER_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Please enter a valid sync server URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Sync server URL must use https:// or http://.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function defaultDeviceName(): string {
  try {
    return hostname().replace(/\.local$/i, "").trim() || "This device";
  } catch {
    return "This device";
  }
}

export class AccountSyncService {
  private readonly database: KipDatabase;
  private readonly dataDir?: string;
  private readonly secrets: SecretStore;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private readonly debounceMs: number;
  private readonly hooks: AccountSyncHooks;

  private syncing = false;
  private lastError: string | null = null;
  private cachedSessions: AccountSessionInfo[] = [];
  private inFlightSync: Promise<AccountSyncResult> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: AccountSyncOptions) {
    this.database = options.database;
    this.dataDir = options.dataDir;
    this.secrets = options.secretStore ?? defaultSecretStore;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.nowFn = options.now ?? (() => Date.now());
    this.debounceMs = options.debounceMs ?? AUTO_SYNC_DEBOUNCE_MS;
    this.hooks = options.hooks ?? {};
  }

  private resolvedDataDir(): string {
    return this.dataDir ?? getDataDir();
  }

  private getServerUrl(): string {
    return this.database.getSetting<string>(
      SETTING_SERVER_URL,
      DEFAULT_ACCOUNT_SERVER_URL,
    );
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

  private async getCredentials(): Promise<{
    token: string;
    vaultKey: Uint8Array;
  } | null> {
    const [token, vaultKeyB64] = await Promise.all([
      this.secrets.get(KEYCHAIN_SESSION_TOKEN),
      this.secrets.get(KEYCHAIN_VAULT_KEY),
    ]);
    if (!token || !vaultKeyB64) return null;
    try {
      const vaultKey = base64UrlToBytes(vaultKeyB64);
      if (vaultKey.length !== 32) return null;
      return { token, vaultKey };
    } catch {
      return null;
    }
  }

  private async clearLocalSession(): Promise<void> {
    await Promise.all([
      this.secrets.delete(KEYCHAIN_SESSION_TOKEN),
      this.secrets.delete(KEYCHAIN_VAULT_KEY),
    ]);
    this.database.deleteSetting(SETTING_EMAIL);
    this.database.deleteSetting(SETTING_USER_ID);
    this.database.deleteSetting(SETTING_SESSION_ID);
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
    const creds = await this.getCredentials();
    const email = this.database.getSetting<string | null>(SETTING_EMAIL, null);
    const userId = this.database.getSetting<string | null>(SETTING_USER_ID, null);
    const sessionId = this.database.getSetting<string | null>(
      SETTING_SESSION_ID,
      null,
    );
    const signedIn = Boolean(creds && email && userId);

    if (signedIn && creds && options.refreshRemote) {
      try {
        const me = await this.apiRequest<MeResponse>(
          "GET",
          "/v1/auth/me",
          undefined,
          creds.token,
        );
        this.cachedSessions = me.sessions;
        if (me.config) {
          this.database.setSetting(
            SETTING_LAST_SYNCED_BY,
            me.config.updatedByDevice || null,
          );
        }
        this.lastError = null;
      } catch (error) {
        if (isUnauthorizedError(error)) {
          await this.clearLocalSession();
          this.lastError = "Session expired. Please sign in again.";
          return this.buildStatusObject(false, null, null, null);
        }
        this.lastError =
          error instanceof Error ? error.message : "Failed to reach sync server.";
      }
    }

    return this.buildStatusObject(signedIn, email, userId, sessionId);
  }

  private buildStatusObject(
    signedIn: boolean,
    email: string | null,
    userId: string | null,
    sessionId: string | null,
  ): AccountStatus {
    return {
      signedIn,
      email: signedIn ? email : null,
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

  async register(input: {
    email: string;
    password: string;
    serverUrl?: string;
    deviceName?: string;
  }): Promise<AccountStatus> {
    const serverUrl = normalizeServerUrl(input.serverUrl ?? this.getServerUrl());
    const email = input.email.trim().toLowerCase();
    const password = input.password;
    const deviceName = (input.deviceName ?? "").trim() || this.getDeviceName();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("Please enter a valid email address.");
    }
    if (password.length < 8) {
      throw new Error("Password must be at least 8 characters.");
    }

    const vaultKey = generateVaultKey();
    const { kdfSalt, wrappedVaultKey } = await wrapVaultKey(vaultKey, password);

    this.database.setSetting(SETTING_SERVER_URL, serverUrl);
    this.database.setSetting(SETTING_DEVICE_NAME, deviceName);

    const response = await this.apiRequest<AuthResponse>(
      "POST",
      "/v1/auth/register",
      {
        email,
        password,
        deviceName,
        kdfSalt,
        wrappedVaultKey,
      },
    );

    await this.persistSession(response, vaultKey);
    this.lastError = null;
    await this.syncNow();
    return this.getStatus({ refreshRemote: true });
  }

  async login(input: {
    email: string;
    password: string;
    serverUrl?: string;
    deviceName?: string;
  }): Promise<AccountStatus> {
    const serverUrl = normalizeServerUrl(input.serverUrl ?? this.getServerUrl());
    const email = input.email.trim().toLowerCase();
    const password = input.password;
    const deviceName = (input.deviceName ?? "").trim() || this.getDeviceName();

    if (!email || !password) {
      throw new Error("Please enter your email and password.");
    }

    this.database.setSetting(SETTING_SERVER_URL, serverUrl);
    this.database.setSetting(SETTING_DEVICE_NAME, deviceName);

    const response = await this.apiRequest<AuthResponse>("POST", "/v1/auth/login", {
      email,
      password,
      deviceName,
    });

    const vaultKey = await unwrapVaultKey(
      response.vault.wrappedVaultKey,
      password,
      response.vault.kdfSalt,
    );

    await this.persistSession(response, vaultKey);
    this.lastError = null;
    await this.syncNow();
    return this.getStatus({ refreshRemote: true });
  }

  private async persistSession(
    response: AuthResponse,
    vaultKey: Uint8Array,
  ): Promise<void> {
    await Promise.all([
      this.secrets.set(KEYCHAIN_SESSION_TOKEN, response.token),
      this.secrets.set(KEYCHAIN_VAULT_KEY, bytesToBase64Url(vaultKey)),
    ]);
    this.database.setSetting(SETTING_EMAIL, response.user.email);
    this.database.setSetting(SETTING_USER_ID, response.user.id);
    this.database.setSetting(SETTING_SESSION_ID, response.sessionId);
    this.database.setSetting(SETTING_REVISION, 0);
    this.database.deleteSetting(SETTING_LAST_HASH);
  }

  async logout(): Promise<AccountStatus> {
    this.cancelScheduledSync();
    const creds = await this.getCredentials();
    if (creds) {
      try {
        await this.apiRequest("POST", "/v1/auth/logout", {}, creds.token);
      } catch {
        // Always sign out locally even if the network is unreachable.
      }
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
    if (status.signedIn && input.includeSecrets !== undefined && status.autoSync) {
      this.scheduleAutoSync();
    }
    return status;
  }

  async changePassword(input: {
    currentPassword: string;
    newPassword: string;
    revokeOtherSessions?: boolean;
  }): Promise<AccountStatus> {
    const creds = await this.getCredentials();
    if (!creds) throw new Error("You are not signed in.");
    if (input.newPassword.length < 8) {
      throw new Error("New password must be at least 8 characters.");
    }
    const { kdfSalt, wrappedVaultKey } = await wrapVaultKey(
      creds.vaultKey,
      input.newPassword,
    );
    await this.apiRequest(
      "POST",
      "/v1/auth/password",
      {
        currentPassword: input.currentPassword,
        newPassword: input.newPassword,
        kdfSalt,
        wrappedVaultKey,
        revokeOtherSessions: input.revokeOtherSessions !== false,
      },
      creds.token,
    );
    return this.getStatus({ refreshRemote: true });
  }

  async revokeSession(sessionId: string): Promise<AccountStatus> {
    const creds = await this.getCredentials();
    if (!creds) throw new Error("You are not signed in.");
    const currentSessionId = this.database.getSetting<string | null>(
      SETTING_SESSION_ID,
      null,
    );
    await this.apiRequest(
      "DELETE",
      `/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
      undefined,
      creds.token,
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
    if (this.disposed) return;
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
    if (this.disposed || !this.getAutoSync()) return;
    if (!this.database.getSetting<string | null>(SETTING_EMAIL, null)) return;
    void this.syncNow().catch(() => {});
  }

  dispose(): void {
    this.disposed = true;
    this.cancelScheduledSync();
  }

  async syncNow(): Promise<AccountSyncResult> {
    if (this.inFlightSync) return this.inFlightSync;
    const promise = this.runSync().finally(() => {
      if (this.inFlightSync === promise) this.inFlightSync = null;
    });
    this.inFlightSync = promise;
    return promise;
  }

  private async runSync(): Promise<AccountSyncResult> {
    this.cancelScheduledSync();
    const creds = await this.getCredentials();
    if (!creds) {
      throw new Error("Sign in to sync your configuration.");
    }

    this.syncing = true;
    this.lastError = null;
    this.emitStatus();

    try {
      const localRevision = this.getRevision();
      const remoteResp = await this.apiRequest<GetConfigResponse>(
        "GET",
        localRevision > 0
          ? `/v1/sync/config?sinceRevision=${localRevision}`
          : "/v1/sync/config",
        undefined,
        creds.token,
      );

      let activeRevision = remoteResp.revision;
      let remotePayload: SyncedConfigPayload | null = null;
      let remoteHash: string | null = null;
      let pulled = false;
      let merged = false;

      if (remoteResp.snapshot) {
        remotePayload = await decryptJsonPayload<SyncedConfigPayload>(
          creds.vaultKey,
          remoteResp.snapshot.ciphertext,
          remoteResp.snapshot.iv,
        );
        remoteHash = hashSyncedPayload(remotePayload);
      }

      let localPayload = await this.exportLocalPayload();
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
          // Remote and local already match byte-for-byte in content.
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
        remoteResp.snapshot?.updatedByDevice ??
        remoteResp.updatedByDevice ??
        this.getDeviceName();

      const needsPush =
        activeRevision === 0 ||
        (remotePayload ? candidateHash !== remoteHash : candidateHash !== lastKnownHash);

      if (needsPush) {
        let baseRevision = activeRevision;
        for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt += 1) {
          const encrypted = await encryptJsonPayload(creds.vaultKey, candidate);
          const putResp = await this.rawApiRequest(
            "PUT",
            "/v1/sync/config",
            {
              baseRevision,
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              sha256: encrypted.sha256,
              deviceName: this.getDeviceName(),
            },
            creds.token,
          );

          if (putResp.ok) {
            const body = (await putResp.json()) as PutConfigResponse;
            activeRevision = body.revision;
            syncedByDevice = body.updatedByDevice || this.getDeviceName();
            pushed = true;
            break;
          }

          if (putResp.status === 409) {
            const conflict = (await putResp.json().catch(() => ({}))) as {
              revision?: number;
              snapshot?: RemoteSnapshot | null;
            };
            if (!conflict.snapshot) {
              throw new Error("Sync conflict occurred; please try again.");
            }
            const latestRemote = await decryptJsonPayload<SyncedConfigPayload>(
              creds.vaultKey,
              conflict.snapshot.ciphertext,
              conflict.snapshot.iv,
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
            baseRevision = conflict.snapshot.revision;
            if (candidateHash === hashSyncedPayload(latestRemote)) {
              activeRevision = baseRevision;
              syncedByDevice = conflict.snapshot.updatedByDevice;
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

      const result: AccountSyncResult = {
        revision: activeRevision,
        pushed,
        pulled,
        merged,
        syncedAt,
        summary: this.computeSummary(),
      };
      return result;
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
  let message = `Sync server error (${response.status}).`;
  try {
    const data = (await response.json()) as { error?: string };
    if (typeof data?.error === "string" && data.error.trim()) {
      message = data.error.trim();
    }
  } catch {
    // Keep default status message.
  }
  throw new ApiHttpError(response.status, message);
}
