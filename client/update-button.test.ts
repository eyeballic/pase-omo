import { describe, expect, it } from "vitest";

import type { OmoUpdateJob, OmoUpdateStatusPayload } from "../shared/update.js";
import { jobText, runningAgentsLine } from "./update-button.js";

function job(partial: Partial<OmoUpdateJob>): OmoUpdateJob {
  return {
    phase: "done",
    install: true,
    total: 0,
    suspended: 0,
    resumed: 0,
    failures: [],
    installError: null,
    version: null,
    startedAt: "2026-11-29T00:00:00.000Z",
    finishedAt: "2026-11-29T00:01:00.000Z",
    ...partial,
  };
}

function status(partial: Partial<OmoUpdateStatusPayload>): OmoUpdateStatusPayload {
  return {
    installedVersion: "5.0.0-0.beta.62",
    availableVersion: "5.0.0-0.beta.63",
    updateAvailable: true,
    liveSessions: 0,
    runningAgents: 0,
    installCommand: "bun add -g omo-ai@beta",
    error: null,
    job: null,
    ...partial,
  };
}

describe("jobText", () => {
  it("reports the gate's reason for a refused install instead of an outcome", () => {
    expect(jobText(job({ phase: "failed", blockedReason: "설치를 시작하지 않았습니다" }))).toBe(
      "설치를 시작하지 않았습니다",
    );
  });

  it("still reports a completed update the way it always did", () => {
    expect(jobText(job({ install: true, version: "5.0.0-0.beta.63", total: 2, suspended: 2, resumed: 2 }))).toBe(
      "Updated to 5.0.0-0.beta.63 · 2 sessions resumed",
    );
  });
});

describe("runningAgentsLine", () => {
  it("says nothing while no agent is live", () => {
    expect(runningAgentsLine(status({ runningAgents: 0 }))).toBe("");
    expect(runningAgentsLine(undefined)).toBe("");
  });

  it("names how many agents are blocking an install", () => {
    expect(runningAgentsLine(status({ runningAgents: 3 }))).toContain("3개");
  });
});
