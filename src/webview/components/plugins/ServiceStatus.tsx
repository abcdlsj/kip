/**
 * A plugin's background service as a dot, a label and a detail line. The
 * plugin decides what each state means; this only maps its tone to a color.
 */
import { useEffect, useState } from "react";
import type {
  PluginServiceStatus,
  PluginServiceTone,
} from "../../../shared/types";
import { describeService } from "../../../shared/plugin-service";

const TONE_COLOR: Record<PluginServiceTone, string> = {
  ok: "var(--status-ok)",
  busy: "var(--status-ok)",
  idle: "var(--text-secondary)",
  warn: "var(--status-warn)",
  error: "var(--status-err)",
  off: "var(--text-muted)",
};

export function ServiceStatus({
  service,
  children,
}: {
  service: PluginServiceStatus;
  /** Extra inline text after the detail, e.g. the port. */
  children?: React.ReactNode;
}) {
  // "in 1h 5m" goes stale; refresh it while there is a deadline to show.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (service.until == null) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [service.until]);
  const detail = describeService(service, now);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 text-[12px] text-[var(--text-secondary)]">
      <span
        className={`h-1.5 w-1.5 rounded-full ${service.tone === "busy" ? "pulse-dot" : ""}`}
        style={{ background: TONE_COLOR[service.tone] }}
        aria-hidden
      />
      {service.label}
      {detail && (
        <span className="text-[11.5px] text-[var(--text-muted)]">
          · {detail}
        </span>
      )}
      {children}
    </span>
  );
}
