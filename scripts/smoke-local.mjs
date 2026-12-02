import { DebugManager } from "./lib/debug-manager.mjs";
import { LspManager } from "./lib/lsp-manager.mjs";
import { resolveWorkspaceRoot } from "./lib/path-policy.mjs";

const root = resolveWorkspaceRoot(process.argv[2] || process.cwd());
const lsp = new LspManager();
const debug = new DebugManager();
const report = { root, rust_lsp: null, lldb_dap: null };

try {
  report.rust_lsp = await lsp.start({ session_id: "smoke-rust", language: "rust", workspace_root: root });
  await lsp.stop({ session_id: "smoke-rust" });
} catch (error) {
  report.rust_lsp = { error: error.message };
}

try {
  report.lldb_dap = await debug.start({ session_id: "smoke-lldb", adapter: "lldb", workspace_root: root });
  await debug.stop({ session_id: "smoke-lldb" });
} catch (error) {
  report.lldb_dap = { error: error.message };
}

await lsp.closeAll();
await debug.closeAll();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

if (report.rust_lsp?.error || report.lldb_dap?.error) process.exitCode = 1;
