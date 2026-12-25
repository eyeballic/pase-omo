import { expect, test, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

import { createOmoProvider } from "./provider.js";
import { OmoSession } from "./omo-session.js";

type TimelineItemEvent = Extract<ProviderEvent, { type: "timeline.item" }>;

interface HarnessOptions {
  call?: (command: string, params?: Record<string, unknown>) => Promise<unknown>;
  request?: (command: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<{
    type: "response";
    command: string;
    success: boolean;
    data?: unknown;
    error?: string;
    errorCode?: string;
  }>;
}

function harness(options: HarnessOptions = {}) {
  const events: ProviderEvent[] = [];
  const call = options.call ?? (async () => ({}));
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
    taskStates: new Map(),
    pendingUserEchoes: [],
    pendingTodoItems: undefined,
    todoCardReady: undefined,
    state: {},
    config: { cwd: "/tmp" },
    proc: {
      call: vi.fn(call),
      request: vi.fn(
        options.request ??
          (async (command: string, params?: Record<string, unknown>) => ({
            type: "response" as const,
            command,
            success: true,
            data: await call(command, params),
          })),
      ),
      stop: vi.fn(),
      whenExited: Promise.resolve(),
      notify: vi.fn(),
    },
  });
  return { session, events };
}

function timeline(events: ProviderEvent[]): TimelineItemEvent[] {
  return events.filter((event): event is TimelineItemEvent => event.type === "timeline.item");
}

function userEntries(items: TimelineItemEvent[]) {
  return items.flatMap((event) => (event.item.type === "user_message" ? [event.item] : []));
}

function appendUserEntry(entryId: string, text: string): Record<string, unknown> {
  return {
    type: "message",
    id: entryId,
    parentId: "parent",
    message: { role: "user", content: text },
    inputSource: "rpc",
  };
}

test("a submitted prompt gains OmO's entry id once its entry is appended", () => {
  const { session, events } = harness();
  session.prompt("client-1", "First question", [], false);

  const [row] = userEntries(timeline(events));
  expect(row).toEqual({
    type: "user_message",
    id: expect.stringMatching(/^user-[0-9a-f]{8}-1$/),
    text: "First question",
    clientMessageId: "client-1",
  });

  session["handleEntryAppended"](appendUserEntry("entry-1", "First question"));

  expect(userEntries(timeline(events)).at(-1)).toEqual({
    type: "user_message",
    // A fresh id: the daemon drops a repeated snapshot under the original id
    // before it can reconcile it with the submitted prompt.
    id: `${typeof row?.id === "string" ? row.id : ""}-entry`,
    text: "First question",
    clientMessageId: "client-1",
    messageId: "entry-1",
    revertToken: "entry-1",
  });
});

test("entries are matched to prompts in submission order even with identical text", () => {
  const { session, events } = harness();
  session.prompt("client-1", "Same question", [], false);
  session.prompt("client-2", "Same question", [], false);

  session["handleEntryAppended"](appendUserEntry("entry-1", "Same question"));
  session["handleEntryAppended"](appendUserEntry("entry-2", "Same question"));

  const echoes = userEntries(timeline(events)).filter((item) => item.messageId !== undefined);
  expect(echoes.map((item) => [item.clientMessageId, item.messageId])).toEqual([
    ["client-1", "entry-1"],
    ["client-2", "entry-2"],
  ]);
});

test("an entry for another message leaves the prompt waiting", () => {
  const { session, events } = harness();
  session.prompt("client-1", "Mine", [], false);
  const before = timeline(events).length;

  session["handleEntryAppended"](appendUserEntry("entry-x", "Not mine"));
  session["handleEntryAppended"]({ type: "custom", id: "custom-1", parentId: "parent" });

  expect(timeline(events)).toHaveLength(before);
});

test("a prompt that is only harness XML still carries its entry identity", () => {
  const { session, events } = harness();
  const prompt = "<omo-senpi-task>background result</omo-senpi-task>";
  session.prompt("client-1", prompt, [], false);
  expect(userEntries(timeline(events))).toEqual([]);

  session["handleEntryAppended"](appendUserEntry("entry-1", prompt));

  const [echo] = userEntries(timeline(events));
  // No prose bubble was published, so the echo carries the prompt itself; the
  // daemon reconciles it with the submitted row instead of drawing it.
  expect(echo).toMatchObject({ messageId: "entry-1", revertToken: "entry-1", clientMessageId: "client-1" });
});

