/** Text helpers for a plugin's `PluginServiceStatus`, shared by every view that shows one. */
import { formatWorkDuration } from "./duration";
import type { PluginServiceStatus } from "./types";

/** "14:20 (in 1h 5m)" for a `PluginServiceStatus.until`, read against `now`. */
export function formatServiceUntil(until: number, now = Date.now()): string {
  const at = new Date(until);
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const minutes = Math.max(0, Math.round((until - now) / 60_000));
  const left =
    minutes < 1
      ? "under a minute"
      : minutes < 60
        ? `${minutes}m`
        : `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${clock} (in ${left})`;
}

/** The detail line of a service status, with its `until` time filled in. */
export function describeService(
  service: PluginServiceStatus,
  now = Date.now(),
): string | null {
  const parts = [service.detail ?? ""];
  if (service.until != null) parts.push(formatServiceUntil(service.until, now));
  const text = parts.filter(Boolean).join(" ");
  return text || null;
}

/**
 * "35s / 2m" for a gateway notice that carries `startedAt` and `timeoutMs`;
 * "35s" without a deadline; null when the notice has no start time.
 */
export function formatPhaseProgress(
  timing: { startedAt?: number; timeoutMs?: number },
  now = Date.now(),
): string | null {
  if (timing.startedAt == null) return null;
  const elapsed = formatWorkDuration(Math.max(1_000, now - timing.startedAt))!;
  const limit =
    timing.timeoutMs != null && Number.isFinite(timing.timeoutMs)
      ? formatWorkDuration(timing.timeoutMs)
      : null;
  return limit ? `${elapsed} / ${limit}` : elapsed;
}

/** Phases that end a gateway notice instead of showing one. */
export function clearsGatewayNotice(phase: string): boolean {
  return phase === "ready" || phase === "recovered";
}
