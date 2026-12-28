/**
 * Kip Account & E2EE Configuration Sync Worker (Cloudflare Workers + D1).
 *
 * Security model:
 * - Passwords are verified with PBKDF2-SHA256 (100,000 iterations) + 16-byte random salt.
 * - Session bearer tokens are 256-bit random values; only their SHA-256 hash is persisted.
 * - Synced configuration payloads are end-to-end encrypted on the client with a random
 *   256-bit Master Vault Key (MVK) wrapped by the user's password-derived KEK.
 *   This Worker stores only ciphertext, IV, wrapped_vault_key, and optimistic-lock revisions.
 */

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface Env {
  DB: D1DatabaseLike;
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  password_salt: string;
  password_iterations: number;
  kdf_salt: string;
  wrapped_vault_key: string;
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  device_name: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

interface SnapshotRow {
  user_id: string;
  revision: number;
  ciphertext: string;
  iv: string;
  sha256: string;
  size_bytes: number;
  updated_at: number;
  updated_by_device: string;
}

const PBKDF2_ITERATIONS = 100_000;
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const SESSION_RENEW_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
const LAST_SEEN_THROTTLE_MS = 60_000;
const MAX_CIPHERTEXT_CHARS = 768 * 1024; // ~576 KB raw encrypted JSON
const MAX_WRAPPED_KEY_CHARS = 4096;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 20;
const MAX_REGISTER_ATTEMPTS = 12;

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "cache-control": "no-store",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function errorJson(message: string, status: number, extra?: Record<string, unknown>): Response {
  return json({ error: message, ...(extra ?? {}) }, status);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

async function derivePasswordHash(
  password: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: salt as BufferSource,
      iterations,
    },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

async function hashPassword(password: string): Promise<{ hash: string; salt: string; iterations: number }> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await derivePasswordHash(password, salt, PBKDF2_ITERATIONS);
  return {
    hash: bytesToBase64Url(derived),
    salt: bytesToBase64Url(salt),
    iterations: PBKDF2_ITERATIONS,
  };
}

async function verifyPassword(
  password: string,
  storedHash: string,
  storedSalt: string,
  iterations: number,
): Promise<boolean> {
  try {
    const salt = base64UrlToBytes(storedSalt);
    const expected = base64UrlToBytes(storedHash);
    const derived = await derivePasswordHash(password, salt, iterations);
    return constantTimeEqual(derived, expected);
  } catch {
    return false;
  }
}

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function validatePassword(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length < 8 || raw.length > 256) return null;
  return raw;
}

function sanitizeDeviceName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80);
}

function randomId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `${prefix}_${bytesToBase64Url(bytes)}`;
}

function generateSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `kip_${bytesToBase64Url(bytes)}`;
}

function clientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

async function parseJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function isRateLimited(
  db: D1DatabaseLike,
  bucketKey: string,
  maxAttempts: number,
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT attempts, window_start FROM auth_rate_limits WHERE bucket_key = ?")
    .bind(bucketKey)
    .first<{ attempts: number; window_start: number }>();
  if (!row) return false;
  if (now - row.window_start > RATE_WINDOW_MS) return false;
  return row.attempts >= maxAttempts;
}

async function recordRateAttempt(db: D1DatabaseLike, bucketKey: string, now: number): Promise<void> {
  const row = await db
    .prepare("SELECT attempts, window_start FROM auth_rate_limits WHERE bucket_key = ?")
    .bind(bucketKey)
    .first<{ attempts: number; window_start: number }>();
  if (!row || now - row.window_start > RATE_WINDOW_MS) {
    await db
      .prepare(
        "INSERT INTO auth_rate_limits (bucket_key, attempts, window_start) VALUES (?, 1, ?) " +
          "ON CONFLICT(bucket_key) DO UPDATE SET attempts = 1, window_start = excluded.window_start",
      )
      .bind(bucketKey, now)
      .run();
  } else {
    await db
      .prepare("UPDATE auth_rate_limits SET attempts = attempts + 1 WHERE bucket_key = ?")
      .bind(bucketKey)
      .run();
  }
}

async function clearRateBucket(db: D1DatabaseLike, bucketKey: string): Promise<void> {
  await db.prepare("DELETE FROM auth_rate_limits WHERE bucket_key = ?").bind(bucketKey).run();
}

interface AuthContext {
  user: UserRow;
  session: SessionRow;
}

