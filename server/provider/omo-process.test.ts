import { describe, expect, it } from "vitest";

import { OmoProcess } from "./omo-process.js";

function startProcess(command: string, args: string[]): OmoProcess {
  const proc = new OmoProcess({
    launch: { command, base: [], origin: "test" },
    args,
    cwd: process.cwd(),
    env: process.env as Record<string, string>,
    onEvent: () => {},
    onExit: () => {},
  });
  proc.start();
  return proc;
}

function collectUncaught(): { errors: unknown[]; stop(): void } {
  const errors: unknown[] = [];
  const onUncaught = (error: unknown): void => {
    errors.push(error);
  };
  process.on("uncaughtException", onUncaught);
  return {
    errors,
    stop: () => {
      process.off("uncaughtException", onUncaught);
    },
  };
}

function settle<T>(promise: Promise<T>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (error: Error) => error,
  );
}

describe("OmoProcess", () => {
  it("rejects a request and does not throw when node -e exits immediately", async () => {
    const uncaught = collectUncaught();
    try {
      const proc = startProcess(process.execPath, ["-e", "process.exit(3)"]);
      const request = settle(proc.request("get_state"));
      expect(() => proc.notify({ type: "extension_ui_response", id: "ui-1" })).not.toThrow();
      const failure = await request;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(uncaught.errors).toHaveLength(0);
      expect(failure?.message).toMatch(/stdin is closed/);
    } finally {
      uncaught.stop();
    }
  });

  it("survives EPIPE when a child closes its stdin pipe", async () => {
    const uncaught = collectUncaught();
    try {
      const proc = startProcess("/bin/sh", ["-c", "exec 0<&-; sleep 0.3"]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const request = settle(proc.request("get_state"));
      proc.notify({ type: "extension_ui_response", id: "ui-2" });
      const failure = await request;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(uncaught.errors).toHaveLength(0);
      expect(failure?.message).toMatch(/stdin is closed/);
      proc.stop();
    } finally {
      uncaught.stop();
    }
  });
});
