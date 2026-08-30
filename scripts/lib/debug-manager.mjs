import path from "node:path";
import { findNativeDap } from "./discovery.mjs";
import { DapClient } from "./protocol-clients.mjs";
import {
  assertLoopbackHost,
  assertPort,
  assertSessionId,
  resolveInsideRoot,
  resolveWorkspaceRoot,
} from "./path-policy.mjs";

export class DebugManager {
  constructor() {
    this.sessions = new Map();
  }

  async start(options) {
    const id = assertSessionId(options.session_id);
    if (this.sessions.has(id)) throw new Error(`Debug session already exists: ${id}`);
    const root = resolveWorkspaceRoot(options.workspace_root || process.cwd());
    const adapter = options.adapter;
    if (!["godot", "lldb"].includes(adapter)) throw new Error(`Unsupported debug adapter: ${adapter}`);

    let client;
    let transport;
    if (adapter === "godot") {
      const host = assertLoopbackHost(options.host);
      const port = assertPort(options.port, 6006);
      client = await DapClient.connect({ host, port, timeoutMs: options.timeout_ms || 5000, label: `Godot DAP ${host}:${port}` });
      transport = { type: "tcp", host, port };
    } else {
      const nativeAdapter = findNativeDap(options);
      if (!nativeAdapter) throw new Error("No complete native DAP runtime was found; install CodeLLDB or provide lldb-dap with liblldb");
      if (nativeAdapter.flavor === "codelldb") {
        client = await DapClient.spawnTcp({
          command: nativeAdapter.command,
          args: ["--port", "${port}", "--liblldb", nativeAdapter.library],
          cwd: root,
          timeoutMs: options.timeout_ms || 10000,
          label: "CodeLLDB",
        });
        transport = { type: "tcp-child", command: nativeAdapter.command, library: nativeAdapter.library };
      } else {
        client = DapClient.spawn({ command: nativeAdapter.command, cwd: root, label: "lldb-dap" });
        transport = { type: "stdio", command: nativeAdapter.command };
      }
    }

    try {
      const capabilities = await client.request("initialize", {
        clientID: "codex-godot-rust-devtools",
        clientName: "Codex Godot Rust Devtools",
        adapterID: adapter === "godot" ? "godot" : "lldb",
        locale: "en-US",
        linesStartAt1: true,
        columnsStartAt1: true,
        pathFormat: "path",
        supportsVariableType: true,
        supportsVariablePaging: true,
        supportsRunInTerminalRequest: false,
        supportsMemoryReferences: true,
        supportsProgressReporting: false,
      });
      const session = {
        id,
        adapter,
        root,
        client,
        transport,
        capabilities,
        state: "initialized",
        startedAt: new Date().toISOString(),
      };
      this.sessions.set(id, session);
      return this.#describe(session);
    } catch (error) {
      const stderr = client.stderr.slice(-10).join(" | ");
      client.close();
      throw new Error(stderr ? `${error.message}; stderr: ${stderr}` : error.message);
    }
  }

