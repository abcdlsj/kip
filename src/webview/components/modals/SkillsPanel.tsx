import { useCallback, useEffect, useState } from "react";
import { Loader2, RotateCw, Sparkles } from "lucide-react";
import type { SkillSummary } from "../../../shared/types";
import { request } from "../../rpc-client";
import { useWorkspaceStore } from "../../stores/workspace-store";

export function SkillsPanel() {
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);

  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const list = await request("listSkills", {
        workspaceId: activeWorkspaceId ?? undefined,
      });
      setSkills(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to scan skills.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [activeWorkspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (skill: SkillSummary) => {
    setBusyId(skill.id);
    setError(null);
    try {
      await request("setSkillEnabled", {
        id: skill.id,
        enabled: !skill.enabled,
      });
      setSkills((cur) =>
        cur.map((item) =>
          item.id === skill.id ? { ...item, enabled: !item.enabled } : item,
        ),
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to update skill state.",
      );
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 pr-7">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold">Skills</h2>
          <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">
            Reusable instructions discovered from{" "}
            <span className="font-mono text-[11.5px]">~/.kip/skills</span> and
            project{" "}
            <span className="font-mono text-[11.5px]">.kip/skills</span> or{" "}
            <span className="font-mono text-[11.5px]">SKILL.md</span>. Loaded
            on demand via <span className="font-mono text-[11.5px]">load_skill</span>.
          </p>
        </div>
        <button
          type="button"
          disabled={refreshing}
          onClick={() => {
            setRefreshing(true);
            void load();
          }}
          className="btn-ghost h-7 shrink-0 whitespace-nowrap rounded-[7px] px-2 text-[11.5px]"
        >
          <RotateCw size={11} className={refreshing ? "animate-spin" : ""} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="rounded-[9px] border border-[var(--status-err)]/30 bg-[var(--status-err)]/8 px-3 py-2 text-[12px] text-[var(--status-err)]">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-[12px] text-[var(--text-muted)]">
          <Loader2 size={13} className="animate-spin" />
          Scanning skills…
        </div>
      ) : skills.length === 0 ? (
        <div className="rounded-[12px] border border-dashed hairline p-5">
          <div className="flex items-center gap-2 text-[13px] font-medium">
            <Sparkles size={14} className="text-[var(--text-muted)]" />
            <span>No skills found</span>
          </div>
          <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
            Create a folder under{" "}
            <span className="font-mono text-[11.5px]">
              ~/.kip/skills/&lt;name&gt;/SKILL.md
            </span>{" "}
            (or inside your project&apos;s{" "}
            <span className="font-mono text-[11.5px]">.kip/skills/</span>) with
            YAML frontmatter:
          </p>
          <pre className="mt-3 overflow-x-auto rounded-[8px] border hairline bg-[var(--bg-subtle)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
{`---
name: release-checklist
description: Verify tests and changelog before tagging
tags: [release, git]
---

1. Run the test suite...`}
          </pre>
        </div>
      ) : (
        <div className="space-y-2">
          {skills.map((skill) => (
            <div
              key={skill.id}
              className={`rounded-[11px] border hairline bg-[var(--bg-elevated)] p-3.5 transition-opacity ${
                skill.enabled ? "" : "opacity-65"
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">
                      {skill.name}
                    </span>
                    <span className="rounded-[5px] border hairline bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] capitalize text-[var(--text-secondary)]">
                      {skill.scope}
                    </span>
                    {skill.tags?.map((tag) => (
                      <span
                        key={tag}
                        className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                  {skill.description && (
                    <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                      {skill.description}
                    </p>
                  )}
                  <div className="mt-1.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {skill.filePath}
                  </div>
                </div>

                <button
                  type="button"
                  disabled={busyId === skill.id}
                  onClick={() => void handleToggle(skill)}
                  className={
                    skill.enabled
                      ? "btn-secondary h-7 shrink-0 rounded-[7px] px-2.5 text-[11.5px]"
                      : "btn-ghost h-7 shrink-0 rounded-[7px] px-2.5 text-[11.5px]"
                  }
                >
                  {busyId === skill.id ? (
                    <Loader2 size={11} className="animate-spin" />
                  ) : skill.enabled ? (
                    "Enabled"
                  ) : (
                    "Disabled"
                  )}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
