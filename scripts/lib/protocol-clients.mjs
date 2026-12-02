import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { ContentLengthReader, writeFramedMessage } from "./framed-connection.mjs";
import { fileUri } from "./path-policy.mjs";

function timeoutPromise(ms, message) {
  let timer;
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return { promise, clear: () => clearTimeout(timer) };
}

async function connectTcp(host, port, timeoutMs) {
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out connecting to ${host}:${port}`));
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once("error", error => {
      clearTimeout(timer);
      reject(new Error(`Unable to connect to ${host}:${port}: ${error.message}`));
    });
  });
}

function spawnProtocolProcess(command, args, cwd, environment = {}) {
  return spawn(command, args, {
    cwd,
    env: { ...process.env, ...environment },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

async function reserveLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForSpawnedTcp(child, host, port, timeoutMs, output) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode != null) {
      throw new Error(`Adapter exited before opening ${host}:${port}${output.length ? `: ${output.join(" | ")}` : ""}`);
    }
    try {
      return await connectTcp(host, port, Math.min(500, Math.max(50, deadline - Date.now())));
    } catch {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  throw new Error(`Timed out waiting for adapter on ${host}:${port}${output.length ? `: ${output.join(" | ")}` : ""}`);
}

export class DapClient {
  constructor({ readable, writable, socket = null, child = null, label = "DAP" }) {
    this.readable = readable;
    this.writable = writable;
    this.socket = socket;
    this.child = child;
    this.label = label;
    this.sequence = 1;
    this.pending = new Map();
    this.events = [];
    this.waiters = new Set();
    this.stderr = [];
    this.closed = false;
    this.reader = new ContentLengthReader();

    readable.on("data", chunk => this.reader.push(chunk));
    readable.on("end", () => {
      if (!child) this.#failAll(new Error(`${label} connection ended`));
    });
    readable.on("error", error => this.#failAll(error));
    this.reader.on("message", message => this.#handleMessage(message));
    this.reader.on("error", error => this.#failAll(error));

    if (child) {
      child.stderr.on("data", chunk => this.#recordStderr(chunk.toString("utf8")));
      child.once("error", error => this.#failAll(error));
      child.once("exit", (code, signal) => {
        const detail = this.stderr.length ? `; stderr: ${this.stderr.slice(-10).join(" | ")}` : "";
        this.#failAll(new Error(`${label} exited (code=${code}, signal=${signal || "none"})${detail}`));
      });
    }
  }

  static async connect({ host, port, timeoutMs = 5000, label = "DAP TCP" }) {
    const socket = await connectTcp(host, port, timeoutMs);
    return new DapClient({ readable: socket, writable: socket, socket, label });
  }

  static spawn({ command, args = [], cwd, environment = {}, label = "DAP adapter" }) {
    const child = spawnProtocolProcess(command, args, cwd, environment);
    return new DapClient({ readable: child.stdout, writable: child.stdin, child, label });
  }

  static async spawnTcp({ command, args = [], cwd, environment = {}, timeoutMs = 10000, label = "DAP TCP adapter" }) {
    const host = "127.0.0.1";
    const port = await reserveLoopbackPort();
    const resolvedArgs = args.map(arg => String(arg).replaceAll("${port}", String(port)));
    const child = spawnProtocolProcess(command, resolvedArgs, cwd, environment);
    const output = [];
    const record = chunk => {
      for (const line of chunk.toString("utf8").split(/\r?\n/).filter(Boolean)) output.push(line);
      if (output.length > 50) output.splice(0, output.length - 50);
    };
    child.stdout.on("data", record);
    child.stderr.on("data", record);
    let socket;
    try {
      socket = await waitForSpawnedTcp(child, host, port, timeoutMs, output);
    } catch (error) {
      if (child.exitCode == null && !child.killed) child.kill();
      throw error;
    }
    const client = new DapClient({ readable: socket, writable: socket, socket, child, label });
    client.adapterOutput = output;
    return client;
  }

  request(command, args = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error(`${this.label} is closed`));
    const seq = this.sequence++;
    const message = { seq, type: "request", command, arguments: args };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`${this.label} request timed out: ${command}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(seq, { command, resolve, reject, timer });
      try {
        writeFramedMessage(this.writable, message);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(seq);
        reject(error);
      }
    });
  }

  async waitForEvent(eventNames, timeoutMs = 10000, predicate = null) {
    const names = new Set(Array.isArray(eventNames) ? eventNames : [eventNames]);
    const index = this.events.findIndex(event => names.has(event.event) && (!predicate || predicate(event)));
    if (index >= 0) return this.events.splice(index, 1)[0];

    const waiter = {};
    const timeout = timeoutPromise(timeoutMs, `Timed out waiting for DAP event: ${[...names].join(", ")}`);
    const eventPromise = new Promise(resolve => {
      Object.assign(waiter, { names, predicate, resolve });
      this.waiters.add(waiter);
    });
    try {
      return await Promise.race([eventPromise, timeout.promise]);
    } finally {
      timeout.clear();
      this.waiters.delete(waiter);
    }
  }

  drainEvents(limit = 100) {
    const count = Math.max(0, Math.min(Number(limit) || 100, 500));
    return this.events.splice(0, count);
  }

  async finishDisconnect(timeoutMs = 5000) {
    if (this.child && this.child.exitCode == null && this.child.signalCode == null) {
      await new Promise((resolve, reject) => {
        const finish = () => { clearTimeout(timer); this.child.off("exit", finish); resolve(); };
        const timer = setTimeout(() => {
          this.child.off("exit", finish);
          reject(new Error("Adapter did not exit after disconnect; retained rather than force-killing a debugger with a possibly live debuggee"));
        }, timeoutMs);
        this.child.once("exit", finish);
        if (this.socket) this.socket.end();
        else this.writable.end();
      });
    }
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.socket?.destroy();
    if (this.child && this.child.exitCode == null && !this.child.killed) this.child.kill();
    this.#failAll(new Error(`${this.label} closed`));
  }

  #recordStderr(text) {
    for (const line of text.split(/\r?\n/).filter(Boolean)) this.stderr.push(line);
    if (this.stderr.length > 50) this.stderr.splice(0, this.stderr.length - 50);
  }

  #handleMessage(message) {
    if (message?.type === "response") {
      const pending = this.pending.get(message.request_seq);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.request_seq);
      if (message.success === false) {
        pending.reject(new Error(message.message || `${pending.command} failed`));
      } else {
        pending.resolve(message.body ?? {});
      }
      return;
    }

    if (message?.type === "event") {
      if (message.event === "stopped") this.stoppedThreadId = message.body?.threadId;
      if (["continued", "exited", "terminated"].includes(message.event)) this.stoppedThreadId = null;
      const event = { event: message.event, body: message.body ?? {}, receivedAt: new Date().toISOString() };
      for (const waiter of this.waiters) {
        if (waiter.names.has(event.event) && (!waiter.predicate || waiter.predicate(event))) {
          this.waiters.delete(waiter);
          waiter.resolve(event);
          return;
        }
      }
      this.events.push(event);
      if (this.events.length > 500) this.events.splice(0, this.events.length - 500);
    }
  }

  #failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export class LspClient {
  constructor({ readable, writable, socket = null, child = null, label = "LSP" }) {
    this.readable = readable;
    this.writable = writable;
    this.socket = socket;
    this.child = child;
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.diagnostics = new Map();
    this.diagnosticWaiters = new Set();
    this.openDocuments = new Map();
    this.stderr = [];
    this.closed = false;
    this.root = null;
    this.capabilities = {};
    this.reader = new ContentLengthReader();

    readable.on("data", chunk => this.reader.push(chunk));
    readable.on("end", () => {
      if (!child) this.#failAll(new Error(`${label} connection ended`));
    });
    readable.on("error", error => this.#failAll(error));
    this.reader.on("message", message => this.#handleMessage(message));
    this.reader.on("error", error => this.#failAll(error));

    if (child) {
      child.stderr.on("data", chunk => this.#recordStderr(chunk.toString("utf8")));
      child.once("error", error => this.#failAll(error));
      child.once("exit", (code, signal) => {
        const detail = this.stderr.length ? `; stderr: ${this.stderr.slice(-10).join(" | ")}` : "";
        this.#failAll(new Error(`${label} exited (code=${code}, signal=${signal || "none"})${detail}`));
      });
    }
  }

  static async connect({ host, port, timeoutMs = 5000, label = "LSP TCP" }) {
    const socket = await connectTcp(host, port, timeoutMs);
    return new LspClient({ readable: socket, writable: socket, socket, label });
  }

  static spawn({ command, args = [], cwd, environment = {}, label = "LSP server" }) {
    const child = spawnProtocolProcess(command, args, cwd, environment);
    return new LspClient({ readable: child.stdout, writable: child.stdin, child, label });
  }

  request(method, params = {}, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error(`${this.label} is closed`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label} request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        writeFramedMessage(this.writable, { jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed) throw new Error(`${this.label} is closed`);
    writeFramedMessage(this.writable, { jsonrpc: "2.0", method, params });
  }

  async initialize(root, { clientName = "Codex Godot Rust Devtools" } = {}) {
    this.root = root;
    const result = await this.request("initialize", {
      processId: process.pid,
      clientInfo: { name: clientName, version: "0.1.0" },
      rootUri: fileUri(root),
      workspaceFolders: [{ uri: fileUri(root), name: path.basename(root) }],
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true, symbol: { dynamicRegistration: false } },
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: false },
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: { dynamicRegistration: false },
          references: { dynamicRegistration: false },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          completion: { completionItem: { snippetSupport: false } },
          rename: { prepareSupport: true },
          publishDiagnostics: { relatedInformation: true },
        },
      },
    });
    this.capabilities = result?.capabilities ?? {};
    this.notify("initialized", {});
    return result;
  }

  openDocument(filePath, language) {
    const uri = fileUri(filePath);
    const text = fs.readFileSync(filePath, "utf8");
    const previous = this.openDocuments.get(uri);
    if (previous?.text === text) return uri;
    if (previous) {
      const version = previous.version + 1;
      const sync = this.capabilities.textDocumentSync;
      const kind = typeof sync === "number" ? sync : sync?.change;
      const lines = previous.text.split("\n");
      const change = kind === 2 ? {
        range: { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: lines.at(-1).replace(/\r$/, "").length } }, text,
      } : { text };
      this.diagnostics.delete(uri);
      this.openDocuments.set(uri, { text, version });
      this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [change] });
      return uri;
    }
    const languageId = language || (path.extname(filePath).toLowerCase() === ".rs" ? "rust" : "gdscript");
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
    this.openDocuments.set(uri, { text, version: 1 });
    return uri;
  }

  diagnosticsFor(uri = null) {
    if (uri) return this.diagnostics.get(uri) ?? { uri, diagnostics: [] };
    return [...this.diagnostics.values()];
  }

  async waitForDiagnostics(uri, timeoutMs) {
    if (this.diagnostics.has(uri)) return this.diagnostics.get(uri);
    const waiter = {};
    const timeout = timeoutPromise(timeoutMs, `Timed out waiting for diagnostics: ${uri}`);
    const resultPromise = new Promise(resolve => {
      Object.assign(waiter, { uri, resolve });
      this.diagnosticWaiters.add(waiter);
    });
    try {
      return await Promise.race([resultPromise, timeout.promise]);
    } finally {
      timeout.clear();
      this.diagnosticWaiters.delete(waiter);
    }
  }

  async shutdown() {
    if (this.closed) return;
    try {
      await this.request("shutdown", {}, 3000);
      this.notify("exit", {});
    } catch {}
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.socket?.destroy();
    if (this.child && this.child.exitCode == null && !this.child.killed) this.child.kill();
    this.#failAll(new Error(`${this.label} closed`));
  }

  #recordStderr(text) {
    for (const line of text.split(/\r?\n/).filter(Boolean)) this.stderr.push(line);
    if (this.stderr.length > 50) this.stderr.splice(0, this.stderr.length - 50);
  }

  #respond(id, result, error = null) {
    const response = error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
    writeFramedMessage(this.writable, response);
  }

  #handleMessage(message) {
    if (Object.hasOwn(message, "id") && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || `${pending.method} failed`));
      else pending.resolve(message.result);
      return;
    }

    if (message.method === "textDocument/publishDiagnostics") {
      const current = this.openDocuments.get(message.params.uri);
      if (current && message.params.version != null && message.params.version < current.version) return;
      const payload = { ...message.params, receivedAt: new Date().toISOString() };
      this.diagnostics.set(message.params.uri, payload);
      for (const waiter of this.diagnosticWaiters) {
        if (waiter.uri === message.params.uri) {
          this.diagnosticWaiters.delete(waiter);
          waiter.resolve(payload);
        }
      }
      return;
    }

    if (Object.hasOwn(message, "id") && message.method) {
      switch (message.method) {
        case "workspace/configuration":
          this.#respond(message.id, (message.params?.items ?? []).map(() => null));
          break;
        case "workspace/workspaceFolders":
          this.#respond(message.id, this.root ? [{ uri: fileUri(this.root), name: path.basename(this.root) }] : null);
          break;
        case "client/registerCapability":
        case "client/unregisterCapability":
        case "window/workDoneProgress/create":
          this.#respond(message.id, null);
          break;
        case "workspace/applyEdit":
          this.#respond(message.id, { applied: false, failureReason: "This plugin returns workspace edits for review but does not apply them." });
          break;
        default:
          this.#respond(message.id, null, { code: -32601, message: `Unsupported server request: ${message.method}` });
      }
    }
  }

  #failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
