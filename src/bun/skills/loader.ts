/**
 * Local & workspace SKILL.md discovery, frontmatter parsing, and progressive
 * disclosure into Kip's system context (`ContextBuilder`) and `ToolRegistry`.
 *
 * Scans:
 * - User skills:      `<dataDir>/skills/<name>/SKILL.md` (default `~/.kip/skills`)
 * - Workspace skills: `<workspace>/.kip/skills/<name>/SKILL.md`,
 *                     `<workspace>/skills/<name>/SKILL.md`,
 *                     `<workspace>/SKILL.md`
 *
 * Workspace skills override user skills sharing the same normalized `id`.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SkillScope, SkillSummary } from "../../shared/types";
import type { PromptContextProvider } from "../agent/context-builder";
import {
  attachToolPolicyMeta,
  type AnyToolDefinition,
  type ToolProvider,
} from "../agent/tool-registry";
import { getDataDir, type KipDatabase } from "../storage/db";

const DISABLED_SKILLS_KEY = "disabledSkills";
const MAX_CATALOG_CHARS = 6_000;
const MAX_SKILL_BODY_CHARS = 32_000;

export interface LoadedSkill extends SkillSummary {
  body: string;
}

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  tags?: string[];
  allowedTools?: string[];
  body: string;
}

function normalizeSkillId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlStringList(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => unquoteYaml(item))
      .filter(Boolean);
  }
  return trimmed
    .split(/[,\s]+/)
    .map((item) => unquoteYaml(item))
    .filter(Boolean);
}

/**
 * Lightweight, dependency-free YAML frontmatter parser for `SKILL.md`.
 * Supports scalar values, inline lists (`[a, b]`), and multiline `- item` lists.
 */
export function parseSkillMarkdown(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized.trim() };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { body: normalized.trim() };
  }

  const header = normalized.slice(4, endIdx);
  const afterFence = normalized.slice(endIdx + 4);
  const body = afterFence.replace(/^\s*\n/, "").trim();

  const result: ParsedFrontmatter = { body };
  const lines = header.split("\n");
  let activeListKey: "tags" | "allowedTools" | null = null;
  let blockScalarKey: "description" | null = null;
  const blockLines: string[] = [];

  const flushBlock = () => {
    if (blockScalarKey === "description" && blockLines.length > 0) {
      result.description = blockLines.join(" ").trim();
    }
    blockScalarKey = null;
    blockLines.length = 0;
  };

  for (const line of lines) {
    if (blockScalarKey) {
      if (/^\s+/.test(line) || line.trim() === "") {
        blockLines.push(line.trim());
        continue;
      }
      flushBlock();
    }

    const listMatch = line.match(/^\s+-\s+(.+)$/);
    if (listMatch && activeListKey) {
      const val = unquoteYaml(listMatch[1] ?? "");
      if (val) {
        result[activeListKey] = [...(result[activeListKey] ?? []), val];
      }
      continue;
    }
    activeListKey = null;

    const kvMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) continue;
    const key = (kvMatch[1] ?? "").toLowerCase();
    const rawVal = (kvMatch[2] ?? "").trim();

    if (key === "name") {
      if (rawVal) result.name = unquoteYaml(rawVal);
    } else if (key === "description") {
      if (rawVal === ">" || rawVal === "|" || rawVal === ">-" || rawVal === "|-") {
        blockScalarKey = "description";
      } else if (rawVal) {
        result.description = unquoteYaml(rawVal);
      }
    } else if (key === "tags") {
      if (rawVal) {
        result.tags = parseYamlStringList(rawVal);
      } else {
        activeListKey = "tags";
      }
    } else if (key === "allowed-tools" || key === "allowedtools") {
      if (rawVal) {
        result.allowedTools = parseYamlStringList(rawVal);
      } else {
        activeListKey = "allowedTools";
      }
    }
  }
  flushBlock();

  return result;
}