async function authenticate(request: Request, db: D1DatabaseLike, now: number): Promise<AuthContext | null> {
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice("Bearer ".length).trim();
  if (!token || token.length > 256) return null;
  const tokenHash = await sha256Hex(token);
  const session = await db
    .prepare("SELECT * FROM sessions WHERE token_hash = ?")
    .bind(tokenHash)
    .first<SessionRow>();
  if (!session) return null;
  if (session.expires_at <= now) {
    await db.prepare("DELETE FROM sessions WHERE id = ?").bind(session.id).run();
    return null;
  }
  const user = await db.prepare("SELECT * FROM users WHERE id = ?").bind(session.user_id).first<UserRow>();
  if (!user) return null;

  if (now - session.last_seen_at > LAST_SEEN_THROTTLE_MS) {
    const nextExpiry =
      session.expires_at - now < SESSION_RENEW_THRESHOLD_MS ? now + SESSION_TTL_MS : session.expires_at;
    await db
      .prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?")
      .bind(now, nextExpiry, session.id)
      .run();
    session.last_seen_at = now;
    session.expires_at = nextExpiry;
  }

  return { user, session };
}

function formatSnapshot(row: SnapshotRow | null) {
  if (!row) return null;
  return {
    revision: row.revision,
    ciphertext: row.ciphertext,
    iv: row.iv,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
    updatedByDevice: row.updated_by_device,
  };
}

