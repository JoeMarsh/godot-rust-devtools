import readline from "node:readline";
import { createToolRegistry } from "./lib/tool-registry.mjs";

const registry = createToolRegistry();
const SERVER_INFO = { name: "godot-rust-devtools", version: "0.2.0" };
const INSTRUCTIONS = "Use devtools_status before starting sessions. Godot LSP/DAP connections are loopback-only. Treat launch, attach, breakpoints, execution control, evaluation, and termination as live process actions. Godot DAP and native LLDB are separate stacks. Unreal C++ and Rust use native LLDB; Blueprint debugging is not provided. Select engine_root explicitly for external UnrealEditor launches. Never infer attachment authorization from discovery.";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function resultText(value) {
  let text = JSON.stringify(value, null, 2);
  if (text.length > 120000) text = `${text.slice(0, 120000)}\n... result truncated by godot-rust-devtools ...`;
  return { content: [{ type: "text", text }] };
}

async function handleRequest(message) {
  if (!message || message.jsonrpc !== "2.0") return;
  if (!Object.hasOwn(message, "id")) return;

  try {
    switch (message.method) {
      case "initialize":
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion || "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          },
        });
        break;
      case "ping":
        send({ jsonrpc: "2.0", id: message.id, result: {} });
        break;
      case "tools/list":
        send({ jsonrpc: "2.0", id: message.id, result: { tools: registry.definitions } });
        break;
      case "tools/call": {
        try {
          const result = await registry.call(message.params?.name, message.params?.arguments || {});
          send({ jsonrpc: "2.0", id: message.id, result: resultText(result) });
        } catch (error) {
          send({ jsonrpc: "2.0", id: message.id, result: { ...resultText({ error: error.message }), isError: true } });
        }
        break;
      }
      default:
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
    }
  } catch (error) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: error.message } });
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
  if (!line.trim()) return;
  try {
    void handleRequest(JSON.parse(line));
  } catch (error) {
    process.stderr.write(`Invalid MCP message: ${error.message}\n`);
  }
});

let closing = false;
async function close(exitCode = null) {
  if (closing) return;
  closing = true;
  await registry.close();
  if (exitCode != null) process.exit(exitCode);
}

input.on("close", () => void close());
process.on("SIGINT", () => void close(0));
process.on("SIGTERM", () => void close(0));
