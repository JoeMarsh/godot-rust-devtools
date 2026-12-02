import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { TOOL_ACTION_CLASSES } from "../scripts/lib/approval-contract.mjs";
import { evaluatePreToolUse } from "../scripts/agy-approval-hook.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.dirname(here);

test("Antigravity plugin manifest uses valid schema fields and matches plugin identity", () => {
  const manifest = JSON.parse(readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"));
  const allowedKeys = new Set([
    "$schema",
    "name",
    "displayName",
    "version",
    "description",
    "logo",
    "suggestedPrompts",
    "skills",
    "disabled",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
  ]);
  for (const key of Object.keys(manifest)) {
    assert.ok(allowedKeys.has(key), `Unexpected plugin.json field: ${key}`);
  }
  assert.equal(manifest.name, "godot-rust-devtools");
  assert.equal(manifest.version, "0.2.0");
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
});

test("Antigravity mcp_config.json uses PLUGIN_ROOT and launches the MCP server", async t => {
  const config = JSON.parse(readFileSync(path.join(pluginRoot, "mcp_config.json"), "utf8"));
  const server = config.mcpServers.devtools;
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${PLUGIN_ROOT}/scripts/mcp-server.mjs"]);
  assert.equal("default_tools_approval_mode" in server, false);

  const resolvedArgs = server.args.map(arg => arg.replaceAll("${PLUGIN_ROOT}", pluginRoot));
  const child = spawn(process.execPath, resolvedArgs, {
    cwd: path.dirname(pluginRoot),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => child.kill());

  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const queue = [];
  const waiters = [];
  lines.on("line", line => {
    const value = JSON.parse(line);
    const waiter = waiters.shift();
    if (waiter) waiter(value);
    else queue.push(value);
  });
  const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => waiters.push(resolve));

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  const initialized = await next();
  assert.equal(initialized.result.serverInfo.name, "godot-rust-devtools");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  const listed = await next();
  assert.equal(listed.result.tools.length, Object.keys(TOOL_ACTION_CLASSES).length);
  child.stdin.end();
  await new Promise((resolve, reject) => {
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`MCP server exited ${code}`)));
    child.once("error", reject);
  });
});

test("Antigravity approval hook enforces the read-vs-exec split without affecting other MCP servers", () => {
  for (const [toolName, actionClass] of Object.entries(TOOL_ACTION_CLASSES)) {
    const result = evaluatePreToolUse({
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "godot-rust-devtools_devtools", ToolName: toolName, Arguments: {} },
      },
    });
    if (actionClass === "read") {
      assert.equal(result.decision, "allow", `Expected allow for read tool ${toolName}`);
    } else {
      assert.equal(result.decision, "ask", `Expected ask for exec tool ${toolName}`);
      assert.match(result.reason, new RegExp(toolName));
    }
  }

  const eagerExec = evaluatePreToolUse({
    toolCall: { name: "mcp_godot-rust-devtools_devtools_debug_launch", args: {} },
  });
  assert.equal(eagerExec.decision, "ask");

  const eagerRead = evaluatePreToolUse({
    toolCall: { name: "mcp_godot-rust-devtools_devtools_devtools_status", args: {} },
  });
  assert.equal(eagerRead.decision, "allow");

  const unrelatedServer = evaluatePreToolUse({
    toolCall: {
      name: "call_mcp_tool",
      args: { ServerName: "Blender", ToolName: "execute_blender_code", Arguments: {} },
    },
  });
  assert.equal(unrelatedServer.decision, "allow");

  const unknownTool = evaluatePreToolUse({
    toolCall: {
      name: "call_mcp_tool",
      args: { ServerName: "godot-rust-devtools_devtools", ToolName: "future_exec_tool", Arguments: {} },
    },
  });
  assert.equal(unknownTool.decision, "ask");
});

test("Antigravity hooks.json command executes cleanly via the platform shell", () => {
  const hooks = JSON.parse(readFileSync(path.join(pluginRoot, "hooks.json"), "utf8"));
  const preToolUse = hooks["godot-rust-devtools-approval"]?.PreToolUse?.[0];
  assert.ok(preToolUse);
  assert.equal(preToolUse.matcher, "call_mcp_tool|mcp_.*");
  const command = preToolUse.hooks[0].command;

  const shell = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
  const payload = JSON.stringify({
    hookEventName: "PreToolUse",
    toolCall: {
      id: "toolu_test",
      name: "call_mcp_tool",
      args: { ServerName: "godot-rust-devtools_devtools", ToolName: "debug_launch", Arguments: {} },
    },
  });

  const run = spawnSync(shell, shellArgs, {
    cwd: pluginRoot,
    input: payload,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.equal(output.decision, "ask");
  assert.match(output.reason, /debug_launch/);
});