export async function handleRequest(request: Request, env: Env, now = Date.now()): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "GET" && (path === "/" || path === "/health")) {
    return json({ ok: true, service: "kip-sync", version: 1 });
  }

  if (request.method === "POST" && path === "/v1/auth/register") {
    const ipBucket = `reg:${clientIp(request)}`;
    if (await isRateLimited(env.DB, ipBucket, MAX_REGISTER_ATTEMPTS, now)) {
      return errorJson("Too many registration attempts. Please try again later.", 429);
    }

    const body = await parseJsonBody(request);
    if (!body) return errorJson("Invalid JSON body", 400);

    const email = normalizeEmail(body.email);
    if (!email) return errorJson("Please enter a valid email address.", 400);

    const password = validatePassword(body.password);
    if (!password) return errorJson("Password must be at least 8 characters.", 400);

    const kdfSalt = typeof body.kdfSalt === "string" ? body.kdfSalt.trim() : "";
    const wrappedVaultKey = typeof body.wrappedVaultKey === "string" ? body.wrappedVaultKey.trim() : "";
    if (!kdfSalt || kdfSalt.length > 256 || !wrappedVaultKey || wrappedVaultKey.length > MAX_WRAPPED_KEY_CHARS) {
      return errorJson("Missing or invalid encryption key parameters.", 400);
    }

    await recordRateAttempt(env.DB, ipBucket, now);

    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>();
    if (existing) {
      return errorJson("An account with this email already exists.", 409);
    }

    const userId = randomId("usr");
    const sessionId = randomId("ses");
    const token = generateSessionToken();
    const tokenHash = await sha256Hex(token);
    const pw = await hashPassword(password);
    const deviceName = sanitizeDeviceName(body.deviceName);

    try {
      await env.DB.prepare(
        "INSERT INTO users (id, email, password_hash, password_salt, password_iterations, kdf_salt, wrapped_vault_key, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(userId, email, pw.hash, pw.salt, pw.iterations, kdfSalt, wrappedVaultKey, now, now)
        .run();
    } catch {
      return errorJson("An account with this email already exists.", 409);
    }

    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, device_name, created_at, last_seen_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(sessionId, userId, tokenHash, deviceName, now, now, now + SESSION_TTL_MS)
      .run();

    return json(
      {
        token,
        sessionId,
        user: { id: userId, email, createdAt: now },
        vault: { kdfSalt, wrappedVaultKey },
        configRevision: 0,
        configUpdatedAt: null,
      },
      201,
    );
  }

  if (request.method === "POST" && path === "/v1/auth/login") {
    const body = await parseJsonBody(request);
    if (!body) return errorJson("Invalid JSON body", 400);

    const email = normalizeEmail(body.email);
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || !password || password.length > 256) {
      return errorJson("Invalid email or password.", 401);
    }

    const ipBucket = `login-ip:${clientIp(request)}`;
    const emailBucket = `login-email:${email}`;
    if (
      (await isRateLimited(env.DB, ipBucket, MAX_LOGIN_FAILURES, now)) ||
      (await isRateLimited(env.DB, emailBucket, MAX_LOGIN_FAILURES, now))
    ) {
      return errorJson("Too many failed login attempts. Please wait a few minutes.", 429);
    }

    const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
    const valid = user
      ? await verifyPassword(password, user.password_hash, user.password_salt, user.password_iterations)
      : false;
    if (!user || !valid) {
      await recordRateAttempt(env.DB, ipBucket, now);
      await recordRateAttempt(env.DB, emailBucket, now);
      return errorJson("Invalid email or password.", 401);
    }

    await clearRateBucket(env.DB, emailBucket);
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?").bind(user.id, now).run();

    const sessionId = randomId("ses");
    const token = generateSessionToken();
    const tokenHash = await sha256Hex(token);
    const deviceName = sanitizeDeviceName(body.deviceName);

    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, device_name, created_at, last_seen_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(sessionId, user.id, tokenHash, deviceName, now, now, now + SESSION_TTL_MS)
      .run();

    const snap = await env.DB.prepare(
      "SELECT revision, updated_at FROM config_snapshots WHERE user_id = ?",
    )
      .bind(user.id)
      .first<{ revision: number; updated_at: number }>();

    return json({
      token,
      sessionId,
      user: { id: user.id, email: user.email, createdAt: user.created_at },
      vault: { kdfSalt: user.kdf_salt, wrappedVaultKey: user.wrapped_vault_key },
      configRevision: snap?.revision ?? 0,
      configUpdatedAt: snap?.updated_at ?? null,
    });
  }

  // All routes below require a valid session token.
  const auth = await authenticate(request, env.DB, now);
  if (!auth) {
    return errorJson("Session expired or unauthorized. Please sign in again.", 401);
  }

  if (request.method === "POST" && path === "/v1/auth/logout") {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(auth.session.id).run();
    return json({ ok: true });
  }

  if (request.method === "GET" && path === "/v1/auth/me") {
    const snap = await env.DB.prepare(
      "SELECT revision, updated_at, updated_by_device, size_bytes FROM config_snapshots WHERE user_id = ?",
    )
      .bind(auth.user.id)
      .first<{ revision: number; updated_at: number; updated_by_device: string; size_bytes: number }>();

    const sessionsResult = await env.DB.prepare(
      "SELECT id, device_name, created_at, last_seen_at, expires_at FROM sessions " +
        "WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC",
    )
      .bind(auth.user.id, now)
      .all<Omit<SessionRow, "user_id" | "token_hash">>();

    return json({
      user: {
        id: auth.user.id,
        email: auth.user.email,
        createdAt: auth.user.created_at,
      },
      vault: {
        kdfSalt: auth.user.kdf_salt,
        wrappedVaultKey: auth.user.wrapped_vault_key,
      },
      config: snap
        ? {
            revision: snap.revision,
            updatedAt: snap.updated_at,
            updatedByDevice: snap.updated_by_device,
            sizeBytes: snap.size_bytes,
          }
        : null,
      sessions: sessionsResult.results.map((s) => ({
        id: s.id,
        deviceName: s.device_name || "Unknown device",
        createdAt: s.created_at,
        lastSeenAt: s.last_seen_at,
        current: s.id === auth.session.id,
      })),
    });
  }

  if (request.method === "DELETE" && path.startsWith("/v1/auth/sessions/")) {
    const targetId = decodeURIComponent(path.slice("/v1/auth/sessions/".length));
    if (!targetId) return errorJson("Missing session id", 400);
    await env.DB.prepare("DELETE FROM sessions WHERE id = ? AND user_id = ?")
      .bind(targetId, auth.user.id)
      .run();
    return json({ ok: true });
  }

  if (request.method === "POST" && path === "/v1/auth/password") {
    const body = await parseJsonBody(request);
    if (!body) return errorJson("Invalid JSON body", 400);

    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = validatePassword(body.newPassword);
    if (!newPassword) return errorJson("New password must be at least 8 characters.", 400);

    const kdfSalt = typeof body.kdfSalt === "string" ? body.kdfSalt.trim() : "";
    const wrappedVaultKey = typeof body.wrappedVaultKey === "string" ? body.wrappedVaultKey.trim() : "";
    if (!kdfSalt || kdfSalt.length > 256 || !wrappedVaultKey || wrappedVaultKey.length > MAX_WRAPPED_KEY_CHARS) {
      return errorJson("Missing or invalid encryption key parameters.", 400);
    }

    const valid = await verifyPassword(
      currentPassword,
      auth.user.password_hash,
      auth.user.password_salt,
      auth.user.password_iterations,
    );
    if (!valid) return errorJson("Current password is incorrect.", 403);

    const pw = await hashPassword(newPassword);
    await env.DB.prepare(
      "UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, kdf_salt = ?, wrapped_vault_key = ?, updated_at = ? " +
        "WHERE id = ?",
    )
      .bind(pw.hash, pw.salt, pw.iterations, kdfSalt, wrappedVaultKey, now, auth.user.id)
      .run();

    if (body.revokeOtherSessions !== false) {
      await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?")
        .bind(auth.user.id, auth.session.id)
        .run();
    }
    return json({ ok: true });
  }

  if (request.method === "DELETE" && path === "/v1/account") {
    const body = await parseJsonBody(request);
    const password = typeof body?.password === "string" ? body.password : "";
    const valid = await verifyPassword(
      password,
      auth.user.password_hash,
      auth.user.password_salt,
      auth.user.password_iterations,
    );
    if (!valid) return errorJson("Password is incorrect.", 403);

    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(auth.user.id).run();
    await env.DB.prepare("DELETE FROM config_snapshots WHERE user_id = ?").bind(auth.user.id).run();
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(auth.user.id).run();
    return json({ ok: true });
  }

  if (request.method === "GET" && path === "/v1/sync/config") {
    const snap = await env.DB.prepare("SELECT * FROM config_snapshots WHERE user_id = ?")
      .bind(auth.user.id)
      .first<SnapshotRow>();

    if (!snap) {
      return json({ revision: 0, unchanged: false, snapshot: null });
    }

    const sinceRaw = url.searchParams.get("sinceRevision");
    const sinceRevision = sinceRaw !== null ? Number.parseInt(sinceRaw, 10) : NaN;
    if (Number.isFinite(sinceRevision) && sinceRevision >= snap.revision) {
      return json({
        revision: snap.revision,
        unchanged: true,
        updatedAt: snap.updated_at,
        updatedByDevice: snap.updated_by_device,
        snapshot: null,
      });
    }

    return json({
      revision: snap.revision,
      unchanged: false,
      snapshot: formatSnapshot(snap),
    });
  }

  if (request.method === "PUT" && path === "/v1/sync/config") {
    const body = await parseJsonBody(request);
    if (!body) return errorJson("Invalid JSON body", 400);

    const baseRevision =
      typeof body.baseRevision === "number" && Number.isInteger(body.baseRevision) && body.baseRevision >= 0
        ? body.baseRevision
        : -1;
    if (baseRevision < 0) return errorJson("Invalid baseRevision.", 400);

    const ciphertext = typeof body.ciphertext === "string" ? body.ciphertext.trim() : "";
    const iv = typeof body.iv === "string" ? body.iv.trim() : "";
    const sha256 = typeof body.sha256 === "string" ? body.sha256.trim() : "";
    if (!ciphertext || !iv || !sha256 || iv.length > 128 || sha256.length > 128) {
      return errorJson("Missing or invalid encrypted payload fields.", 400);
    }
    if (ciphertext.length > MAX_CIPHERTEXT_CHARS) {
      return errorJson("Configuration payload exceeds the 512 KB sync limit.", 413);
    }

    const deviceName = sanitizeDeviceName(body.deviceName) || auth.session.device_name || "Unknown device";
    const sizeBytes = ciphertext.length;

    if (baseRevision === 0) {
      try {
        await env.DB.prepare(
          "INSERT INTO config_snapshots (user_id, revision, ciphertext, iv, sha256, size_bytes, updated_at, updated_by_device) " +
            "VALUES (?, 1, ?, ?, ?, ?, ?, ?)",
        )
          .bind(auth.user.id, ciphertext, iv, sha256, sizeBytes, now, deviceName)
          .run();
        return json({ revision: 1, updatedAt: now, sha256, updatedByDevice: deviceName });
      } catch {
        const current = await env.DB.prepare("SELECT * FROM config_snapshots WHERE user_id = ?")
          .bind(auth.user.id)
          .first<SnapshotRow>();
        return errorJson("Configuration was updated on another device.", 409, {
          revision: current?.revision ?? 0,
          snapshot: formatSnapshot(current),
        });
      }
    }

    const nextRevision = baseRevision + 1;
    const result = await env.DB.prepare(
      "UPDATE config_snapshots SET revision = ?, ciphertext = ?, iv = ?, sha256 = ?, size_bytes = ?, updated_at = ?, updated_by_device = ? " +
        "WHERE user_id = ? AND revision = ?",
    )
      .bind(nextRevision, ciphertext, iv, sha256, sizeBytes, now, deviceName, auth.user.id, baseRevision)
      .run();

    if (!result.meta?.changes) {
      const current = await env.DB.prepare("SELECT * FROM config_snapshots WHERE user_id = ?")
        .bind(auth.user.id)
        .first<SnapshotRow>();
      return errorJson("Configuration was updated on another device.", 409, {
        revision: current?.revision ?? 0,
        snapshot: formatSnapshot(current),
      });
    }

    return json({ revision: nextRevision, updatedAt: now, sha256, updatedByDevice: deviceName });
  }

  return errorJson("Not found", 404);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
