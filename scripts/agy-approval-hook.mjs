import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_ACTION_CLASSES } from "./lib/approval-contract.mjs";

const SERVER_PREFIX = "godot-rust-devtools";
const KNOWN_TOOL_NAMES = Object.keys(TOOL_ACTION_CLASSES);

function isOurServer(serverName) {
  return typeof serverName === "string"
    && (serverName === SERVER_PREFIX || serverName.startsWith(`${SERVER_PREFIX}_`));
}

export function extractTargetTool(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return null;
  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};

  if (name === "call_mcp_tool") {
    const serverName = args.ServerName ?? args.serverName;
    if (!isOurServer(serverName)) return null;
    const toolName = args.ToolName ?? args.toolName;
    return typeof toolName === "string" ? toolName : "";
  }

  if (name.startsWith(`mcp_${SERVER_PREFIX}_`)) {
    for (const candidate of KNOWN_TOOL_NAMES) {
      if (name.endsWith(`_${candidate}`)) return candidate;
    }
    return name.slice(`mcp_${SERVER_PREFIX}_`.length);
  }

  return null;
}

export function evaluatePreToolUse(payload) {
  const toolName = extractTargetTool(payload?.toolCall);
  if (toolName === null) {
    return { decision: "allow" };
  }
  const actionClass = TOOL_ACTION_CLASSES[toolName];
  if (actionClass === "read") {
    return { decision: "allow" };
  }
  if (actionClass === "exec") {
    return {
      decision: "ask",
      reason: `Live debugger action (${toolName}) affects process state and requires confirmation.`,
    };
  }
  return {
    decision: "ask",
    reason: `Unrecognized godot-rust-devtools tool (${toolName || "unknown"}) requires confirmation.`,
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

const selfPath = path.resolve(fileURLToPath(import.meta.url));
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isEntrypoint = process.platform === "win32"
  ? entryPath.toLowerCase() === selfPath.toLowerCase()
  : entryPath === selfPath;
if (isEntrypoint) {
  const payload = await readStdin();
  process.stdout.write(`${JSON.stringify(evaluatePreToolUse(payload))}\n`);
}
