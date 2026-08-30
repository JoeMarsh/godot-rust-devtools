import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createToolRegistry, validateSchema } from "../scripts/lib/tool-registry.mjs";
import { TOOL_ACTION_CLASSES } from "../scripts/lib/approval-contract.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.dirname(here);

test("plugin launches the MCP server portably with write-only approval prompts", () => {
  const config = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.json"), "utf8"));
  const server = config.mcpServers["godot-rust-devtools"];
  assert.deepEqual(server.args, ["scripts/mcp-server.mjs"]);
  assert.equal(server.cwd, ".");
  assert.equal(server.default_tools_approval_mode, "writes");
});

test("tool registry exposes the intended read and process-control surface", async () => {
  const registry = createToolRegistry();
  try {
    const names = registry.definitions.map(tool => tool.name);
    assert.deepEqual(names, [
      "devtools_status", "lsp_start", "lsp_query", "lsp_diagnostics", "lsp_stop",
      "debug_start", "debug_launch", "debug_breakpoints", "debug_control",
      "debug_inspect", "debug_evaluate", "debug_wait", "debug_stop",
    ]);
    const status = await registry.call("devtools_status", { workspace_root: pluginRoot });
    assert.equal(status.project.root, fsReal(pluginRoot));
    assert.ok(Object.hasOwn(status.toolchain, "rust_analyzer"));
    for (const definition of registry.definitions) {
      assert.equal(definition.annotations.readOnlyHint, TOOL_ACTION_CLASSES[definition.name] === "read");
      assert.equal(definition._meta["godot-rust-devtools/actionClass"], TOOL_ACTION_CLASSES[definition.name]);
    }
    assert.deepEqual(status.approval_contract.exec, [
      "debug_start", "debug_launch", "debug_breakpoints", "debug_control", "debug_evaluate", "debug_stop",
    ]);
  } finally {
    await registry.close();
  }
});

test("schema validation rejects unknown and mistyped inputs", () => {
  const schema = { type: "object", properties: { port: { type: "integer" } }, required: ["port"], additionalProperties: false };
  assert.throws(() => validateSchema(schema, { port: "6005" }), /must be an integer/);
  assert.throws(() => validateSchema(schema, { port: 6005, remote: true }), /not allowed/);
});

test("stdio MCP server completes initialize and tools/list", async t => {
  const child = spawn(process.execPath, [path.join(pluginRoot, "scripts", "mcp-server.mjs")], {
    cwd: pluginRoot,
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
  assert.equal(listed.result.tools.length, 13);
  child.stdin.end();
  await new Promise((resolve, reject) => {
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`MCP server exited ${code}`)));
    child.once("error", reject);
  });
});

function fsReal(target) {
  return fileURLToPath(new URL(`file:///${path.resolve(target).replaceAll("\\", "/")}`));
}
