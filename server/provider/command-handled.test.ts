import { expect, test, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

import { OmoSession } from "./omo-session.js";

type TurnEvent = Extract<ProviderEvent, { type: "session.turn" }>;

interface HarnessOptions {
  /** What OmO's prompt response resolves to, already unwrapped from `data`. */
  prompt?: Record<string, unknown>;
}

/**
 * A prompt answered as `handled` is what a local slash command (`/todo`) looks
 * like: OmO consumed the input and starts no run, so no agent_end is coming.
 */
function harness(options: HarnessOptions = {}) {
  const events: ProviderEvent[] = [];
  const call = vi.fn(async (command: string) => {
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

const completed = (events: ProviderEvent[]): TurnEvent[] =>
  events.filter(
    (event): event is TurnEvent => event.type === "session.turn" && event.state === "completed",
  );

test("a handled prompt completes its turn without a model turn", async () => {
  const { session, events, call } = harness({ prompt: { disposition: "handled" } });

  session.prompt("client-1", "/todo", [], false);
  await vi.waitFor(() => expect(completed(events)).toHaveLength(1));

  // The prompt response is the completion signal: no agent_end was delivered.
  expect(call).toHaveBeenCalledWith("prompt", { message: "/todo" }, 86_400_000);
  const started = events.find(
    (event): event is TurnEvent => event.type === "session.turn" && event.state === "started",
  );
  expect(started?.turnId).toMatch(/^turn-[0-9a-f]{8}-1$/);
  const [turn] = completed(events);
  expect(turn?.turnId).toBe(started?.turnId);
  // A command-only turn ran no model, so it has no timing rows to show.
  expect(turn && "metrics" in turn).toBe(false);
});

test("a started prompt leaves the turn open until agent_end", async () => {
  const { session, events } = harness({ prompt: { disposition: "started" } });

  session.prompt("client-1", "hello", [], false);
  await Promise.resolve();
  await Promise.resolve();
  expect(completed(events)).toHaveLength(0);

  session["handleEvent"]({ type: "agent_end" });
  expect(completed(events)).toHaveLength(1);
});

test("the command's notify becomes a session notice carrying its text", async () => {
  const { session, events } = harness();

  session["handleUiRequest"]({
    type: "extension_ui_request",
    id: "ui-1",
    method: "notify",
    message: "todo text",
    notifyType: "info",
  });

  const notice = events.find(
    (event): event is Extract<ProviderEvent, { type: "session.notice" }> => event.type === "session.notice",
  );
  expect(notice?.notice.title).toBe("todo text");
  expect(notice?.notice.severity).toBe("info");
});

test("an agent_end after a handled completion does not complete the turn twice", async () => {
  const { session, events } = harness({ prompt: { disposition: "handled" } });

  session.prompt("client-1", "/todo", [], false);
  await vi.waitFor(() => expect(completed(events)).toHaveLength(1));

  session["handleEvent"]({ type: "agent_end" });
  expect(completed(events)).toHaveLength(1);
});