test("revert moves OmO's leaf to the parent of the target entry and releases the child", async () => {
  const request = vi.fn(async () => ({
    type: "response" as const,
    command: "navigate_tree",
    success: true,
    data: { outcome: "navigated", leafId: "before-entry-1" },
  }));
  const { session } = harness({ request });
  session["activeTurnId"] = "turn-0123abcd-1";

  await session.revert("entry-1");

  expect(request).toHaveBeenCalledWith("navigate_tree", { entryId: "entry-1" }, 60_000);
  expect(session.proc.stop).toHaveBeenCalledTimes(1);
  expect(session.isSuspended).toBe(true);
  expect(session["activeTurnId"]).toBeNull();
});

test("revert waits out a response OmO is still finishing", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      type: "response",
      command: "navigate_tree",
      success: false,
      error: "Wait for the current response to finish before navigating the session tree.",
      errorCode: "streaming",
    })
    .mockResolvedValueOnce({
      type: "response",
      command: "navigate_tree",
      success: true,
      data: { outcome: "navigated", leafId: "before-entry-1" },
    });
  const { session } = harness({ request });

  await session.revert("entry-1");

  expect(request).toHaveBeenCalledTimes(2);
  expect(session.isSuspended).toBe(true);
});

test("revert refuses an entry OmO did not navigate to", async () => {
  const request = vi.fn(async () => ({
    type: "response" as const,
    command: "navigate_tree",
    success: true,
    data: { outcome: "cancelled", leafId: "entry-2" },
  }));
  const { session } = harness({ request });

  await expect(session.revert("entry-1")).rejects.toThrow("OmO refused to rewind to entry entry-1");
  expect(session.proc.stop).not.toHaveBeenCalled();
});

test("revert needs an entry id", async () => {
  const { session } = harness();
  await expect(session.revert(undefined)).rejects.toThrow("entry id");
  await expect(session.revert("")).rejects.toThrow("entry id");
  expect(session.proc.request).not.toHaveBeenCalled();
});

test("replayed user messages keep the entry ids the rewind menu needs", async () => {
  const entries = [
    { type: "model_change", id: "root", parentId: null },
    { type: "message", id: "u1", parentId: "root", message: { role: "user", content: "First question" } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      message: { role: "assistant", content: [{ type: "text", text: "First answer" }] },
    },
    { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "Second question" } },
    {
      type: "message",
      id: "a2",
      parentId: "u2",
      message: { role: "assistant", content: [{ type: "text", text: "Second answer" }] },
    },
    // Left behind when the conversation was rewound: on the tree, not the branch.
    { type: "message", id: "abandoned", parentId: "u1", message: { role: "user", content: "Abandoned" } },
  ];
  const call = vi.fn(async (command: string) => {
    if (command === "get_entries") return { entries, leafId: "a2" };
    if (command === "get_messages") {
      return {
        messages: [
          { role: "user", content: "First question" },
          { role: "assistant", content: [{ type: "text", text: "First answer" }] },
          { role: "user", content: "Second question" },
          { role: "assistant", content: [{ type: "text", text: "Second answer" }] },
        ],
      };
    }
    throw new Error(`unexpected command ${command}`);
  });
  const { session, events } = harness({ call });

  await session["replay"]();

  expect(userEntries(timeline(events))).toEqual([
    {
      type: "user_message",
      id: "replay-user-1",
      text: "First question",
      messageId: "u1",
      revertToken: "u1",
    },
    {
      type: "user_message",
      id: "replay-user-3",
      text: "Second question",
      messageId: "u2",
      revertToken: "u2",
    },
  ]);
});

test("the provider negotiates conversation rewind and nothing else", async () => {
  const connection = await createOmoProvider().connect({
    versions: [1],
    capabilities: [
      "session.revert.conversation",
      "session.revert.files",
      "session.revert.both",
      "session.persistence",
    ],
  });

  expect(connection.capabilities).toContain("session.revert.conversation");
  expect(connection.capabilities).not.toContain("session.revert.files");
  expect(connection.capabilities).not.toContain("session.revert.both");
});
