import { expect, test, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

import { OmoSession, serviceTierSupported, type OmoModelRecord } from "./omo-session.js";

type ConfigEvent = Extract<ProviderEvent, { type: "session.config" }>;

function harness(options: {
  records?: OmoModelRecord[];
  state?: Record<string, unknown>;
  config?: Record<string, unknown>;
  call?: (command: string, params?: Record<string, unknown>) => Promise<unknown>;
} = {}) {
  const events: ProviderEvent[] = [];
  const calls: { command: string; params: Record<string, unknown> | undefined }[] = [];
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      log: () => undefined,
      emit: (event: ProviderEvent) => events.push(event),
    },
    closed: false,
    state: options.state ?? {},
    config: options.config ?? { cwd: "/tmp" },
    models: [],
    modelRecords: options.records ?? [],
    proc: {
      call: vi.fn(async (command: string, params?: Record<string, unknown>) => {
        calls.push({ command, params });
        return options.call ? options.call(command, params) : {};
      }),
    },
  });
  const configs = () => events.filter((event): event is ConfigEvent => event.type === "session.config");
  return { session, events, calls, configs };
}

function settingIds(config: { settings?: readonly { id: string }[] }): string[] {
  return (config.settings ?? []).map((setting) => setting.id);
}

test("unsupported model: no service tier, no fastMode toggle", () => {
  const records: OmoModelRecord[] = [{ provider: "x", id: "deepseek", api: "openai-completions" }];
  expect(serviceTierSupported(records, "x/deepseek")).toBe(false);

  const { session } = harness({ records, state: { model: { provider: "x", id: "deepseek" } } });
  expect(settingIds(session.configState())).not.toContain("fastMode");
});

test("supported model: service tier and fastMode toggle with current value", () => {
  const records: OmoModelRecord[] = [
    { provider: "x", id: "gpt-5", api: "openai-codex-responses" },
    { provider: "x", id: "gpt-5-fast" },
  ];
  expect(serviceTierSupported(records, "x/gpt-5")).toBe(true);

  const { session } = harness({
    records,
    state: { model: { provider: "x", id: "gpt-5" }, fastMode: true },
  });
  const config = session.configState();
  expect(settingIds(config)).toContain("fastMode");
  expect(config.settings?.find((setting) => setting.id === "fastMode")).toMatchObject({ value: true });
});

test("configure on unsupported model skips set_fast_mode but still refreshes state and emits config", async () => {
  const records: OmoModelRecord[] = [{ provider: "x", id: "deepseek", api: "openai-completions" }];
  const { session, calls, configs } = harness({
    records,
    state: { model: { provider: "x", id: "deepseek" } },
  });

  await expect(session.configure({ settings: { fastMode: true } })).resolves.toBeUndefined();
  expect(calls.some((call) => call.command === "set_fast_mode")).toBe(false);
  expect(calls.some((call) => call.command === "get_state")).toBe(true);
  const emitted = configs();
  expect(emitted).toHaveLength(1);
  expect(settingIds(emitted[0]!.config)).not.toContain("fastMode");
});

test("autoCompactionEnabled still reaches set_auto_compaction and the emitted config", async () => {
  const records: OmoModelRecord[] = [{ provider: "x", id: "deepseek", api: "openai-completions" }];
  const { session, calls, configs } = harness({
    records,
    state: { model: { provider: "x", id: "deepseek" }, autoCompactionEnabled: true },
    call: async (command) =>
      command === "get_state"
        ? { model: { provider: "x", id: "deepseek" }, autoCompactionEnabled: false }
        : {},
  });

  await session.configure({ settings: { autoCompactionEnabled: false } });
  expect(calls).toContainEqual({ command: "set_auto_compaction", params: { enabled: false } });
  const [emitted] = configs();
  expect(emitted).toBeDefined();
  expect(emitted!.config.settings?.find((setting) => setting.id === "autoCompactionEnabled")).toMatchObject({
    value: false,
  });
});

test("a -fast sibling under a different provider does not count", () => {
  const records: OmoModelRecord[] = [
    { provider: "x", id: "gpt-5", api: "openai-responses" },
    { provider: "y", id: "gpt-5-fast" },
  ];
  expect(serviceTierSupported(records, "x/gpt-5")).toBe(false);
});
