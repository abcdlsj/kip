import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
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
import {
  AccountSyncService,
  decryptJsonPayload,
  encryptJsonPayload,
  generateVaultKey,
  unwrapVaultKey,
  wrapVaultKey,
  type SecretStore,
} from "../src/bun/sync/account-sync";
import {
  handleRequest,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "../worker/src/index";

/** Lightweight D1 shim backed by in-memory `bun:sqlite` for worker integration tests. */
function createInMemoryD1(): { db: Database; d1: D1DatabaseLike } {
  const db = new Database(":memory:");
  const migrationSql = readFileSync(
    join(import.meta.dir, "../worker/migrations/0001_init.sql"),
    "utf8",
  );
  db.exec(migrationSql);

  const d1: D1DatabaseLike = {
    prepare(query: string): D1PreparedStatementLike {
      const bound: unknown[] = [];
      const stmt: D1PreparedStatementLike = {
        bind(...values: unknown[]) {
          bound.push(...values);
          return stmt;
        },
        async first<T = Record<string, unknown>>() {
          const row = db.query(query).get(...(bound as never[]));
          return (row as T | null) ?? null;
        },
        async all<T = Record<string, unknown>>() {
          const rows = db.query(query).all(...(bound as never[]));
          return { results: rows as T[] };
        },
        async run() {
          const res = db.prepare(query).run(...(bound as never[]));
          return {
            success: true,
            meta: { changes: Number(res.changes ?? 0) },
          };
        },
      };
      return stmt;
    },
  };

  return { db, d1 };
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

function createWorkerFetch(d1: D1DatabaseLike, nowFn: () => number): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    return handleRequest(req, { DB: d1 }, nowFn());
  }) as typeof fetch;
}

interface DeviceFixture {
  dir: string;
  database: KipDatabase;
  secrets: Map<string, string>;
  service: AccountSyncService;
  appliedCount: () => number;
  cleanup: () => void;
}