  async launch(options) {
    const session = this.#get(options.session_id);
    if (session.state !== "initialized") throw new Error(`Session ${session.id} is already configured`);
    const request = options.request || "launch";
    if (!["launch", "attach"].includes(request)) throw new Error(`Unsupported debug request: ${request}`);

    let requestArgs;
    if (session.adapter === "godot") {
      if (request === "attach") {
        requestArgs = {};
      } else {
        requestArgs = {
          project: session.root,
          noDebug: false,
          platform: options.platform || "host",
          scene: options.scene || "main",
          playArgs: Array.isArray(options.args) ? options.args.map(String) : [],
        };
        if (options.scene_path) {
          requestArgs.scene = resolveInsideRoot(session.root, options.scene_path, { kind: "file" });
        }
      }
    } else if (request === "attach") {
      const pid = Number(options.pid);
      if (!Number.isInteger(pid) || pid <= 0) throw new Error("A positive pid is required for LLDB attach");
      requestArgs = { pid };
      if (options.program) requestArgs.program = resolveInsideRoot(session.root, options.program, { kind: "file" });
    } else {
      if (!options.program) throw new Error("program is required for LLDB launch");
      const program = resolveInsideRoot(session.root, options.program, { kind: "file" });
      const cwd = options.cwd ? resolveInsideRoot(session.root, options.cwd, { kind: "directory" }) : path.dirname(program);
      requestArgs = {
        program,
        cwd,
        args: Array.isArray(options.args) ? options.args.map(String) : [],
        env: normalizeEnvironment(options.environment),
        stopOnEntry: options.stop_on_entry === true,
        sourceLanguages: ["rust"],
      };
    }

    const initializedWait = session.client.waitForEvent("initialized", options.timeout_ms || 15000);
    const executionPromise = session.client.request(request, requestArgs, options.timeout_ms || 30000).then(
      response => ({ response, error: null }),
      error => ({ response: null, error }),
    );
    await initializedWait;
    for (const group of options.breakpoints || []) {
      await this.#setBreakpoints(session, group);
    }
    await session.client.request("configurationDone", {}, options.timeout_ms || 15000);
    const execution = await executionPromise;
    if (execution.error) throw execution.error;
    session.state = request === "launch" ? "launched" : "attached";
    return { ...this.#describe(session), request, response: execution.response };
  }

  async breakpoints(options) {
    const session = this.#get(options.session_id);
    const response = await this.#setBreakpoints(session, options);
    return { session_id: session.id, response };
  }

  async control(options) {
    const session = this.#get(options.session_id);
    const command = options.command;
    const supported = new Set(["continue", "pause", "next", "stepIn", "stepOut"]);
    if (!supported.has(command)) throw new Error(`Unsupported debug control command: ${command}`);
    const threadId = Number(options.thread_id);
    if (!Number.isInteger(threadId) || threadId <= 0) throw new Error("thread_id must be a positive integer");
    const args = { threadId };
    if (command === "continue") args.singleThread = options.single_thread === true;
    const response = await session.client.request(command, args, options.timeout_ms || 10000);
    return { session_id: session.id, command, response };
  }

  async inspect(options) {
    const session = this.#get(options.session_id);
    const operation = options.operation;
    let args;
    switch (operation) {
      case "threads":
      case "modules":
      case "loadedSources":
        args = {};
        break;
      case "stackTrace":
        args = { threadId: positiveInteger(options.thread_id, "thread_id"), startFrame: options.start_frame || 0, levels: options.levels || 50 };
        break;
      case "scopes":
        args = { frameId: nonNegativeInteger(options.frame_id, "frame_id") };
        break;
      case "variables":
        args = { variablesReference: positiveInteger(options.variables_reference, "variables_reference") };
        if (options.start != null) args.start = nonNegativeInteger(options.start, "start");
        if (options.count != null) args.count = positiveInteger(options.count, "count");
        break;
      case "source":
        args = { sourceReference: positiveInteger(options.source_reference, "source_reference") };
        break;
      case "exceptionInfo":
        args = { threadId: positiveInteger(options.thread_id, "thread_id") };
        break;
      default:
        throw new Error(`Unsupported debug inspection operation: ${operation}`);
    }
    const response = await session.client.request(operation, args, options.timeout_ms || 10000);
    return { session_id: session.id, operation, response };
  }

  async evaluate(options) {
    const session = this.#get(options.session_id);
    if (!String(options.expression || "").trim()) throw new Error("expression is required");
    const args = { expression: String(options.expression), context: options.context || "repl" };
    if (options.frame_id != null) args.frameId = nonNegativeInteger(options.frame_id, "frame_id");
    const response = await session.client.request("evaluate", args, options.timeout_ms || 10000);
    return { session_id: session.id, response };
  }

  async wait(options) {
    const session = this.#get(options.session_id);
    const timeoutMs = Math.max(0, Math.min(Number(options.timeout_ms) || 0, 30000));
    if (timeoutMs === 0) {
      return { session_id: session.id, events: session.client.drainEvents(options.limit || 100) };
    }
    const names = options.event_names?.length ? options.event_names : ["stopped", "terminated", "exited", "output", "breakpoint"];
    const event = await session.client.waitForEvent(names, timeoutMs);
    return { session_id: session.id, event, queued_events: session.client.drainEvents(options.limit || 50) };
  }

  async stop(options) {
    const session = this.#get(options.session_id);
    this.sessions.delete(session.id);
    let disconnectError = null;
    try {
      if (session.state !== "initialized") {
        await session.client.request("disconnect", {
          restart: false,
          terminateDebuggee: options.terminate_debuggee === true,
          suspendDebuggee: false,
        }, options.timeout_ms || 5000);
      }
    } catch (error) {
      disconnectError = error.message;
    } finally {
      session.client.close();
    }
    return { session_id: session.id, stopped: true, terminate_debuggee: options.terminate_debuggee === true, disconnect_error: disconnectError };
  }

  status() {
    return [...this.sessions.values()].map(session => this.#describe(session));
  }

  closeAll() {
    for (const session of this.sessions.values()) session.client.close();
    this.sessions.clear();
  }

  async #setBreakpoints(session, options) {
    const kind = options.kind || "source";
    if (kind === "function") {
      const names = options.functions || [];
      if (!Array.isArray(names) || names.length === 0) throw new Error("functions is required for function breakpoints");
      return await session.client.request("setFunctionBreakpoints", {
        breakpoints: names.map(name => ({ name: String(name) })),
      });
    }
    if (kind !== "source") throw new Error(`Unsupported breakpoint kind: ${kind}`);
    if (!options.file) throw new Error("file is required for source breakpoints");
    const file = resolveInsideRoot(session.root, options.file, { kind: "file" });
    const lines = options.lines || [];
    if (!Array.isArray(lines)) throw new Error("lines must be an array");
    const conditions = options.conditions || [];
    const logMessages = options.log_messages || [];
    return await session.client.request("setBreakpoints", {
      source: { name: path.basename(file), path: file },
      breakpoints: lines.map((line, index) => ({
        line: positiveInteger(line, `lines[${index}]`),
        ...(conditions[index] ? { condition: String(conditions[index]) } : {}),
        ...(logMessages[index] ? { logMessage: String(logMessages[index]) } : {}),
      })),
      sourceModified: false,
    });
  }

  #get(id) {
    const normalized = assertSessionId(id);
    const session = this.sessions.get(normalized);
    if (!session) throw new Error(`Unknown debug session: ${normalized}`);
    return session;
  }

  #describe(session) {
    return {
      session_id: session.id,
      adapter: session.adapter,
      root: session.root,
      transport: session.transport,
      state: session.state,
      started_at: session.startedAt,
      capabilities: session.capabilities,
      queued_events: session.client.events.length,
      stderr_tail: session.client.stderr.slice(-10),
    };
  }
}

function normalizeEnvironment(environment) {
  if (!environment) return {};
  if (typeof environment !== "object" || Array.isArray(environment)) throw new Error("environment must be an object of string values");
  return Object.fromEntries(Object.entries(environment).map(([key, value]) => [String(key), String(value)]));
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new Error(`${name} must be a positive integer`);
  return number;
}

function nonNegativeInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(`${name} must be a non-negative integer`);
  return number;
}
