import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpConfigs, saveMcpConfigs } from "../src/bun/mcp/config";
import { KipDatabase } from "../src/bun/storage/db";
import { resolveAccountBuildConfig } from "../scripts/account-build-config";
import {
  AccountSyncService,
  DEFAULT_ACCOUNT_SERVER_URL,
  decryptJsonPayload,
  deriveAppKey,
  deriveRecoveryKeys,
  encryptJsonPayload,
  formatRecoveryKey,
  generateVaultKey,
  parseRecoveryKey,
  unsealMvkFromPeer,
  unwrapMvkWithRecoveryKey,
  type SecretStore,
} from "../src/bun/sync/account-sync";

const TEST_ACCOUNT_SERVER_URL = "https://id.example.com";

const TEXT_ENCODER = new TextEncoder();

function toBytes(str: string): Uint8Array<ArrayBuffer> {
  const encoded = TEXT_ENCODER.encode(str);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

function bytesToB64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function b64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const src = new Uint8Array(Buffer.from(input, "base64url"));
  const out = new Uint8Array(new ArrayBuffer(src.byteLength));
  out.set(src);
  return out;
}

async function hkdf(
  ikm: Uint8Array,
  salt: string,
  info: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(ikm),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: toBytes(salt), info: toBytes(info) },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
}

async function wrapMvkWithRecoverySecret(
  mvk: Uint8Array,
  recoverySecret: Uint8Array,
): Promise<string> {
  const { wrapKey } = await deriveRecoveryKeys(recoverySecret);
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const key = await crypto.subtle.importKey(
    "raw",
    wrapKey,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: toBytes("mvk-wrap:v1:recovery"),
      },
      key,
      new Uint8Array(mvk),
    ),
  );
  return `v1:${bytesToB64Url(iv)}:${bytesToB64Url(ct)}`;
}

async function sealMvkForPeer(
  mvk: Uint8Array,
  peerPubB64Url: string,
  context: string,
): Promise<{ v: 1; epk: string; iv: string; ct: string }> {
  const peerPub = await crypto.subtle.importKey(
    "raw",
    b64UrlToBytes(peerPubB64Url),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: peerPub },
      ephemeral.privateKey,
      256,
    ),
  );
  const wrapKey = await hkdf(
    shared,
    "songjian.id.ecdh.v1",
    `songjian.id.handoff.v1:${context}`,
  );
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const aesKey = await crypto.subtle.importKey(
    "raw",
    wrapKey,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: toBytes(`handoff:v1:${context}`),
      },
      aesKey,
      new Uint8Array(mvk),
    ),
  );
  const epk = bytesToB64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey)),
  );
  return { v: 1, epk, iv: bytesToB64Url(iv), ct: bytesToB64Url(ct) };
}

/**
 * Self-contained Account Protocol v1 mock server.
 */
interface MockAccountServer {
  email: string;
  mvk: Uint8Array<ArrayBuffer>;
  recoveryKey: string;
  fetchImpl: typeof fetch;
  approveOAuthUrl: (
    authUrl: string,
    opts?: { includeVaultKey?: boolean },
  ) => Promise<void>;
  approveDeviceCode: (
    userCode: string,
    opts?: { deny?: boolean; includeVaultKey?: boolean },
  ) => Promise<void>;
  expireAllAccessTokens: () => void;
  getStoredConfig: () => {
    revision: number;
    ciphertext: string;
    iv: string;
    contentHash: string;
    summary: Record<string, unknown>;
    updatedAt: number;
    updatedByDevice: string;
  } | null;
}