function fallbackDescription(body: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    return trimmed.slice(0, 200);
  }
  return "";
}

function readSkillFile(
  filePath: string,
  scope: SkillScope,
  disabledSet: Set<string>,
): LoadedSkill | null {
  try {
    if (!statSync(filePath).isFile()) return null;
    const raw = readFileSync(filePath, "utf8");
    if (!raw.trim()) return null;
    const parsed = parseSkillMarkdown(raw);
    const dirPath = dirname(filePath);
    const fallbackName = basename(dirPath);
    const name = (parsed.name ?? "").trim() || fallbackName;
    const id = normalizeSkillId(name) || normalizeSkillId(fallbackName);
    if (!id) return null;
    const description =
      (parsed.description ?? "").trim() || fallbackDescription(parsed.body);

    return {
      id,
      name,
      description,
      scope,
      filePath,
      dirPath,
      enabled: !disabledSet.has(id),
      ...(parsed.tags?.length ? { tags: parsed.tags } : {}),
      ...(parsed.allowedTools?.length
        ? { allowedTools: parsed.allowedTools }
        : {}),
      body: parsed.body,
    };
  } catch {
    return null;
  }
}

function scanSkillsDirectory(
  rootDir: string,
  scope: SkillScope,
  disabledSet: Set<string>,
): LoadedSkill[] {
  if (!existsSync(rootDir)) return [];
  try {
    if (!statSync(rootDir).isDirectory()) return [];
  } catch {
    return [];
  }

  const found: LoadedSkill[] = [];
  const directSkill = join(rootDir, "SKILL.md");
  if (existsSync(directSkill)) {
    const loaded = readSkillFile(directSkill, scope, disabledSet);
    if (loaded) found.push(loaded);
  }

  let entries: string[];
  try {
    entries = readdirSync(rootDir).sort();
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (entry.startsWith(".") || entry === "node_modules") continue;
    const candidateDir = join(rootDir, entry);
    const skillMd = join(candidateDir, "SKILL.md");
    if (!existsSync(skillMd)) continue;
    const loaded = readSkillFile(skillMd, scope, disabledSet);
    if (loaded) found.push(loaded);
  }
  return found;
}

export function getDisabledSkillIds(database: KipDatabase): Set<string> {
  const raw = database.getSetting<unknown>(DISABLED_SKILLS_KEY, []);
  if (!Array.isArray(raw)) return new Set();
  return new Set(
    raw
      .filter((v): v is string => typeof v === "string")
      .map(normalizeSkillId)
      .filter(Boolean),
  );
}

export function setSkillEnabledState(
  database: KipDatabase,
  skillId: string,
  enabled: boolean,
): void {
  const id = normalizeSkillId(skillId);
  if (!id) return;
  const disabled = getDisabledSkillIds(database);
  if (enabled) {
    disabled.delete(id);
  } else {
    disabled.add(id);
  }
  database.setSetting(DISABLED_SKILLS_KEY, [...disabled].sort());
}

