import { expect, test, vi } from "vitest";
import type { ProviderCommand, ProviderEvent } from "@getpaseo/plugin/server/provider";

import { type OmoCommandRecord, OmoSession, promptCommand, toProviderCommands } from "./omo-session.js";

type CommandsEvent = Extract<ProviderEvent, { type: "session.commands" }>;

const FOO: OmoCommandRecord[] = [
  { name: "commit", description: "Commit the staged changes", source: "extension", syntax: "slash" },
  { name: "skill:foo", description: "The foo skill", source: "skill", syntax: "dollar" },
];

function harness(commands: OmoCommandRecord[]) {
  const events: ProviderEvent[] = [];
  const logs: string[] = [];
  const call = vi.fn(async (command: string) => {
    if (command === "get_available_models") return { models: [] };
    if (command === "get_commands") return { commands };
    throw new Error(`unexpected command ${command}`);
  });
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: { paseoSessionId: "agent-1", log: (message: string) => logs.push(message), emit: (event: ProviderEvent) => events.push(event) },
    closed: false,
    models: [],
    state: {},
    commands: [],
    config: { cwd: "/tmp" },
    proc: { call, stop: vi.fn() },
  });
  return { session, events, logs };
}

function published(events: ProviderEvent[]): ProviderCommand[] {
  const event = events.find((candidate): candidate is CommandsEvent => candidate.type === "session.commands");
  if (!event) throw new Error("no session.commands event");
  return event.commands;
}

test("every dollar skill is published once, named without its skill: prefix", async () => {
  const skills = Array.from({ length: 40 }, (_, index) => ({
    name: `skill:s${index}`,
    description: `Skill ${index}`,
    source: "skill",
    syntax: "dollar",
  }));
  const { session, events } = harness(skills);

  await session["refreshCatalog"]();
  expect(session["commands"]).toHaveLength(40);
  session["publishCommands"]();

  const skillRows = published(events).filter((command) => command.kind === "skill");
  expect(skillRows.map((command) => command.name)).toEqual(skills.map((_, index) => `s${index}`));
});

test("$foo, $skill:foo and /skill:foo all reach OmO as the same skill prompt", () => {
  expect(promptCommand(FOO, "$foo", "")).toBe("$foo");
  expect(promptCommand(FOO, "$skill:foo", "")).toBe("$foo");
  expect(promptCommand(FOO, "/skill:foo", "")).toBe("$foo");
  expect(promptCommand(FOO, "$foo", "arg")).toBe("$foo arg");
  expect(promptCommand(FOO, "$skill:foo", "arg")).toBe("$foo arg");
  expect(promptCommand(FOO, "/skill:foo", "arg")).toBe("$foo arg");
});

test("ordinary commands keep their /name mapping and unknown names still go through", () => {
  expect(promptCommand(FOO, "commit", "")).toBe("/commit");
  expect(promptCommand(FOO, "commit", "--fix")).toBe("/commit --fix");
  expect(promptCommand(FOO, "/commit", "")).toBe("/commit");
  expect(promptCommand(FOO, "bar", "")).toBe("/bar");
  expect(promptCommand(FOO, "bar", "baz")).toBe("/bar baz");
});

test("compact and autocompact are published exactly once as commands", async () => {
  const { session, events } = harness([...FOO, { name: "compact", description: "Mine", syntax: "slash" }]);

  await session["refreshCatalog"]();
  session["publishCommands"]();

  const commands = published(events);
  expect(commands.filter((command) => command.name === "compact")).toEqual([
    { name: "compact", description: "Mine", kind: "command" },
  ]);
  expect(commands.filter((command) => command.name === "autocompact")).toEqual([
    { name: "autocompact", description: "Toggle automatic compaction", kind: "command" },
  ]);
});

test("an ambiguous base name follows the published kind, and skill: still forces the skill", () => {
  const commandFirst: OmoCommandRecord[] = [
    { name: "foo", description: "Slash foo", syntax: "slash" },
    { name: "skill:foo", description: "The foo skill", source: "skill", syntax: "dollar" },
  ];
  expect(toProviderCommands(commandFirst)[0]).toEqual({ name: "foo", description: "Slash foo", kind: "command" });
  expect(promptCommand(commandFirst, "/foo", "")).toBe("/foo");
  expect(promptCommand(commandFirst, "foo", "")).toBe("/foo");
  expect(promptCommand(commandFirst, "/foo", "arg")).toBe("/foo arg");
  expect(promptCommand(commandFirst, "/skill:foo", "")).toBe("$foo");
  expect(promptCommand(commandFirst, "skill:foo", "arg")).toBe("$foo arg");
  expect(promptCommand(commandFirst, "$foo", "")).toBe("$foo");

  const skillFirst: OmoCommandRecord[] = [
    { name: "skill:bar", description: "The bar skill", source: "skill", syntax: "dollar" },
    { name: "bar", description: "Slash bar", syntax: "slash" },
  ];
  expect(toProviderCommands(skillFirst)[0]).toEqual({ name: "bar", description: "The bar skill", kind: "skill" });
  expect(promptCommand(skillFirst, "/bar", "")).toBe("$bar");
});

test("skill rows carry kind skill and no published name repeats", () => {
  const records: OmoCommandRecord[] = [
    { name: "skill:foo", description: "The foo skill", source: "skill", syntax: "dollar" },
    // A slash command sharing a skill's base name: the first row wins.
    { name: "foo", description: "Slash foo", syntax: "slash" },
    { name: "skill:foo", description: "The foo skill again", source: "skill", syntax: "dollar" },
    { name: "skill:commit", description: "Commit skill", syntax: "dollar" },
  ];
  const logs: string[] = [];

  const commands = toProviderCommands(records, (message) => logs.push(message));

  expect(commands.filter((command) => command.kind === "skill")).toEqual([
    { name: "foo", description: "The foo skill", kind: "skill" },
    { name: "commit", description: "Commit skill", kind: "skill" },
  ]);
  const names = commands.map((command) => command.name);
  expect(new Set(names).size).toBe(names.length);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("foo");
});