async function createMockAccountServer(
  nowFn: () => number,
): Promise<MockAccountServer> {
  const email = "owner@example.com";
  const userId = "usr_owner_1";
  const mvk = generateVaultKey();
  const recoverySecret = new Uint8Array(new ArrayBuffer(20));
  crypto.getRandomValues(recoverySecret);
  const recoveryKey = formatRecoveryKey(recoverySecret);
  const { authVerifier } = await deriveRecoveryKeys(recoverySecret);
  const recoveryWrappedMvk = await wrapMvkWithRecoverySecret(
    mvk,
    recoverySecret,
  );

  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${++seq}`;

  interface SessionRecord {
    id: string;
    appId: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    appVersion: string;
    accessToken: string;
    accessTokenExpiresAt: number;
    refreshToken: string;
    createdAt: number;
    lastSeenAt: number;
    revoked: boolean;
  }

  interface OAuthCodeRecord {
    code: string;
    appId: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    appVersion: string;
    redirectUri: string;
    codeChallenge: string;
    sealedVaultKey: { v: 1; epk: string; iv: string; ct: string } | null;
    used: boolean;
  }

  interface DeviceFlowRecord {
    deviceCode: string;
    userCode: string;
    appId: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    appVersion: string;
    ecdhPub: string;
    status: "pending" | "approved" | "denied" | "consumed";
    sealedVaultKey: { v: 1; epk: string; iv: string; ct: string } | null;
    expiresAt: number;
  }

  const sessions = new Map<string, SessionRecord>();
  const oauthCodes = new Map<string, OAuthCodeRecord>();
  const deviceFlows = new Map<string, DeviceFlowRecord>();

  let storedConfig: {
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
  } | null = null;

  const userDto = {
    id: userId,
    email,
    displayName: "Owner",
    isOwner: true,
    plan: "owner",
    prfSalt: "salt_demo",
    createdAt: nowFn(),
  };

  const vaultWraps = [
    {
      id: "wrap_rec_1",
      kind: "recovery_key",
      refId: "default",
      wrappedMvk: recoveryWrappedMvk,
      kdfParams: { scheme: "hkdf-sha256" },
      updatedAt: nowFn(),
    },
  ];

  function createSession(meta: {
    appId: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    appVersion: string;
  }): SessionRecord {
    const now = nowFn();
    const rec: SessionRecord = {
      id: nextId("ses"),
      appId: meta.appId,
      deviceId: meta.deviceId,
      deviceName: meta.deviceName,
      platform: meta.platform,
      appVersion: meta.appVersion,
      accessToken: nextId("at"),
      accessTokenExpiresAt: now + 15 * 60 * 1000,
      refreshToken: nextId("rt"),
      createdAt: now,
      lastSeenAt: now,
      revoked: false,
    };
    sessions.set(rec.id, rec);
    return rec;
  }

  function findByAccessToken(req: Request): SessionRecord | null {
    const auth = req.headers.get("authorization") ?? "";
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1]) return null;
    const token = match[1].trim();
    const now = nowFn();
    for (const s of sessions.values()) {
      if (!s.revoked && s.accessToken === token && s.accessTokenExpiresAt > now) {
        s.lastSeenAt = now;
        return s;
      }
    }
    return null;
  }

  function jsonResp(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function sessionToDto(s: SessionRecord, currentId?: string) {
    return {
      id: s.id,
      appId: s.appId,
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      platform: s.platform,
      appVersion: s.appVersion,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      isCurrent: currentId ? s.id === currentId : false,
    };
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "POST" && path === "/v1/oauth/token") {
      const body = (await req.json()) as {
        code: string;
        codeVerifier: string;
        redirectUri: string;
      };
      const rec = oauthCodes.get(body.code);
      if (!rec || rec.used || rec.redirectUri !== body.redirectUri) {
        return jsonResp({ error: "invalid_grant", message: "Invalid code." }, 400);
      }
      const computed = createHash("sha256")
        .update(body.codeVerifier)
        .digest("base64url");
      if (computed !== rec.codeChallenge) {
        return jsonResp({ error: "invalid_grant", message: "PKCE mismatch." }, 400);
      }
      rec.used = true;
      const ses = createSession(rec);
      return jsonResp({
        accessToken: ses.accessToken,
        accessTokenExpiresAt: ses.accessTokenExpiresAt,
        refreshToken: ses.refreshToken,
        user: userDto,
        session: sessionToDto(ses, ses.id),
        sealedVaultKey: rec.sealedVaultKey,
      });
    }

    if (method === "POST" && path === "/v1/device/start") {
      const body = (await req.json()) as {
        appId: string;
        deviceId: string;
        deviceName: string;
        platform: string;
        appVersion?: string;
        ecdhPub: string;
      };
      const deviceCode = nextId("dc");
      const userCode = `KIP${seq}-ABCD`;
      const expiresAt = nowFn() + 5 * 60 * 1000;
      const rec: DeviceFlowRecord = {
        deviceCode,
        userCode,
        appId: body.appId,
        deviceId: body.deviceId,
        deviceName: body.deviceName,
        platform: body.platform,
        appVersion: body.appVersion ?? "",
        ecdhPub: body.ecdhPub,
        status: "pending",
        sealedVaultKey: null,
        expiresAt,
      };
      deviceFlows.set(deviceCode, rec);
      return jsonResp({
        deviceCode,
        userCode,
        verificationUri: `${url.origin}/device`,
        verificationUriComplete: `${url.origin}/device?code=${userCode}`,
        qrSvg: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'></svg>",
        expiresAt,
        interval: 1,
      });
    }

    if (method === "POST" && path === "/v1/device/poll") {
      const body = (await req.json()) as { deviceCode: string };
      const rec = deviceFlows.get(body.deviceCode);
      if (!rec || rec.expiresAt < nowFn() || rec.status === "consumed") {
        return jsonResp({ error: "expired", message: "Code expired." }, 410);
      }
      if (rec.status === "pending") {
        return jsonResp({ status: "pending" }, 202);
      }
      if (rec.status === "denied") {
        return jsonResp({ error: "denied", message: "Denied." }, 403);
      }
      rec.status = "consumed";
      const ses = createSession(rec);
      return jsonResp({
        status: "approved",
        accessToken: ses.accessToken,
        accessTokenExpiresAt: ses.accessTokenExpiresAt,
        refreshToken: ses.refreshToken,
        user: userDto,
        session: sessionToDto(ses, ses.id),
        sealedVaultKey: rec.sealedVaultKey,
      });
    }

    if (method === "POST" && path === "/v1/auth/recovery/login") {
      const body = (await req.json()) as {
        email: string;
        authVerifier: string;
        appId?: string;
        deviceId?: string;
        deviceName?: string;
        platform?: string;
        appVersion?: string;
      };
      if (
        body.email.toLowerCase() !== email ||
        body.authVerifier !== authVerifier
      ) {
        return jsonResp(
          { error: "invalid_recovery_key", message: "Invalid recovery key." },
          401,
        );
      }
      const ses = createSession({
        appId: body.appId ?? "kip",
        deviceId: body.deviceId ?? "dev",
        deviceName: body.deviceName ?? "Recovery Device",
        platform: body.platform ?? "macos",
        appVersion: body.appVersion ?? "",
      });
      return jsonResp({
        accessToken: ses.accessToken,
        accessTokenExpiresAt: ses.accessTokenExpiresAt,
        refreshToken: ses.refreshToken,
        user: userDto,
        session: sessionToDto(ses, ses.id),
        vaultWraps,
      });
    }

    if (method === "POST" && path === "/v1/auth/token/refresh") {
      const body = (await req.json()) as { refreshToken: string };
      const ses = [...sessions.values()].find(
        (s) => !s.revoked && s.refreshToken === body.refreshToken,
      );
      if (!ses) {
        return jsonResp(
          { error: "invalid_refresh_token", message: "Session revoked." },
          401,
        );
      }
      // Rotate both access and refresh tokens
      ses.accessToken = nextId("at");
      ses.refreshToken = nextId("rt");
      ses.accessTokenExpiresAt = nowFn() + 15 * 60 * 1000;
      ses.lastSeenAt = nowFn();
      return jsonResp({
        accessToken: ses.accessToken,
        accessTokenExpiresAt: ses.accessTokenExpiresAt,
        refreshToken: ses.refreshToken,
        user: userDto,
        session: sessionToDto(ses, ses.id),
      });
    }

    // Authenticated endpoints below
    const ses = findByAccessToken(req);
    if (!ses) {
      return jsonResp({ error: "unauthorized", message: "Unauthorized." }, 401);
    }

    if (method === "GET" && path === "/v1/auth/me") {
      const activeSessions = [...sessions.values()]
        .filter((s) => !s.revoked)
        .map((s) => sessionToDto(s, ses.id));
      return jsonResp({
        user: userDto,
        currentSessionId: ses.id,
        currentAppId: ses.appId,
        sessions: activeSessions,
        apps: storedConfig
          ? [
              {
                appId: storedConfig.appId,
                namespace: storedConfig.namespace,
                revision: storedConfig.revision,
                sizeBytes: storedConfig.sizeBytes,
                summary: storedConfig.summary,
                updatedAt: storedConfig.updatedAt,
                updatedByDevice: storedConfig.updatedByDevice,
              },
            ]
          : [],
        vaultWraps,
      });
    }

    if (method === "GET" && path === "/v1/vault/wraps") {
      return jsonResp({ vaultWraps });
    }

    if (method === "POST" && path === "/v1/auth/logout") {
      ses.revoked = true;
      return jsonResp({ ok: true });
    }

    const delSes = path.match(/^\/v1\/sessions\/([^/]+)$/);
    if (method === "DELETE" && delSes?.[1]) {
      const target = sessions.get(decodeURIComponent(delSes[1]));
      if (target) target.revoked = true;
      return jsonResp({ ok: true });
    }

    if (path === "/v1/apps/kip/config/default" && method === "GET") {
      if (!storedConfig) {
        return jsonResp({ revision: 0, unchanged: false, snapshot: null });
      }
      const since = url.searchParams.get("sinceRevision");
      if (since !== null && Number(since) === storedConfig.revision) {
        return jsonResp({
          revision: storedConfig.revision,
          unchanged: true,
          updatedAt: storedConfig.updatedAt,
          snapshot: null,
        });
      }
      return jsonResp({
        revision: storedConfig.revision,
        unchanged: false,
        snapshot: storedConfig,
      });
    }

    if (path === "/v1/apps/kip/config/default" && method === "PUT") {
      const body = (await req.json()) as {
        baseRevision: number;
        ciphertext: string;
        iv: string;
        contentHash: string;
        summary?: Record<string, unknown>;
        deviceName?: string;
      };
      const currentRev = storedConfig?.revision ?? 0;
      if (body.baseRevision !== currentRev) {
        return jsonResp(
          {
            error: "revision_conflict",
            revision: currentRev,
            latest: storedConfig,
          },
          409,
        );
      }
      if (storedConfig && storedConfig.contentHash === body.contentHash) {
        return jsonResp({
          ok: true,
          revision: storedConfig.revision,
          unchanged: true,
          updatedAt: storedConfig.updatedAt,
        });
      }
      const nextRev = currentRev + 1;
      storedConfig = {
        appId: "kip",
        namespace: "default",
        revision: nextRev,
        ciphertext: body.ciphertext,
        iv: body.iv,
        contentHash: body.contentHash,
        summary: body.summary ?? {},
        sizeBytes: body.ciphertext.length,
        updatedAt: nowFn(),
        updatedByDevice: body.deviceName ?? ses.deviceName,
      };
      return jsonResp({
        ok: true,
        revision: nextRev,
        unchanged: false,
        updatedAt: storedConfig.updatedAt,
      });
    }

    return jsonResp({ error: "not_found", message: `Unknown route ${path}` }, 404);
  }) as typeof fetch;

  return {
    email,
    mvk,
    recoveryKey,
    fetchImpl,
    async approveOAuthUrl(authUrl, opts) {
      const parsed = new URL(authUrl);
      const redirectUri = parsed.searchParams.get("redirect_uri")!;
      const state = parsed.searchParams.get("state")!;
      const codeChallenge = parsed.searchParams.get("code_challenge")!;
      const ecdhPub = parsed.searchParams.get("ecdh_pub")!;
      const includeVaultKey = opts?.includeVaultKey ?? true;
      const sealedVaultKey = includeVaultKey
        ? await sealMvkForPeer(mvk, ecdhPub, `oauth:${codeChallenge}`)
        : null;
      const code = nextId("oauth_code");
      oauthCodes.set(code, {
        code,
        appId: parsed.searchParams.get("app_id") ?? "kip",
        deviceId: parsed.searchParams.get("device_id") ?? "dev",
        deviceName: parsed.searchParams.get("device_name") ?? "Mac",
        platform: parsed.searchParams.get("platform") ?? "macos",
        appVersion: parsed.searchParams.get("app_version") ?? "",
        redirectUri,
        codeChallenge,
        sealedVaultKey,
        used: false,
      });
      const cb = new URL(redirectUri);
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", state);
      const resp = await fetch(cb.toString());
      expect(resp.ok).toBe(true);
    },
    async approveDeviceCode(userCode, opts) {
      const normalized = userCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
      const rec = [...deviceFlows.values()].find(
        (d) =>
          d.userCode.toUpperCase().replace(/[^A-Z0-9]/g, "") === normalized,
      );
      if (!rec) throw new Error(`Device flow ${userCode} not found`);
      if (opts?.deny) {
        rec.status = "denied";
        return;
      }
      const includeVaultKey = opts?.includeVaultKey ?? true;
      rec.sealedVaultKey = includeVaultKey
        ? await sealMvkForPeer(mvk, rec.ecdhPub, `device:${normalized}`)
        : null;
      rec.status = "approved";
    },
    expireAllAccessTokens() {
      for (const s of sessions.values()) {
        s.accessTokenExpiresAt = nowFn() - 1_000;
      }
    },
    getStoredConfig: () => storedConfig,
  };
}

function createMemorySecretStore(): {
  store: SecretStore;
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    map,
    store: {
      get: async (key) => map.get(key) ?? null,
      set: async (key, value) => {
        map.set(key, value);
      },
      delete: async (key) => {
        map.delete(key);
      },
    },
  };
}

interface DeviceFixture {
  dir: string;
  database: KipDatabase;
  secrets: Map<string, string>;
  service: AccountSyncService;
  openedUrls: string[];
  appliedCount: () => number;
  cleanup: () => void;
}

function createDevice(
  name: string,
  fetchImpl: typeof fetch,
  nowFn: () => number,
  onOpenExternal?: (url: string) => void,
): DeviceFixture {
  const dir = mkdtempSync(join(tmpdir(), `kip-acct-${name}-`));
  const database = new KipDatabase(join(dir, "kip.sqlite"));
  const { store, map } = createMemorySecretStore();
  const openedUrls: string[] = [];
  let applied = 0;
  const service = new AccountSyncService({
    database,
    dataDir: dir,
    defaultServerUrl: TEST_ACCOUNT_SERVER_URL,
    secretStore: store,
    fetchImpl,
    openExternal: (url) => {
      openedUrls.push(url);
      onOpenExternal?.(url);
      return true;
    },
    appVersion: "0.3.2-test",
    now: nowFn,
    debounceMs: 60_000,
    hooks: {
      onConfigApplied: () => {
        applied += 1;
      },
    },
  });
  return {
    dir,
    database,
    secrets: map,
    service,
    openedUrls,
    appliedCount: () => applied,
    cleanup: () => {
      service.dispose();
      database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Account Protocol v1 crypto in Kip", () => {
  test("recovery key format/parse and MVK wrap/unwrap reject wrong key", async () => {
    const mvk = generateVaultKey();
    const secret = new Uint8Array(new ArrayBuffer(20));
    crypto.getRandomValues(secret);
    const formatted = formatRecoveryKey(secret);
    expect(formatted.startsWith("SJ-")).toBe(true);

    const parsed = parseRecoveryKey(formatted.toLowerCase());
    expect(Buffer.from(parsed).equals(Buffer.from(secret))).toBe(true);

    const wrapped = await wrapMvkWithRecoverySecret(mvk, secret);
    const unwrapped = await unwrapMvkWithRecoveryKey(wrapped, parsed);
    expect(Buffer.from(unwrapped).equals(Buffer.from(mvk))).toBe(true);

    const wrong = new Uint8Array(new ArrayBuffer(20));
    crypto.getRandomValues(wrong);
    await expect(unwrapMvkWithRecoveryKey(wrapped, wrong)).rejects.toThrow();
  });

  test("HKDF AppKey derivation and revision-bound AES-256-GCM AAD", async () => {
    const mvk = generateVaultKey();
    const kipKey = await deriveAppKey(mvk, "kip");
    const otherKey = await deriveAppKey(mvk, "moyu");
    expect(Buffer.from(kipKey).equals(Buffer.from(otherKey))).toBe(false);

    const secret = { apiKey: "sk-live-secret-12345", nested: { ok: true } };
    const encrypted = await encryptJsonPayload(mvk, secret, 7);
    expect(encrypted.ciphertext).not.toContain("sk-live-secret-12345");

    const decrypted = await decryptJsonPayload<typeof secret>(
      mvk,
      encrypted.ciphertext,
      encrypted.iv,
      7,
    );
    expect(decrypted).toEqual(secret);

    // Wrong revision AAD must fail authentication
    await expect(
      decryptJsonPayload(mvk, encrypted.ciphertext, encrypted.iv, 8),
    ).rejects.toThrow();
  });

  test("ECDH P-256 MVK handoff rejects mismatched context", async () => {
    const mvk = generateVaultKey();
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const pubB64 = bytesToB64Url(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    );
    const sealed = await sealMvkForPeer(mvk, pubB64, "device:KIP1ABCD");
    const unsealed = await unsealMvkFromPeer(
      sealed,
      pair.privateKey,
      "device:KIP1ABCD",
    );
    expect(Buffer.from(unsealed).equals(Buffer.from(mvk))).toBe(true);

    await expect(
      unsealMvkFromPeer(sealed, pair.privateKey, "device:WRONG"),
    ).rejects.toThrow();
  });
});

describe("Account cross-device config sync", () => {
  test("Browser PKCE SSO, Device Code Flow, LWW merge, rotating refresh, revocation, and Recovery Key login", async () => {
    let clock = 1_760_000_000_000;
    const tick = (deltaMs = 1_000) => {
      clock += deltaMs;
      return clock;
    };

    const server = await createMockAccountServer(() => clock);
    const devA = createDevice("mac-a", server.fetchImpl, () => clock, (url) => {
      void server.approveOAuthUrl(url);
    });
    const devB = createDevice("win-b", server.fetchImpl, () => clock);
    const devC = createDevice("mac-c", server.fetchImpl, () => clock);

    try {
      // Unconfigured build defaults to empty URL (open-source default)
      expect(DEFAULT_ACCOUNT_SERVER_URL).toBe("");
      const preStatus = await devA.service.getStatus();
      expect(preStatus.serverUrl).toBe(TEST_ACCOUNT_SERVER_URL);

      // 1. Seed Device A with rich Kip configuration
      devA.database.setSetting("theme", "dark");
      devA.database.setSetting("approvalPolicy", "strict");
      devA.database.setSetting("defaultThinkingLevel", "high");
      devA.service.recordMutation({ type: "preferences" });

      devA.database.saveProvider({
        id: "anthropic-custom",
        displayName: "Anthropic Direct",
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        models: [
          {
            id: "claude-sonnet-4-6",
            displayName: "Claude Sonnet 4.6",
            contextWindow: 200_000,
            maxOutputTokens: 16_384,
            supportsVision: true,
            supportsReasoning: true,
          },
        ],
      });
      devA.secrets.set("anthropic-custom", "sk-ant-super-secret");
      devA.service.recordMutation({ type: "provider", id: "anthropic-custom" });

      saveMcpConfigs(
        [
          {
            id: "mcp-github",
            name: "GitHub MCP",
            transport: "http",
            enabled: true,
            url: "https://mcp.example.com",
            headers: { Authorization: "Bearer gh-secret-token" },
          },
        ],
        devA.dir,
      );
      devA.service.recordMutation({ type: "mcp", id: "mcp-github" });

      const skillDir = join(devA.dir, "skills", "custom-review");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: custom-review\n---\nAlways check edge cases.\n",
        "utf8",
      );
      devA.service.recordMutation({ type: "userSkill", slug: "custom-review" });

      // Device A signs in via Browser PKCE SSO + ECDH MVK handoff
      const statusA = await devA.service.startBrowserSignIn({
        deviceName: "MacBook Pro",
      });
      expect(statusA.signedIn).toBe(true);
      expect(statusA.vaultUnlocked).toBe(true);
      expect(statusA.email).toBe(server.email);
      expect(statusA.revision).toBe(1);
      expect(devA.openedUrls[0]).toContain("/authorize?");

      // Server ciphertext must never expose plaintext secrets
      const stored1 = server.getStoredConfig();
      expect(stored1).not.toBeNull();
      expect(stored1!.ciphertext).not.toContain("sk-ant-super-secret");
      expect(stored1!.ciphertext).not.toContain("gh-secret-token");

      // 2. Device B (Windows without Passkey) signs in via Device Code Flow (QR / Code)
      const challenge = await devB.service.startDeviceSignIn({
        deviceName: "Windows Desktop",
      });
      expect(challenge.qrSvg).toContain("<svg");
      expect(challenge.userCode).toContain("-");

      const pendingPoll = await devB.service.pollDeviceSignIn(
        challenge.deviceCode,
      );
      expect(pendingPoll.status).toBe("pending");

      await server.approveDeviceCode(challenge.userCode);
      const approvedPoll = await devB.service.pollDeviceSignIn(
        challenge.deviceCode,
      );
      expect(approvedPoll.status).toBe("approved");
      expect(approvedPoll.account?.signedIn).toBe(true);
      expect(approvedPoll.account?.vaultUnlocked).toBe(true);
      expect(approvedPoll.account?.revision).toBe(1);

      expect(devB.database.getSetting("theme", "")).toBe("dark");
      expect(devB.database.getProvider("anthropic-custom")?.displayName).toBe(
        "Anthropic Direct",
      );
      expect(devB.secrets.get("anthropic-custom")).toBe("sk-ant-super-secret");
      expect(loadMcpConfigs(devB.dir)[0]?.headers?.Authorization).toBe(
        "Bearer gh-secret-token",
      );
      expect(
        existsSync(join(devB.dir, "skills", "custom-review", "SKILL.md")),
      ).toBe(true);

      // 3. Access token expires -> Device B seamlessly refreshes rotating tokens on sync
      tick(2_000);
      devB.database.setSetting("theme", "light");
      devB.service.recordMutation({ type: "preferences" });
      devB.database.saveProvider({
        id: "gemini-custom",
        displayName: "Gemini",
        protocol: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com",
        models: [],
      });
      devB.service.recordMutation({ type: "provider", id: "gemini-custom" });

      const oldRefresh = devB.secrets.get("account.refresh-token");
      server.expireAllAccessTokens();
      const syncB2 = await devB.service.syncNow();
      expect(syncB2.revision).toBe(2);
      expect(syncB2.pushed).toBe(true);
      expect(devB.secrets.get("account.refresh-token")).not.toBe(oldRefresh);

      // 4. Device A deletes anthropic-custom + adds openai-custom concurrently -> merges to Rev #3
      tick(2_000);
      devA.database.deleteProvider("anthropic-custom");
      devA.secrets.delete("anthropic-custom");
      devA.service.recordMutation({
        type: "provider",
        id: "anthropic-custom",
        deleted: true,
      });
      devA.database.saveProvider({
        id: "openai-custom",
        displayName: "OpenAI",
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: [],
      });
      devA.secrets.set("openai-custom", "sk-openai-secret");
      devA.service.recordMutation({ type: "provider", id: "openai-custom" });

      const syncA3 = await devA.service.syncNow();
      expect(syncA3.revision).toBe(3);
      expect(syncA3.pulled).toBe(true);
      expect(syncA3.pushed).toBe(true);
      expect(devA.database.getSetting("theme", "")).toBe("light");
      expect(devA.database.getProvider("anthropic-custom")).toBeNull();
      expect(devA.database.getProvider("gemini-custom")?.displayName).toBe(
        "Gemini",
      );

      // Device B receives Rev #3 without resurrecting deleted provider
      const syncB3 = await devB.service.syncNow();
      expect(syncB3.revision).toBe(3);
      expect(devB.database.getProvider("anthropic-custom")).toBeNull();
      expect(devB.secrets.has("anthropic-custom")).toBe(false);
      expect(devB.database.getProvider("openai-custom")?.displayName).toBe(
        "OpenAI",
      );

      // 5. Device A revokes Device B's session remotely
      const statusAWithSessions = await devA.service.getStatus({
        refreshRemote: true,
      });
      const devBSession = statusAWithSessions.sessions.find((s) => !s.current);
      expect(devBSession).toBeDefined();
      const afterRevoke = await devA.service.revokeSession(devBSession!.id);
      expect(afterRevoke.sessions.length).toBe(1);

      // Device B's next sync fails cleanly and clears local session
      await expect(devB.service.syncNow()).rejects.toThrow();
      expect((await devB.service.getStatus()).signedIn).toBe(false);

      // 6. Device C signs in via break-glass Recovery Key and decrypts Rev #3
      const statusC = await devC.service.loginWithRecoveryKey({
        email: server.email,
        recoveryKey: server.recoveryKey,
        deviceName: "Mac mini",
      });
      expect(statusC.signedIn).toBe(true);
      expect(statusC.vaultUnlocked).toBe(true);
      expect(statusC.revision).toBe(3);
      expect(devC.database.getProvider("openai-custom")?.displayName).toBe(
        "OpenAI",
      );
      expect(devC.secrets.get("openai-custom")).toBe("sk-openai-secret");
      expect(
        readFileSync(
          join(devC.dir, "skills", "custom-review", "SKILL.md"),
          "utf8",
        ),
      ).toContain("Always check edge cases.");

      // 7. Logout clears tokens and vault key
      const loggedOut = await devC.service.logout();
      expect(loggedOut.signedIn).toBe(false);
      expect(devC.secrets.has("account.access-token")).toBe(false);
      expect(devC.secrets.has("account.refresh-token")).toBe(false);
      expect(devC.secrets.has("account.vault-key")).toBe(false);
    } finally {
      devA.cleanup();
      devB.cleanup();
      devC.cleanup();
    }
  });

  test("Browser SSO without PRF leaves vault locked until unlockVault(recoveryKey)", async () => {
    const clock = 1_760_050_000_000;
    const server = await createMockAccountServer(() => clock);
    const devA = createDevice("seed", server.fetchImpl, () => clock);
    const devNoPrf = createDevice(
      "noprf",
      server.fetchImpl,
      () => clock,
      (url) => {
        void server.approveOAuthUrl(url, { includeVaultKey: false });
      },
    );

    try {
      devA.database.setSetting("theme", "dark");
      devA.service.recordMutation({ type: "preferences" });
      await devA.service.loginWithRecoveryKey({
        email: server.email,
        recoveryKey: server.recoveryKey,
      });

      const lockedStatus = await devNoPrf.service.startBrowserSignIn({
        deviceName: "Firefox Linux",
      });
      expect(lockedStatus.signedIn).toBe(true);
      expect(lockedStatus.vaultUnlocked).toBe(false);
      await expect(devNoPrf.service.syncNow()).rejects.toThrow(/vault/i);

      const unlocked = await devNoPrf.service.unlockVault(server.recoveryKey);
      expect(unlocked.vaultUnlocked).toBe(true);
      expect(unlocked.revision).toBe(1);
      expect(devNoPrf.database.getSetting("theme", "")).toBe("dark");
    } finally {
      devA.cleanup();
      devNoPrf.cleanup();
    }
  });

  test("includeSecrets=false omits provider API keys and MCP headers on export", async () => {
    const clock = 1_760_100_000_000;
    const server = await createMockAccountServer(() => clock);
    const dev = createDevice("nosecrets", server.fetchImpl, () => clock);

    try {
      await dev.service.updateOptions({ includeSecrets: false });
      dev.database.saveProvider({
        id: "local-prov",
        displayName: "Local Provider",
        protocol: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [],
      });
      dev.secrets.set("local-prov", "sk-must-not-leave-device");
      saveMcpConfigs(
        [
          {
            id: "private-mcp",
            name: "Private MCP",
            transport: "http",
            enabled: true,
            url: "https://mcp.example.com",
            headers: { Authorization: "Bearer top-secret" },
          },
        ],
        dev.dir,
      );

      const exported = await dev.service.exportLocalPayload();
      expect(exported.providers["local-prov"]?.apiKey).toBeUndefined();
      expect(
        exported.mcpServers["private-mcp"]?.config?.headers,
      ).toBeUndefined();
    } finally {
      dev.cleanup();
    }
  });

  test("optimistic lock handles true 409 revision_conflict on PUT", async () => {
    let clock = 1_760_200_000_000;
    const server = await createMockAccountServer(() => clock);
    let interceptedFirstPut = false;

    const devA = createDevice("race-a", server.fetchImpl, () => clock);
    const racingFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (
        !interceptedFirstPut &&
        method === "PUT" &&
        url.endsWith("/v1/apps/kip/config/default")
      ) {
        interceptedFirstPut = true;
        clock += 2_000;
        devA.database.saveProvider({
          id: "winner-a",
          displayName: "Winner A",
          protocol: "openai-completions",
          baseUrl: "https://a.example.com",
          models: [],
        });
        devA.service.recordMutation({ type: "provider", id: "winner-a" });
        await devA.service.syncNow();
      }
      return server.fetchImpl(input, init);
    }) as typeof fetch;

    const devB = createDevice("race-b", racingFetch, () => clock);

    try {
      await devA.service.loginWithRecoveryKey({
        email: server.email,
        recoveryKey: server.recoveryKey,
        deviceName: "Race A",
      });
      await devB.service.loginWithRecoveryKey({
        email: server.email,
        recoveryKey: server.recoveryKey,
        deviceName: "Race B",
      });

      clock += 1_000;
      devB.database.saveProvider({
        id: "winner-b",
        displayName: "Winner B",
        protocol: "openai-completions",
        baseUrl: "https://b.example.com",
        models: [],
      });
      devB.service.recordMutation({ type: "provider", id: "winner-b" });

      const res = await devB.service.syncNow();
      expect(interceptedFirstPut).toBe(true);
      expect(res.revision).toBe(3);
      expect(res.merged).toBe(true);
      expect(devB.database.getProvider("winner-a")?.displayName).toBe(
        "Winner A",
      );
      expect(devB.database.getProvider("winner-b")?.displayName).toBe(
        "Winner B",
      );
    } finally {
      devA.cleanup();
      devB.cleanup();
    }
  });
});

describe("Compile-time account feature gate", () => {
  test("resolveAccountBuildConfig follows KIP_ACCOUNT_URL > ACCOUNT_URL > config file and defaults off", () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "kip-acct-cfg-"));
    try {
      // 1. No env and no config file -> disabled (open-source default)
      expect(
        resolveAccountBuildConfig({ env: {}, homeDir: tmpHome }),
      ).toEqual({ enabled: false, serverUrl: "", source: "disabled" });

      // 2. Local ~/.config/account/url enables account feature (comments ignored, trailing slash stripped)
      const cfgDir = join(tmpHome, ".config", "account");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        join(cfgDir, "url"),
        "# personal account endpoint\nhttps://id.example.com/\n",
        "utf8",
      );
      expect(
        resolveAccountBuildConfig({ env: {}, homeDir: tmpHome }),
      ).toEqual({
        enabled: true,
        serverUrl: "https://id.example.com",
        source: "config_file",
      });

      // 3. CI ignores local ~/.config/account/url so public releases stay pure open-source
      expect(
        resolveAccountBuildConfig({ env: { CI: "true" }, homeDir: tmpHome }),
      ).toEqual({ enabled: false, serverUrl: "", source: "disabled" });

      // 4. Explicit opt-out overrides local config file
      expect(
        resolveAccountBuildConfig({
          env: { ACCOUNT_URL: "off" },
          homeDir: tmpHome,
        }),
      ).toEqual({ enabled: false, serverUrl: "", source: "disabled" });

      // 5. ACCOUNT_URL overrides config file; KIP_ACCOUNT_URL overrides ACCOUNT_URL
      expect(
        resolveAccountBuildConfig({
          env: { ACCOUNT_URL: "https://global.example.com/" },
          homeDir: tmpHome,
        }),
      ).toEqual({
        enabled: true,
        serverUrl: "https://global.example.com",
        source: "ACCOUNT_URL",
      });
      expect(
        resolveAccountBuildConfig({
          env: {
            ACCOUNT_URL: "https://global.example.com",
            KIP_ACCOUNT_URL: "https://kip-only.example.com/",
          },
          homeDir: tmpHome,
        }),
      ).toEqual({
        enabled: true,
        serverUrl: "https://kip-only.example.com",
        source: "KIP_ACCOUNT_URL",
      });

      // 6. Invalid URL fails fast at build time
      expect(() =>
        resolveAccountBuildConfig({
          env: { ACCOUNT_URL: "not-a-url" },
          homeDir: tmpHome,
        }),
      ).toThrow(/Invalid ACCOUNT_URL/);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("AccountSyncService with enabled=false is inert and rejects sign-in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kip-acct-off-"));
    const database = new KipDatabase(join(dir, "kip.sqlite"));
    let fetchCalls = 0;
    const service = new AccountSyncService({
      database,
      dataDir: dir,
      enabled: false,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response("nope", { status: 500 });
      }) as unknown as typeof fetch,
    });
    try {
      const status = await service.getStatus({ refreshRemote: true });
      expect(status.signedIn).toBe(false);
      expect(status.serverUrl).toBe("");
      service.recordMutation({ type: "preferences" });
      service.startBackgroundSync();
      expect(fetchCalls).toBe(0);
      await expect(service.startBrowserSignIn()).rejects.toThrow(/disabled/i);
      await expect(service.startDeviceSignIn()).rejects.toThrow(/disabled/i);
      await expect(service.syncNow()).rejects.toThrow(/disabled/i);
    } finally {
      service.dispose();
      database.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Option 2 runtime activation: zero keychain/network reads until server connected, then clean disconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kip-acct-opt2-"));
    const database = new KipDatabase(join(dir, "kip.sqlite"));
    let secretReads = 0;
    let fetchCalls = 0;
    const { store } = createMemorySecretStore();
    const trackedStore: SecretStore = {
      get: async (key) => {
        secretReads += 1;
        return store.get(key);
      },
      set: store.set,
      delete: store.delete,
    };

    const service = new AccountSyncService({
      database,
      dataDir: dir,
      defaultServerUrl: "",
      secretStore: trackedStore,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response("unexpected", { status: 500 });
      }) as unknown as typeof fetch,
    });

    try {
      // Unconfigured public release: completely dormant
      expect(service.isActivated()).toBe(false);
      const initial = await service.getStatus({ refreshRemote: true });
      expect(initial.signedIn).toBe(false);
      expect(initial.serverUrl).toBe("");
      service.recordMutation({ type: "preferences" });
      service.startBackgroundSync();
      expect(secretReads).toBe(0);
      expect(fetchCalls).toBe(0);

      // Reject insecure remote URLs and embedded credentials
      await expect(
        service.connectServer("http://evil.example.com"),
      ).rejects.toThrow();
      await expect(
        service.connectServer("https://user:pass@id.example.com"),
      ).rejects.toThrow();

      // Connect a valid self-hosted server at runtime
      const connected = await service.connectServer("https://id.example.com/");
      expect(service.isActivated()).toBe(true);
      expect(connected.serverUrl).toBe("https://id.example.com");
      expect(connected.signedIn).toBe(false);

      // Disconnect returns to pure-local dormant mode
      const disconnected = await service.disconnectServer();
      expect(service.isActivated()).toBe(false);
      expect(disconnected.serverUrl).toBe("");
    } finally {
      service.dispose();
      database.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
