import { unrealStatus } from "./unreal.mjs";
import { DebugManager } from "./debug-manager.mjs";
import { LspManager } from "./lsp-manager.mjs";
import {
  detectProject,
  findGodotExecutables,
  findClangd,
  findNativeDap,
  findRustAnalyzer,
  probeTcp,
} from "./discovery.mjs";
import { assertLoopbackHost, assertPort, resolveWorkspaceRoot } from "./path-policy.mjs";
import { actionClassForTool, approvalContract } from "./approval-contract.mjs";

const string = { type: "string" };
const sessionId = { type: "string", description: "Stable name for this stateful protocol session." };
const workspaceRoot = { type: "string", description: "Absolute project or repository root; defaults to the task working directory." };
const timeout = { type: "integer", minimum: 1, maximum: 30000 };

function objectSchema(properties, required = []) {
  return { type: "object", properties, required, additionalProperties: false };
}

function tool(name, title, description, inputSchema, handler, annotations) {
  const actionClass = actionClassForTool(name);
  const expectedReadOnly = actionClass === "read";
  if (annotations.readOnlyHint !== expectedReadOnly) {
    throw new Error(`${name} approval annotation does not match its ${actionClass} classification`);
  }
  return {
    name,
    title,
    description,
    inputSchema,
    handler,
    annotations,
    _meta: { "godot-rust-devtools/actionClass": actionClass },
  };
}

