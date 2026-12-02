import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { unrealStatus, resolveEngineRoot, resolveDebugProgram, sourceRoots, resolveSource, compilationDatabase } from "../scripts/lib/unreal.mjs";
import { DebugManager } from "../scripts/lib/debug-manager.mjs";
import { LspManager } from "../scripts/lib/lsp-manager.mjs";
import { DapClient, LspClient } from "../scripts/lib/protocol-clients.mjs";

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "game-devtools-test-"));
  const root = path.join(base, "project with spaces");
  const engine = path.join(base, "Unreal", "Engine");
  const executable = process.platform === "win32" ? "Binaries/Win64/UnrealEditor.exe"
    : process.platform === "darwin" ? "Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor" : "Binaries/Linux/UnrealEditor";
  const write = (file, text = "") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return fs.realpathSync.native(file); };
  write(path.join(root, "Example.uproject"), JSON.stringify({ EngineAssociation: "5.8" }));
  write(path.join(root, "Source", "Example.cpp"), "int value() { return 42; }\n");
  write(path.join(engine, "Build", "Build.version"), "{}");
  const program = write(path.join(engine, executable));
  const externalSource = write(path.join(engine, "Source", "Core.cpp"), "int core;\n");
  const unrelated = write(path.join(engine, "Binaries", "other.exe"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, root: fs.realpathSync.native(root), engine: fs.realpathSync.native(engine), program, externalSource, unrelated, write };
}

test("Unreal discovery resolves the selected engine without silently selecting among projects", t => {
  const f = fixture(t);
  f.write(path.join(f.root, "Second.uproject"), "{}");
  f.write(path.join(f.root, "Broken.uproject"), "invalid");
  const status = unrealStatus(f.root, { engine_root: path.dirname(f.engine) });
  assert.equal(status.projects.length, 3);
  assert.match(status.projects.find(p => p.file.endsWith("Broken.uproject")).error, /JSON|Unexpected/);
  assert.equal(status.engines[0].root, f.engine);
  assert.deepEqual(status.engines[0].programs, [f.program]);
  assert.equal(status.compilation_database, null);
  assert.throws(() => resolveEngineRoot(f.root));
});

test("only explicit engine editor binaries may launch outside the workspace", t => {
  const f = fixture(t);
  assert.throws(() => resolveDebugProgram(f.root, f.program, null), /escapes/);
  assert.equal(resolveDebugProgram(f.root, f.program, f.engine), f.program);
  assert.throws(() => resolveDebugProgram(f.root, f.unrelated, f.engine), /known UnrealEditor/);
  assert.throws(() => resolveSource(f.root, sourceRoots(f.root), f.externalSource), /outside/);
  assert.equal(resolveSource(f.root, sourceRoots(f.root, [], f.engine), f.externalSource), f.externalSource);
  assert.throws(() => resolveSource(f.root, sourceRoots(f.root, [], f.engine), f.unrelated), /outside/);
});

test("source root containment resolves junctions before accepting a path", t => {
  const f = fixture(t);
  fs.symlinkSync(path.dirname(f.unrelated), path.join(f.root, "escape"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => resolveSource(f.root, sourceRoots(f.root), "escape/other.exe"), /outside/);
  assert.throws(() => resolveDebugProgram(f.root, "escape/other.exe", null), /escapes/);
});

test("clangd requires the requested compilation database and uses C++ document identity", async t => {
  const f = fixture(t);
  const manager = new LspManager();
  await assert.rejects(manager.start({ session_id: "cpp", language: "cpp", workspace_root: f.root }), /compile_commands.json/);
  const database = f.write(path.join(f.root, "build", "compile_commands.json"), "[]");
  assert.equal(compilationDatabase(f.root, "build"), database);
  assert.throws(() => compilationDatabase(f.root, "missing"));
  let spawnOptions;
  let document;
  const client = { initialize: async () => ({ capabilities: {} }), diagnostics: new Map(), stderr: [],
    openDocument: (file, language) => { document = { file, language }; return "file:///test"; },
    request: async () => ({ contents: "int value()" }), shutdown: async () => {} };
  t.mock.method(LspClient, "spawn", options => { spawnOptions = options; return client; });
  await manager.start({ session_id: "cpp", language: "cpp", workspace_root: f.root, clangd_path: process.execPath, compile_commands_dir: "build", engine_root: f.engine });
  assert.ok(spawnOptions.args.includes(`--compile-commands-dir=${path.dirname(database)}`));
  await manager.query({ session_id: "cpp", operation: "hover", file: f.externalSource });
  assert.equal(document.language, "cpp");
  assert.equal(document.file, f.externalSource);
  await manager.closeAll();
});

test("native editor launch uses the workspace cwd, both languages, engine source breakpoints and detach", async t => {
  const f = fixture(t);
  const requests = [];
  const client = { events: [], stderr: [], request: async (method, args) => { requests.push({ method, args }); return {}; },
    waitForEvent: async () => ({ event: "initialized" }), close: () => {}, finishDisconnect: async () => {} };
  t.mock.method(DapClient, "spawnTcp", async () => client);
  t.mock.method(DapClient, "spawn", () => client);
  const manager = new DebugManager();
  await manager.start({ session_id: "editor", adapter: "lldb", workspace_root: f.root, engine_root: f.engine, codelldb_path: process.execPath, liblldb_path: process.execPath });
  await manager.launch({ session_id: "editor", program: f.program, args: [path.join(f.root, "Example.uproject"), "-nosound", "-unattended"], breakpoints: [{ file: f.externalSource, lines: [1] }] });
  const launch = requests.find(r => r.method === "launch").args;
  assert.equal(launch.program, f.program);
  assert.equal(launch.cwd, f.root);
  assert.deepEqual(launch.sourceLanguages, ["rust", "cpp"]);
  assert.equal(requests.find(r => r.method === "setBreakpoints").args.source.path, f.externalSource);
  client.stoppedThreadId = 9;
  await manager.stop({ session_id: "editor" });
  if (process.platform === "win32") {
    const resumed = requests.findIndex(r => r.method === "continue");
    assert.ok(resumed >= 0 && resumed < requests.findIndex(r => r.method === "disconnect"));
    assert.equal(requests[resumed].args.threadId, 9);
  }
  assert.equal(requests.find(r => r.method === "disconnect").args.terminateDebuggee, false);
});

test("failed detach retains the session and does not kill its adapter", async t => {
  const f = fixture(t);
  let closed = false;
  let fail = true;
  const client = { events: [], stderr: [], request: async method => {
    if (method === "disconnect" && fail) throw new Error("detach refused");
    return {};
  }, waitForEvent: async () => ({ event: "initialized" }), close: () => { closed = true; }, finishDisconnect: async () => { closed = true; } };
  t.mock.method(DapClient, "spawnTcp", async () => client);
  t.mock.method(DapClient, "spawn", () => client);
  const manager = new DebugManager();
  await manager.start({ session_id: "attached", adapter: "lldb", workspace_root: f.root, codelldb_path: process.execPath, liblldb_path: process.execPath });
  await manager.launch({ session_id: "attached", request: "attach", pid: 123 });
  const result = await manager.stop({ session_id: "attached" });
  assert.equal(result.stopped, false);
  assert.equal(result.disconnect_error, "detach refused");
  assert.equal(closed, false);
  assert.equal(manager.status().length, 1);
  fail = false;
  await manager.closeAll();
  assert.equal(closed, true);
  assert.equal(manager.status().length, 0);
});