function createDevice(
  name: string,
  fetchImpl: typeof fetch,
  nowFn: () => number,
): DeviceFixture {
  const dir = mkdtempSync(join(tmpdir(), `kip-acct-${name}-`));
  const database = new KipDatabase(join(dir, "kip.sqlite"));
  const { store, map } = createMemorySecretStore();
  let applied = 0;
  const service = new AccountSyncService({
    database,
    dataDir: dir,
    secretStore: store,
    fetchImpl,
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
    appliedCount: () => applied,
    cleanup: () => {
      service.dispose();
      database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Account E2EE crypto", () => {
  test("wraps and unwraps vault key and rejects wrong password", async () => {
    const mvk = generateVaultKey();
    const { kdfSalt, wrappedVaultKey } = await wrapVaultKey(
      mvk,
      "CorrectHorseBattery1!",
    );
    const unwrapped = await unwrapVaultKey(
      wrappedVaultKey,
      "CorrectHorseBattery1!",
      kdfSalt,
    );
    expect(Buffer.from(unwrapped).equals(Buffer.from(mvk))).toBe(true);

    await expect(
      unwrapVaultKey(wrappedVaultKey, "WrongPassword99!", kdfSalt),
    ).rejects.toThrow();
  });

  test("encrypts and decrypts JSON payloads with AES-256-GCM", async () => {
    const mvk = generateVaultKey();
    const secret = { apiKey: "sk-live-secret-12345", nested: { ok: true } };
    const encrypted = await encryptJsonPayload(mvk, secret);
    expect(encrypted.ciphertext).not.toContain("sk-live-secret-12345");
    const decrypted = await decryptJsonPayload<typeof secret>(
      mvk,
      encrypted.ciphertext,
      encrypted.iv,
    );
    expect(decrypted).toEqual(secret);
  });
});

describe("Account & cross-device config sync (Worker + D1)", () => {
  test("full 2-device sync, E2EE ciphertext opacity, conflict merge, tombstones, and password change", async () => {
    let clock = 1_700_000_000_000;
    const tick = (deltaMs = 1_000) => {
      clock += deltaMs;
      return clock;
    };
    const { db: workerDb, d1 } = createInMemoryD1();
    const fetchImpl = createWorkerFetch(d1, () => clock);

    const devA = createDevice("mac-a", fetchImpl, () => clock);
    const devB = createDevice("mac-b", fetchImpl, () => clock);
    const devC = createDevice("mac-c", fetchImpl, () => clock);

    try {
      // 1. Seed Device A with rich Kip configuration
      devA.database.setSetting("theme", "dark");
      devA.database.setSetting("approvalPolicy", "strict");
      devA.database.setSetting("defaultThinkingLevel", "high");
      devA.database.setSetting("cliTuiLayout", "fullscreen");
      devA.service.recordMutation({ type: "preferences" });

      devA.database.saveProvider({
        id: "anthropic-custom",
        displayName: "Anthropic Direct",
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        models: [
          {
            id: "claude-sonnet-4-5",
            displayName: "Claude Sonnet 4.5",
            contextWindow: 200_000,
            maxOutputTokens: 8192,
            supportsVision: true,
            supportsReasoning: true,
          },
        ],
      });
      devA.secrets.set("anthropic-custom", "sk-super-secret-provider-key");
      devA.service.recordMutation({ type: "provider", id: "anthropic-custom" });

      saveMcpConfigs(
        [
          {
            id: "github",
            name: "GitHub MCP",
            transport: "stdio",
            enabled: true,
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: { GITHUB_TOKEN: "ghp_secret_mcp_token" },
            timeoutMs: 30_000,
          },
        ],
        devA.dir,
      );
      devA.service.recordMutation({ type: "mcp", id: "github" });

      // Plugin settings: enabled + port sync, deviceId stays machine-local
      devA.database.setSetting("plugin.gateway-demo.enabled", true);
      devA.database.setSetting("plugin.gateway-demo.port", "8787");
      devA.database.setSetting(
        "plugin.gateway-demo.deviceId",
        "mac-a-only-device-id",
      );
      devA.service.recordMutation({ type: "plugin", id: "gateway-demo" });

      devA.database.setSetting("disabledSkills", ["noisy-skill"]);
      devA.service.recordMutation({ type: "skillsDisabled" });

      const skillDirA = join(devA.dir, "skills", "code-review");
      mkdirSync(skillDirA, { recursive: true });
      writeFileSync(
        join(skillDirA, "SKILL.md"),
        "---\nname: Code Review\ndescription: Strict review checklist\n---\nCheck edge cases.",
        "utf8",
      );
      devA.service.recordMutation({ type: "userSkill", slug: "code-review" });

      // 2. Device A registers -> auto-pushes Rev #1
      tick();
      const statusA = await devA.service.register({
        email: "songjian@example.com",
        password: "Initial-Password-123!",
        deviceName: "MacBook Pro",
      });
      expect(statusA.signedIn).toBe(true);
      expect(statusA.email).toBe("songjian@example.com");
      expect(statusA.revision).toBe(1);
      expect(statusA.sessions.length).toBe(1);

      // Duplicate registration rejected
      await expect(
        devB.service.register({
          email: "songjian@example.com",
          password: "Other-Password-123!",
        }),
      ).rejects.toThrow("already exists");

      // Verify E2EE: server D1 row holds only opaque ciphertext (zero plaintext secrets)
      const rawSnap = workerDb
        .query<{ ciphertext: string; iv: string; revision: number }, []>(
          "SELECT ciphertext, iv, revision FROM config_snapshots LIMIT 1",
        )
        .get();
      expect(rawSnap).not.toBeNull();
      expect(rawSnap!.revision).toBe(1);
      expect(rawSnap!.ciphertext).not.toContain("sk-super-secret-provider-key");
      expect(rawSnap!.ciphertext).not.toContain("ghp_secret_mcp_token");
      expect(rawSnap!.ciphertext).not.toContain("anthropic-custom");
      expect(rawSnap!.ciphertext).not.toContain("Check edge cases.");

      // 3. Device B signs in -> pulls Rev #1 and hydrates all config
      tick();
      const statusB = await devB.service.login({
        email: "songjian@example.com",
        password: "Initial-Password-123!",
        deviceName: "Mac Studio",
      });
      expect(statusB.signedIn).toBe(true);
      expect(statusB.revision).toBe(1);
      expect(statusB.sessions.length).toBe(2);
      expect(devB.appliedCount()).toBe(1);

      expect(devB.database.getSetting("theme", "system")).toBe("dark");
      expect(devB.database.getSetting("approvalPolicy", "")).toBe("strict");
      expect(devB.database.getSetting("defaultThinkingLevel", "")).toBe("high");
      expect(devB.database.getSetting("cliTuiLayout", "")).toBe("fullscreen");
      expect(devB.database.getProvider("anthropic-custom")?.displayName).toBe(
        "Anthropic Direct",
      );
      expect(devB.secrets.get("anthropic-custom")).toBe(
        "sk-super-secret-provider-key",
      );
      const mcpB = loadMcpConfigs(devB.dir);
      expect(mcpB).toHaveLength(1);
      expect(mcpB[0]?.id).toBe("github");
      expect(mcpB[0]?.env?.GITHUB_TOKEN).toBe("ghp_secret_mcp_token");
      expect(devB.database.getSetting("plugin.gateway-demo.port", "")).toBe(
        "8787",
      );
      // Machine-local deviceId must NEVER cross devices
      expect(
        devB.database.getSetting<string | null>(
          "plugin.gateway-demo.deviceId",
          null,
        ),
      ).toBeNull();
      expect(devB.database.getSetting<string[]>("disabledSkills", [])).toEqual([
        "noisy-skill",
      ]);
      const skillFileB = join(devB.dir, "skills", "code-review", "SKILL.md");
      expect(existsSync(skillFileB)).toBe(true);
      expect(readFileSync(skillFileB, "utf8")).toContain("Check edge cases.");

      // 4. Concurrent edits + 409 conflict auto-merge + deletion tombstone propagation
      // Device B adds gemini-custom + switches theme to light and syncs FIRST (Rev #2)
      tick(5_000);
      devB.database.setSetting("theme", "light");
      devB.service.recordMutation({ type: "preferences" });
      devB.database.saveProvider({
        id: "gemini-custom",
        displayName: "Gemini",
        protocol: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com",
        models: [],
      });
      devB.secrets.set("gemini-custom", "gk-gemini-secret");
      devB.service.recordMutation({ type: "provider", id: "gemini-custom" });
      const syncB2 = await devB.service.syncNow();
      expect(syncB2.revision).toBe(2);
      expect(syncB2.pushed).toBe(true);

      // Device A (still at local revision 1) deletes anthropic-custom and adds openai-custom
      tick(5_000);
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

      // Device A syncs: pulls Rev #2, merges, pushes Rev #3
      const syncA3 = await devA.service.syncNow();
      expect(syncA3.revision).toBe(3);
      expect(syncA3.pulled).toBe(true);
      expect(syncA3.pushed).toBe(true);
      expect(devA.database.getSetting("theme", "")).toBe("light");
      expect(devA.database.getProvider("anthropic-custom")).toBeNull();
      expect(devA.database.getProvider("openai-custom")?.displayName).toBe(
        "OpenAI",
      );
      expect(devA.database.getProvider("gemini-custom")?.displayName).toBe(
        "Gemini",
      );

      // Device B syncs: receives Rev #3, anthropic-custom is deleted (no resurrection!)
      const syncB3 = await devB.service.syncNow();
      expect(syncB3.revision).toBe(3);
      expect(syncB3.pulled).toBe(true);
      expect(syncB3.pushed).toBe(false);
      expect(devB.database.getProvider("anthropic-custom")).toBeNull();
      expect(devB.secrets.has("anthropic-custom")).toBe(false);
      expect(devB.database.getProvider("openai-custom")?.displayName).toBe(
        "OpenAI",
      );
      expect(devB.database.getProvider("gemini-custom")?.displayName).toBe(
        "Gemini",
      );

      // 5. Password change re-wraps MVK & revokes Device B session while preserving vault
      tick(5_000);
      const afterPw = await devA.service.changePassword({
        currentPassword: "Initial-Password-123!",
        newPassword: "Rotated-Password-456!",
        revokeOtherSessions: true,
      });
      expect(afterPw.sessions.length).toBe(1);

      // Device B's old session is now rejected and cleared cleanly
      await expect(devB.service.syncNow()).rejects.toThrow();
      const statusBAfterRevoke = await devB.service.getStatus();
      expect(statusBAfterRevoke.signedIn).toBe(false);

      // Device C logs in with NEW password and decrypts Rev #3 cleanly!
      const statusC = await devC.service.login({
        email: "songjian@example.com",
        password: "Rotated-Password-456!",
        deviceName: "Mac mini",
      });
      expect(statusC.signedIn).toBe(true);
      expect(statusC.revision).toBe(3);
      expect(devC.database.getProvider("openai-custom")?.displayName).toBe(
        "OpenAI",
      );
      expect(devC.secrets.get("openai-custom")).toBe("sk-openai-secret");
      expect(devC.database.getProvider("gemini-custom")?.displayName).toBe(
        "Gemini",
      );
      expect(devC.database.getProvider("anthropic-custom")).toBeNull();

      // 6. Logout clears local session
      const loggedOut = await devC.service.logout();
      expect(loggedOut.signedIn).toBe(false);
      expect(devC.secrets.has("account.session-token")).toBe(false);
      expect(devC.secrets.has("account.vault-key")).toBe(false);
    } finally {
      devA.cleanup();
      devB.cleanup();
      devC.cleanup();
      workerDb.close();
    }
  });

  test("includeSecrets=false omits provider API keys and MCP env/headers on export", async () => {
    const clock = 1_700_100_000_000;
    const { db: workerDb, d1 } = createInMemoryD1();
    const fetchImpl = createWorkerFetch(d1, () => clock);
    const dev = createDevice("nosecrets", fetchImpl, () => clock);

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
      expect(exported.mcpServers["private-mcp"]?.config?.headers).toBeUndefined();
    } finally {
      dev.cleanup();
      workerDb.close();
    }
  });

  test("optimistic lock handles true 409 conflict on PUT", async () => {
    let clock = 1_700_200_000_000;
    const { db: workerDb, d1 } = createInMemoryD1();
    const baseFetch = createWorkerFetch(d1, () => clock);
    let interceptedFirstPut = false;

    const devA = createDevice("race-a", baseFetch, () => clock);
    // Custom fetch for Device B that races a Device A push right before Device B's PUT
    const racingFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (
        !interceptedFirstPut &&
        method === "PUT" &&
        url.endsWith("/v1/sync/config")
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
      return baseFetch(input, init);
    }) as typeof fetch;

    const devB = createDevice("race-b", racingFetch, () => clock);

    try {
      await devA.service.register({
        email: "race@example.com",
        password: "Race-Password-123!",
        deviceName: "Race A",
      });
      await devB.service.login({
        email: "race@example.com",
        password: "Race-Password-123!",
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

      // Device B's first PUT collides with Device A's Rev #2 (409), auto-merges, and succeeds at Rev #3!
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
      workerDb.close();
    }
  });
});
