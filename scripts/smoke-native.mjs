import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createToolRegistry } from "./lib/tool-registry.mjs";

if (process.platform !== "win32") throw new Error("This MSVC/PDB smoke requires Windows, rustc, clangd and a Visual Studio developer shell.");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "game-devtools-native-"));
const tools = createToolRegistry();
let debugStarted = false;
let pid;
const launchMode = process.argv.includes("--launch");
const report = { fixture: root, mode: launchMode ? "launch" : "attach", checks: [] };
const call = (name, args = {}) => tools.call(name, args);
const build = (command, args) => {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 60000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`${command}: ${result.error?.message || result.stderr || result.stdout}`);
};
const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };

try {
  const rust = path.join(root, "kernel.rs");
  const cpp = path.join(root, "main.cpp");
  fs.writeFileSync(rust, '#[no_mangle]\npub extern "C" fn kernel_value(input: i32) -> i32 {\n    std::fs::write("fixture.pid", std::process::id().to_string()).unwrap();\n    let result = input * 3;\n    result\n}\n');
  fs.writeFileSync(cpp, 'extern "C" __declspec(dllimport) int kernel_value(int);\nextern "C" __declspec(dllimport) void __stdcall Sleep(unsigned long);\nint main() {\n    Sleep(5000);\n    volatile int answer = kernel_value(7);\n    Sleep(5000);\n    return answer == 21 ? 0 : 1;\n}\n');
  build("rustc", ["--crate-type", "cdylib", "-g", "-C", "opt-level=0", "-o", "kernel.dll", rust]);
  build("cl.exe", ["/nologo", "/Zi", "/Od", "/EHsc", "/Fe:host.exe", cpp, "kernel.dll.lib", "kernel32.lib", "/link", "/DEBUG:FULL"]);
  fs.writeFileSync(path.join(root, "compile_commands.json"), JSON.stringify([{ directory: root, file: cpp, arguments: ["clang++", "-std=c++17", "-fms-extensions", "-c", cpp] }]));
  await call("lsp_start", { session_id: "cpp", language: "cpp", workspace_root: root });
  const hover = await call("lsp_query", { session_id: "cpp", operation: "hover", file: cpp, line: 4, character: 17 });
  assert.match(JSON.stringify(hover.result), /answer/);
  fs.writeFileSync(cpp, fs.readFileSync(cpp, "utf8") + '\nint broken = "wrong";\n');
  const diagnostics = await call("lsp_diagnostics", { session_id: "cpp", file: cpp, wait_ms: 15000 });
  assert.match(JSON.stringify(diagnostics), /cannot|incompatible|initialize/i);
  report.checks.push("Real clangd hover and diagnostics after an on-disk edit");
  await call("lsp_stop", { session_id: "cpp" });
  fs.writeFileSync(cpp, fs.readFileSync(cpp, "utf8").replace('\nint broken = "wrong";\n', ""));

  await call("debug_start", { session_id: "native", adapter: "lldb", workspace_root: root });
  debugStarted = true;
  if (!launchMode) {
    const owned = spawn(path.join(root, "host.exe"), [], { cwd: root, stdio: "ignore", windowsHide: true });
    pid = owned.pid;
  }
  await call("debug_launch", { session_id: "native", ...(launchMode ? {} : { request: "attach", pid }), program: "host.exe", breakpoints: [{ file: cpp, lines: [5] }, { file: rust, lines: [4] }], timeout_ms: 30000 });
  const stop = async () => {
    const result = await call("debug_wait", { session_id: "native", event_names: ["stopped"], timeout_ms: 30000 });
    for (const event of [result.event, ...result.queued_events]) {
      if (event?.event === "process") pid = event.body.systemProcessId;
    }
    return result.event.body.threadId;
  };
  let thread = await stop();
  const cppStack = await call("debug_inspect", { session_id: "native", operation: "stackTrace", thread_id: thread });
  assert.match(JSON.stringify(cppStack.response.stackFrames[0]), /main.cpp/);
  report.checks.push("C++ source breakpoint resolved and hit");
  await call("debug_control", { session_id: "native", command: "continue", thread_id: thread });
  thread = await stop();
  const rustStack = await call("debug_inspect", { session_id: "native", operation: "stackTrace", thread_id: thread });
  assert.match(JSON.stringify(rustStack.response.stackFrames[0]), /kernel.rs/);
  assert.match(JSON.stringify(rustStack.response.stackFrames), /main.cpp/);
  const scopes = await call("debug_inspect", { session_id: "native", operation: "scopes", frame_id: rustStack.response.stackFrames[0].id });
  const variables = await call("debug_inspect", { session_id: "native", operation: "variables", variables_reference: scopes.response.scopes[0].variablesReference });
  assert.ok(variables.response.variables.some(value => value.name === "input" && /7/.test(value.value)));
  report.checks.push("Rust DLL source breakpoint, input=7 and mixed C++/Rust native stack");
  await call("debug_control", { session_id: "native", command: "next", thread_id: thread });
  await stop();
  report.checks.push("Native single-step stop");
  const modules = await call("debug_inspect", { session_id: "native", operation: "modules" });
  assert.match(JSON.stringify(modules), /kernel.dll/);
  pid = Number(fs.readFileSync(path.join(root, "fixture.pid"), "utf8"));
  report.before_detach = { pid, alive: alive() };
  const detached = await call("debug_stop", { session_id: "native" });
  debugStarted = false;
  assert.equal(detached.disconnect_error, null);
  assert.ok(alive(), "Detach must preserve the debuggee");
  report.checks.push("Module inspection and detach preserves the owned process");
  const deadline = Date.now() + 15000;
  while (alive() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(!alive(), "Detached fixture must resume and exit normally");
  report.checks.push("Detached fixture exits after its bounded wait");
} finally {
  if (debugStarted) await call("debug_stop", { session_id: "native", terminate_debuggee: true }).catch(() => {});
  await tools.close();
  if (pid && alive()) process.kill(pid);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
