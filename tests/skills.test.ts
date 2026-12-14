import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextBuilder } from "../src/bun/agent/context-builder";
import { ToolInterceptor } from "../src/bun/agent/tool-interceptor";
import { ToolRegistry } from "../src/bun/agent/tool-registry";
import {
  createSkillsContextProvider,
  createSkillsToolProvider,
  discoverSkills,
  getDisabledSkillIds,
  parseSkillMarkdown,
  setSkillEnabledState,
} from "../src/bun/skills/loader";
import { KipDatabase } from "../src/bun/storage/db";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kip-skills-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Skills loader & progressive disclosure", () => {
  test("parses YAML frontmatter including lists and block descriptions", () => {
    const parsed = parseSkillMarkdown(`---
name: Release Audit
description: >
  Verify version bumps and release manifests before tagging.
tags: [release, audit]
allowed-tools:
  - read
  - grep
---

# Release Audit

Check Cargo.toml and package.json versions.
`);

    expect(parsed.name).toBe("Release Audit");
    expect(parsed.description).toBe(
      "Verify version bumps and release manifests before tagging.",
    );
    expect(parsed.tags).toEqual(["release", "audit"]);
    expect(parsed.allowedTools).toEqual(["read", "grep"]);
    expect(parsed.body).toContain("# Release Audit");
  });

  test("scans user and workspace skills, lets workspace override user, and respects DB toggles", async () => {
    const dataDir = makeTempDir();
    const workspaceRoot = makeTempDir();
    const db = new KipDatabase(join(dataDir, "kip.sqlite"));

    // User skill
    mkdirSync(join(dataDir, "skills", "code-review"), { recursive: true });
    writeFileSync(
      join(dataDir, "skills", "code-review", "SKILL.md"),
      `---
name: Code Review
description: User-level code review checklist.
---
User body.
`,
      "utf8",
    );

    // Workspace override for same skill id + an extra workspace skill
    mkdirSync(join(workspaceRoot, ".kip", "skills", "code-review"), {
      recursive: true,
    });
    writeFileSync(
      join(workspaceRoot, ".kip", "skills", "code-review", "SKILL.md"),
      `---
name: Code Review
description: Workspace-specific code review checklist.
---
Workspace body overrides user body.
`,
      "utf8",
    );
    mkdirSync(join(workspaceRoot, "skills", "deploy-check"), {
      recursive: true,
    });
    writeFileSync(
      join(workspaceRoot, "skills", "deploy-check", "SKILL.md"),
      `---
name: Deploy Check
description: Pre-deploy verification steps.
---
Run tests first.
`,
      "utf8",
    );

    const discovered = discoverSkills({ workspaceRoot, dataDir });
    expect(discovered).toHaveLength(2);
    const review = discovered.find((s) => s.id === "code-review")!;
    expect(review.scope).toBe("workspace");
    expect(review.description).toBe("Workspace-specific code review checklist.");

    // ContextBuilder injects compact catalog without full body
    const ctx = new ContextBuilder([]);
    ctx.register(createSkillsContextProvider(db, { dataDir }));
    const sections = await ctx.buildSystemPromptSections({
      threadId: "th_1",
      workspaceId: "ws_1",
      workspaceRoot,
      workspaceName: "demo",
    });
    expect(sections).toHaveLength(1);
    expect(sections[0]).toContain("Code Review (code-review)");
    expect(sections[0]).toContain("Deploy Check (deploy-check)");
    expect(sections[0]).not.toContain("Workspace body overrides user body.");

    // ToolRegistry exposes read-only `load_skill` tool; ToolInterceptor allows it without prompting
    const registry = new ToolRegistry([]);
    registry.register(createSkillsToolProvider(db, { dataDir }));
    const tools = await registry.resolveTools({
      threadId: "th_1",
      workspaceId: "ws_1",
      workspaceRoot,
    });
    expect(tools.map((t) => t.name)).toEqual(["load_skill"]);

    let approvalRequested = false;
    const interceptor = new ToolInterceptor({
      workspaceRoot,
      threadId: "th_1",
      policy: "read-only-auto",
      requestApproval: () => {
        approvalRequested = true;
      },
    });
    const wrapped = interceptor.wrap(tools[0]!);
    const loaded = (await wrapped.execute(
      "call_skill",
      { name: "code-review" } as never,
      undefined,
      undefined as never,
      undefined as never,
    )) as { content: Array<{ text?: string }> };

    expect(approvalRequested).toBe(false);
    expect(loaded.content[0]?.text).toContain(
      "Workspace body overrides user body.",
    );

    // Disable a skill in DB and verify it disappears from catalog & cannot be loaded
    setSkillEnabledState(db, "deploy-check", false);
    expect(getDisabledSkillIds(db).has("deploy-check")).toBe(true);

    const sectionsAfter = await ctx.buildSystemPromptSections({
      threadId: "th_1",
      workspaceId: "ws_1",
      workspaceRoot,
      workspaceName: "demo",
    });
    expect(sectionsAfter[0]).toContain("code-review");
    expect(sectionsAfter[0]).not.toContain("deploy-check");

    await expect(
      wrapped.execute(
        "call_disabled",
        { name: "deploy-check" } as never,
        undefined,
        undefined as never,
        undefined as never,
      ),
    ).rejects.toThrow(/not found or disabled/i);

    db.close();
  });
});