export function createToolRegistry() {
  const lsp = new LspManager();
  const debug = new DebugManager();
  const tools = [
    tool(
      "devtools_status",
      "Godot, Unreal and Rust Devtools Status",
      "Discover Godot/Unreal/Rust projects, engine binaries, symbol candidates, clangd, rust-analyzer, native DAP and sessions. Optional Windows process candidates are not authorization to attach.",
      objectSchema({
        workspace_root: workspaceRoot,
        host: { type: "string", default: "127.0.0.1" },
        lsp_port: { type: "integer", default: 6005 },
        dap_port: { type: "integer", default: 6006 },
        engine_root: string,
        include_processes: { type: "boolean", default: false },
      }),
      async args => {
        const root = resolveWorkspaceRoot(args.workspace_root || process.cwd());
        const host = assertLoopbackHost(args.host);
        const lspPort = assertPort(args.lsp_port, 6005);
        const dapPort = assertPort(args.dap_port, 6006);
        const [godotLspReachable, godotDapReachable] = await Promise.all([
          probeTcp(host, lspPort),
          probeTcp(host, dapPort),
        ]);
        return {
          project: detectProject(root),
          unreal: unrealStatus(root, args),
          toolchain: {
            rust_analyzer: findRustAnalyzer(),
            clangd: findClangd(),
            native_dap: findNativeDap(),
            godot_executables: findGodotExecutables(),
          },
          godot_services: {
            host,
            lsp: { port: lspPort, reachable: godotLspReachable },
            dap: { port: dapPort, reachable: godotDapReachable },
          },
          lsp_sessions: lsp.status(),
          debug_sessions: debug.status(),
          approval_contract: approvalContract(),
        };
      },
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ),
    tool(
      "lsp_start",
      "Start Language Server Session",
      "Start Godot TCP LSP, rust-analyzer, or clangd for C++. Rust selects kernel/ when present. C++ requires a compilation database; engine_root and source_roots permit explicit external source inspection.",
      objectSchema({
        session_id: sessionId,
        language: { type: "string", enum: ["godot", "rust", "cpp"] },
        workspace_root: workspaceRoot,
        host: string,
        port: { type: "integer" },
        rust_analyzer_path: string,
        clangd_path: string,
        compile_commands_dir: string,
        engine_root: string,
        source_roots: { type: "array", items: string },
        timeout_ms: timeout,
      }, ["session_id", "language"]),
      args => lsp.start(args),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ),
    tool(
      "lsp_query",
      "Query Language Server",
      "Run a source-navigation query. line and character are zero-based. rename_preview returns a WorkspaceEdit for review and never applies it.",
      objectSchema({
        session_id: sessionId,
        operation: { type: "string", enum: ["hover", "definition", "references", "document_symbols", "workspace_symbols", "completion", "prepare_rename", "rename_preview"] },
        file: string,
        line: { type: "integer", minimum: 0 },
        character: { type: "integer", minimum: 0 },
        query: string,
        new_name: string,
        include_declaration: { type: "boolean" },
        timeout_ms: timeout,
      }, ["session_id", "operation"]),
      args => lsp.query(args),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ),
    tool(
      "lsp_diagnostics",
      "Read Language Server Diagnostics",
      "Return cached diagnostics for a session or open one file and optionally wait up to 30 seconds for its first publishDiagnostics notification.",
      objectSchema({
        session_id: sessionId,
        file: string,
        wait_ms: { type: "integer", minimum: 0, maximum: 30000 },
      }, ["session_id"]),
      args => lsp.diagnostics(args),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ),
    tool(
      "lsp_stop",
      "Stop Language Server Session",
      "Gracefully shut down one named language-server session.",
      objectSchema({ session_id: sessionId }, ["session_id"]),
      args => lsp.stop(args),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ),
    tool(
      "debug_start",
      "Start Debug Adapter Session",
      "Connect to the Godot editor DAP on loopback port 6006 or spawn lldb-dap. Initializes the adapter but does not launch or attach a debuggee.",
      objectSchema({
        session_id: sessionId,
        adapter: { type: "string", enum: ["godot", "lldb"] },
        workspace_root: workspaceRoot,
        host: string,
        port: { type: "integer" },
        lldb_dap_path: string,
        codelldb_path: string,
        liblldb_path: string,
        engine_root: string,
        source_roots: { type: "array", items: string },
        timeout_ms: timeout,
      }, ["session_id", "adapter"]),
      args => debug.start(args),
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ),
    tool(
      "debug_launch",
      "Launch or Attach Debuggee",
      "Launch or attach using an initialized session, install optional initial breakpoints, and complete DAP configuration. Programs and working directories stay inside the workspace, except known UnrealEditor binaries under the engine_root explicitly selected at debug_start. LLDB attach requires an explicit PID. Pass the .uproject as the first UnrealEditor argument.",
      objectSchema({
        session_id: sessionId,
        request: { type: "string", enum: ["launch", "attach"], default: "launch" },
        program: string,
        cwd: string,
        pid: { type: "integer", minimum: 1 },
        args: { type: "array", items: string },
        environment: { type: "object", additionalProperties: { type: "string" } },
        stop_on_entry: { type: "boolean" },
        source_languages: { type: "array", items: { type: "string", enum: ["rust", "cpp", "c"] } },
        platform: string,
        scene: { type: "string", enum: ["main", "current", "custom"] },
        scene_path: string,
        breakpoints: {
          type: "array",
          items: objectSchema({
            kind: { type: "string", enum: ["source", "function"] },
            file: string,
            lines: { type: "array", items: { type: "integer", minimum: 1 } },
            conditions: { type: "array", items: string },
            log_messages: { type: "array", items: string },
            functions: { type: "array", items: string },
          }),
        },
        timeout_ms: timeout,
      }, ["session_id"]),
      args => debug.launch(args),
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ),
    tool(
      "debug_breakpoints",
      "Set Debug Breakpoints",
      "Replace source or function breakpoints in a named debug session. Source files must remain inside the workspace or explicit session source roots.",
      objectSchema({
        session_id: sessionId,
        kind: { type: "string", enum: ["source", "function"], default: "source" },
        file: string,
        lines: { type: "array", items: { type: "integer", minimum: 1 } },
        conditions: { type: "array", items: string },
        log_messages: { type: "array", items: string },
        functions: { type: "array", items: string },
      }, ["session_id"]),
      args => debug.breakpoints(args),
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ),
    tool(
      "debug_control",
      "Control Debuggee Execution",
      "Continue, pause, or step a specific DAP thread. Returns promptly; use debug_wait to collect the next stop or output event.",
      objectSchema({
        session_id: sessionId,
        command: { type: "string", enum: ["continue", "pause", "next", "stepIn", "stepOut"] },
        thread_id: { type: "integer", minimum: 1 },
        single_thread: { type: "boolean" },
        timeout_ms: timeout,
      }, ["session_id", "command", "thread_id"]),
      args => debug.control(args),
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ),
    tool(
      "debug_inspect",
      "Inspect Debugger State",
      "Inspect threads, stack frames, scopes, variables, modules, loaded sources, source content, or exception information without evaluating expressions.",
      objectSchema({
        session_id: sessionId,
        operation: { type: "string", enum: ["threads", "stackTrace", "scopes", "variables", "modules", "loadedSources", "source", "exceptionInfo"] },
        thread_id: { type: "integer", minimum: 1 },
        frame_id: { type: "integer", minimum: 0 },
        variables_reference: { type: "integer", minimum: 1 },
        source_reference: { type: "integer", minimum: 1 },
        start_frame: { type: "integer", minimum: 0 },
        levels: { type: "integer", minimum: 1 },
        start: { type: "integer", minimum: 0 },
        count: { type: "integer", minimum: 1 },
        timeout_ms: timeout,
      }, ["session_id", "operation"]),
      args => debug.inspect(args),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ),
    tool(
      "debug_evaluate",
      "Evaluate Debug Expression",
      "Evaluate an expression in a debug frame. Evaluation can invoke code or mutate program state, so use only when the user has authorized it.",
      objectSchema({
        session_id: sessionId,
        expression: string,
        frame_id: { type: "integer", minimum: 0 },
        context: { type: "string", enum: ["watch", "repl", "hover", "clipboard", "variables"] },
        timeout_ms: timeout,
      }, ["session_id", "expression"]),
      args => debug.evaluate(args),
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ),
    tool(
      "debug_wait",
      "Wait for Debug Events",
      "Drain queued events immediately or wait up to 30 seconds for a matching stopped, output, breakpoint, exited, or terminated event.",
      objectSchema({
        session_id: sessionId,
        event_names: { type: "array", items: string },
        timeout_ms: { type: "integer", minimum: 0, maximum: 30000 },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      }, ["session_id"]),
      args => debug.wait(args),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ),
    tool(
      "debug_stop",
      "Stop Debug Adapter Session",
      "Disconnect and close one debug-adapter session. terminate_debuggee defaults to false so a user-owned editor or game process is preserved.",
      objectSchema({
        session_id: sessionId,
        terminate_debuggee: { type: "boolean", default: false },
        timeout_ms: timeout,
      }, ["session_id"]),
      args => debug.stop(args),
      { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    ),
  ];

  const byName = new Map(tools.map(item => [item.name, item]));
  return {
    definitions: tools.map(({ handler, ...definition }) => definition),
    async call(name, args = {}) {
      const selected = byName.get(name);
      if (!selected) throw new Error(`Unknown tool: ${name}`);
      validateSchema(selected.inputSchema, args, "$arguments");
      return await selected.handler(args);
    },
    async close() {
      await debug.closeAll();
      await lsp.closeAll();
    },
  };
}

export function validateSchema(schema, value, path = "$value") {
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${path} must be one of: ${schema.enum.join(", ")}`);
  if (schema.type === "object") {
    if (value == null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key} is required`);
    }
    for (const [key, item] of Object.entries(value)) {
      const child = schema.properties?.[key];
      if (child) validateSchema(child, item, `${path}.${key}`);
      else if (schema.additionalProperties === false) throw new Error(`${path}.${key} is not allowed`);
      else if (typeof schema.additionalProperties === "object") validateSchema(schema.additionalProperties, item, `${path}.${key}`);
    }
    return;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
    for (let index = 0; index < value.length; index++) validateSchema(schema.items || {}, value[index], `${path}[${index}]`);
    return;
  }
  if (schema.type === "string" && typeof value !== "string") throw new Error(`${path} must be a string`);
  if (schema.type === "boolean" && typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  if (schema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) throw new Error(`${path} must be a number`);
  if (schema.type === "integer" && !Number.isInteger(value)) throw new Error(`${path} must be an integer`);
  if (typeof value === "number") {
    if (schema.minimum != null && value < schema.minimum) throw new Error(`${path} must be at least ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) throw new Error(`${path} must be at most ${schema.maximum}`);
  }
}
