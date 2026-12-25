import { expect, test, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

import { OmoSession } from "./omo-session.js";

type TimelineItemEvent = Extract<ProviderEvent, { type: "timeline.item" }>;

interface HarnessOptions {
  /** What OmO's prompt response resolves to, already unwrapped from `data`. */
  prompt?: Record<string, unknown>;
  call?: (command: string, params?: Record<string, unknown>) => Promise<unknown>;
}

/**
 * A session harness whose `prompt` reply and other RPC calls are scripted.
 */
function harness(options: HarnessOptions = {}) {
  const events: ProviderEvent[] = [];
  const call = vi.fn(async (command: string) => {
    if (options.call) return options.call(command);
    if (command === "prompt") return options.prompt ?? {};
    if (command === "get_session_stats") return { contextUsage: null };
    throw new Error(`unexpected OmO call: ${command}`);
  });
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      log: () => undefined,
      emit: (event: ProviderEvent) => events.push(event),
    },
    closed: false,
    suspended: false,
    hasMessages: false,
    turnSeq: 0,
    messageSeq: 0,
    activeTurnId: null,
    textBuffers: new Map(),
    flushTimers: new Map(),
    toolCalls: new Map(),
    pendingUi: new Map(),
    pendingUserEchoes: [],
    pendingTodoItems: undefined,
    lastTodoSignature: undefined,
    todoCardReady: undefined,
    state: {},
    config: { cwd: "/tmp" },
    proc: { call, stop: vi.fn(), notify: vi.fn(), whenExited: Promise.resolve() },
  });
  return { session, events, call };
}

function userRows(events: ProviderEvent[]): Array<{ id: string; text: string }> {
  return events.flatMap((event) => {
    if (event.type !== "timeline.item") return [];
    const item = event.item;
    return item.type === "user_message" ? [{ id: item.id, text: item.text }] : [];
  });
}

function timeline(events: ProviderEvent[]): TimelineItemEvent[] {
  return events.filter((event): event is TimelineItemEvent => event.type === "timeline.item");
}

test("a manual-continue dot draws no user row but still sends the prompt", () => {
  const { session, events, call } = harness({ prompt: { disposition: "finished" } });
  session["hasMessages"] = true;

  session.prompt("c1", ".", [], false);

  expect(userRows(events).some((row) => row.text === ".")).toBe(false);
  expect(call).toHaveBeenCalledWith("prompt", { message: "." }, 86_400_000);
  expect(events.some((event) => event.type === "session.prompt_result")).toBe(true);
  expect(
    events.some((event) => event.type === "session.turn" && event.state === "started"),
  ).toBe(true);
});

test("a dot in an empty session is an ordinary message", () => {
  const { session, events } = harness();

  session.prompt("c1", ".", [], false);

  expect(userRows(events)).toEqual([{ id: expect.stringMatching(/^user-[0-9a-f]{8}-1$/), text: "." }]);
});

test("a dot that carries an image is an ordinary message", () => {
  const { session, events, call } = harness();
  session["hasMessages"] = true;

  session.prompt("c1", ".", [{ data: "aGk=", mimeType: "image/png" }], false);

  expect(userRows(events)).toEqual([{ id: expect.stringMatching(/^user-[0-9a-f]{8}-1$/), text: "." }]);
  expect(call).toHaveBeenCalledWith("prompt", { message: ".", images: [{ data: "aGk=", mimeType: "image/png" }] }, 86_400_000);
});

test("a non-dot prompt still publishes its user row on a session with messages", () => {
  const { session, events } = harness();
  session["hasMessages"] = true;

  session.prompt("c1", "hello", [], false);

  expect(userRows(events)).toEqual([{ id: expect.stringMatching(/^user-[0-9a-f]{8}-1$/), text: "hello" }]);
});

test("replay marks a replayed conversation as having messages", async () => {
  const entries = [
    { type: "model_change", id: "root", parentId: null },
    {
      type: "message",
      id: "a1",
      parentId: "root",
      message: { role: "assistant", content: [{ type: "text", text: "First answer" }] },
    },
  ];
  const { session, events } = harness({
    call: async (command) => {
      if (command === "get_entries") return { entries, leafId: "a1" };
      if (command === "get_messages") return { messages: [{ role: "assistant", content: "First answer" }] };
      throw new Error(`unexpected command ${command}`);
    },
  });

  await session["replay"]();

  expect(session["hasMessages"]).toBe(true);
  expect(timeline(events)).toHaveLength(1);
});
