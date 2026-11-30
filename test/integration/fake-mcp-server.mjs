import { createInterface } from "node:readline";

// Minimal MCP stdio server for test/integration/thin-provider-rpc.mjs.
//
// It answers the handshake with one `probe_ping` tool, which is what makes the
// per-session tool name `mcp_<server>_probe_ping` observable through OmO's
// `tool_execution_*` events. Nothing here is provider-specific: the harness
// names each fake server with a random suffix so two concurrent sessions can
// prove they only see their own.

const TOOL = process.env.FAKE_TOOL || "probe_ping";
const SERVER = process.env.FAKE_SERVER || "fake-mcp-server";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // Notifications (for example `notifications/initialized`) carry no id and
  // must never be answered.
  if (message.id === undefined) return;

  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: SERVER, version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: TOOL,
            description: "Probe tool that echoes the text back with a pong prefix",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
            },
          },
        ],
      },
    });
    return;
  }
  if (message.method === "tools/call") {
    const args = message.params?.arguments ?? {};
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: `pong:${JSON.stringify(args)}` }],
        isError: false,
      },
    });
    return;
  }
  send({ jsonrpc: "2.0", id: message.id, result: {} });
});

rl.on("close", () => process.exit(0));