export function discoverSkills(options: {
  workspaceRoot?: string;
  dataDir?: string;
  disabledIds?: Set<string>;
}): LoadedSkill[] {
  const dataDir = options.dataDir ?? getDataDir();
  const disabledSet = options.disabledIds ?? new Set<string>();
  const byId = new Map<string, LoadedSkill>();

  // 1. User skills (`~/.kip/skills`)
  for (const skill of scanSkillsDirectory(
    join(dataDir, "skills"),
    "user",
    disabledSet,
  )) {
    byId.set(skill.id, skill);
  }

  // 2. Workspace skills override user skills with the same id.
  if (options.workspaceRoot) {
    const rootSkill = join(options.workspaceRoot, "SKILL.md");
    if (existsSync(rootSkill)) {
      const loaded = readSkillFile(rootSkill, "workspace", disabledSet);
      if (loaded) byId.set(loaded.id, loaded);
    }
    for (const rel of ["skills", join(".kip", "skills")]) {
      for (const skill of scanSkillsDirectory(
        join(options.workspaceRoot, rel),
        "workspace",
        disabledSet,
      )) {
        byId.set(skill.id, skill);
      }
    }
  }

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function toSkillSummary(skill: LoadedSkill): SkillSummary {
  const { body: _body, ...summary } = skill;
  return summary;
}

/**
 * Injects a compact catalog of enabled skills into the system prompt so the
 * model knows when to invoke `load_skill` without bloating context upfront.
 */
export function createSkillsContextProvider(
  database: KipDatabase,
  options: { dataDir?: string } = {},
): PromptContextProvider {
  return {
    id: "skills-catalog",
    build(input) {
      const skills = discoverSkills({
        workspaceRoot: input.workspaceRoot,
        dataDir: options.dataDir,
        disabledIds: getDisabledSkillIds(database),
      }).filter((s) => s.enabled);

      if (skills.length === 0) return null;

      const lines = [
        "Available skills (call `load_skill` with the skill name when a task matches):",
      ];
      let used = lines[0]!.length;

      for (const skill of skills) {
        const desc = skill.description || "No description provided.";
        const line = `- ${skill.name} (${skill.id}): ${desc}`;
        if (used + line.length + 1 > MAX_CATALOG_CHARS) {
          lines.push("- [Additional skills omitted for context budget]");
          break;
        }
        lines.push(line);
        used += line.length + 1;
      }

      return lines.join("\n");
    },
  };
}

/**
 * Registers the read-only `load_skill` tool when at least one skill is enabled.
 */
export function createSkillsToolProvider(
  database: KipDatabase,
  options: { dataDir?: string } = {},
): ToolProvider {
  return {
    id: "skills",
    createTools(context) {
      const skills = discoverSkills({
        workspaceRoot: context.workspaceRoot,
        dataDir: options.dataDir,
        disabledIds: getDisabledSkillIds(database),
      }).filter((s) => s.enabled);

      if (skills.length === 0) return [];

      const def: AnyToolDefinition = {
        name: "load_skill",
        label: "Load Skill",
        description:
          "Load the full SKILL.md instructions for an enabled local or workspace skill by name or id.",
        parameters: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description: "Skill name or id from the available skills list.",
            },
          },
          required: ["name"],
          additionalProperties: false,
        } as never,
        execute: async (_toolCallId, params) => {
          const query = String(
            (params as Record<string, unknown> | undefined)?.name ?? "",
          ).trim();
          const normalized = normalizeSkillId(query);
          const fresh = discoverSkills({
            workspaceRoot: context.workspaceRoot,
            dataDir: options.dataDir,
            disabledIds: getDisabledSkillIds(database),
          }).filter((s) => s.enabled);

          const match = fresh.find(
            (s) =>
              s.id === normalized ||
              s.name.toLowerCase() === query.toLowerCase(),
          );
          if (!match) {
            const available = fresh.map((s) => s.id).join(", ");
            throw new Error(
              `Skill "${query}" not found or disabled. Available: ${available || "none"}`,
            );
          }

          const body =
            match.body.length > MAX_SKILL_BODY_CHARS
              ? `${match.body.slice(0, MAX_SKILL_BODY_CHARS)}\n\n[Truncated for context budget]`
              : match.body;

          const header = [
            `Skill: ${match.name} (${match.id})`,
            `Directory: ${match.dirPath}`,
            ...(match.allowedTools?.length
              ? [`Allowed tools: ${match.allowedTools.join(", ")}`]
              : []),
            "",
            body,
          ].join("\n");

          return {
            content: [{ type: "text", text: header }],
            details: {
              skillId: match.id,
              filePath: match.filePath,
              scope: match.scope,
            },
          };
        },
      };

      return [
        attachToolPolicyMeta(def, {
          source: "skill",
          readOnlyHint: true,
        }),
      ];
    },
  };
}
