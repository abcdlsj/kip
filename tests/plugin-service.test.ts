/** Text helpers every view uses to show a plugin's service state and gateway phase. */
import { describe, expect, test } from "bun:test";
import {
  clearsGatewayNotice,
  describeService,
  formatPhaseProgress,
  formatServiceUntil,
} from "../src/shared/plugin-service";

describe("plugin service text", () => {
  test("counts up against a deadline", () => {
    expect(formatPhaseProgress({ startedAt: 0, timeoutMs: 120_000 }, 35_000)).toBe(
      "35s / 2m",
    );
    expect(formatPhaseProgress({ startedAt: 0 }, 200)).toBe("1s");
    expect(formatPhaseProgress({}, 1_000)).toBeNull();
  });

  test("names the pause time and how far off it is", () => {
    const now = new Date(2026, 11, 2, 12, 15).getTime();
    const until = new Date(2026, 11, 2, 13, 20).getTime();
    expect(formatServiceUntil(until, now)).toBe("13:20 (in 1h 5m)");
    expect(
      describeService(
        { state: "idle", tone: "ok", label: "Idle", detail: "pauses at", until },
        now,
      ),
    ).toBe("pauses at 13:20 (in 1h 5m)");
    expect(
      describeService({ state: "stopped", tone: "off", label: "Stopped" }),
    ).toBeNull();
  });

  test("only ready and recovered clear a notice", () => {
    expect(clearsGatewayNotice("ready")).toBe(true);
    expect(clearsGatewayNotice("recovered")).toBe(true);
    expect(clearsGatewayNotice("waiting")).toBe(false);
    expect(clearsGatewayNotice("starting")).toBe(false);
  });
});
