import path from "node:path";
import { compilationDatabase, resolveEngineRoot, resolveSource, sourceRoots } from "./unreal.mjs";
import { findClangd, findRustAnalyzer, selectRustRoot } from "./discovery.mjs";
import { LspClient } from "./protocol-clients.mjs";
import {
  assertLoopbackHost,
  assertPort,
  assertSessionId,
  fileUri,
  resolveInsideRoot,
  resolveWorkspaceRoot,
} from "./path-policy.mjs";

export class LspManager {
  constructor() {
    this.sessions = new Map();
  }

  async start(options) {
    const id = assertSessionId(options.session_id);
    if (this.sessions.has(id)) throw new Error(`LSP session already exists: ${id}`);
    const requestedRoot = resolveWorkspaceRoot(options.workspace_root || process.cwd());
    const language = options.language;
    if (!["godot", "rust", "cpp"].includes(language)) throw new Error(`Unsupported LSP language: ${language}`);

    const engineRoot = options.engine_root ? resolveEngineRoot(options.engine_root) : null;
    const allowedRoots = sourceRoots(requestedRoot, options.source_roots, engineRoot);
    let client;
    let root = requestedRoot;
    let transport;
    if (language === "godot") {
      const host = assertLoopbackHost(options.host);
      const port = assertPort(options.port, 6005);
      client = await LspClient.connect({ host, port, timeoutMs: options.timeout_ms || 5000, label: `Godot LSP ${host}:${port}` });
      transport = { type: "tcp", host, port };
    } else if (language === "cpp") {
      const database = compilationDatabase(root, options.compile_commands_dir);
      if (!database) throw new Error("C++ requires compile_commands.json. Generate it for the Unreal target with UnrealBuildTool -Mode=GenerateClangDatabase or provide compile_commands_dir inside the workspace.");
      const command = findClangd(options.clangd_path);
      if (!command) throw new Error("clangd was not found; set CLANGD_PATH or pass clangd_path");
      const args = [`--compile-commands-dir=${path.dirname(database)}`, "--background-index=false", "--clang-tidy=false"];
      client = LspClient.spawn({ command, args, cwd: root, label: "clangd" });
      transport = { type: "stdio", command, args, compilation_database: database };
    } else {
      root = selectRustRoot(requestedRoot);
      const command = findRustAnalyzer(options.rust_analyzer_path);
      if (!command) throw new Error("rust-analyzer was not found; set RUST_ANALYZER_PATH or pass rust_analyzer_path");
      client = LspClient.spawn({ command, cwd: root, label: "rust-analyzer" });
      transport = { type: "stdio", command };
    }

    try {
      const initializeResult = await client.initialize(root);
      const session = {
        id,
        language,
        root,
        requestedRoot,
        sourceRoots: language === "rust" ? sourceRoots(root, options.source_roots, engineRoot) : allowedRoots,
        client,
        transport,
        startedAt: new Date().toISOString(),
      };
      this.sessions.set(id, session);
      return this.#describe(session, { capabilities: initializeResult?.capabilities ?? {} });
    } catch (error) {
      const stderr = client.stderr.slice(-10).join(" | ");
      client.close();
      throw new Error(stderr ? `${error.message}; stderr: ${stderr}` : error.message);
    }
  }

  async query(options) {
    const session = this.#get(options.session_id);
    const operation = options.operation;
    let method;
    let params;

    if (operation === "workspace_symbols") {
      method = "workspace/symbol";
      params = { query: options.query || "" };
    } else {
      if (!options.file) throw new Error(`file is required for ${operation}`);
      const filePath = resolveSource(session.root, session.sourceRoots, options.file);
      const uri = session.client.openDocument(filePath, session.language === "godot" ? "gdscript" : session.language);
      const position = {
        line: nonNegativeInteger(options.line, "line"),
        character: nonNegativeInteger(options.character, "character"),
      };
      const textDocument = { uri };

      switch (operation) {
        case "hover":
          method = "textDocument/hover";
          params = { textDocument, position };
          break;
        case "definition":
          method = "textDocument/definition";
          params = { textDocument, position };
          break;
        case "references":
          method = "textDocument/references";
          params = { textDocument, position, context: { includeDeclaration: options.include_declaration !== false } };
          break;
        case "document_symbols":
          method = "textDocument/documentSymbol";
          params = { textDocument };
          break;
        case "completion":
          method = "textDocument/completion";
          params = { textDocument, position };
          break;
        case "prepare_rename":
          method = "textDocument/prepareRename";
          params = { textDocument, position };
          break;
        case "rename_preview":
          if (!options.new_name) throw new Error("new_name is required for rename_preview");
          method = "textDocument/rename";
          params = { textDocument, position, newName: options.new_name };
          break;
        default:
          throw new Error(`Unsupported LSP operation: ${operation}`);
      }
    }

    const result = await session.client.request(method, params, options.timeout_ms || 20000);
    return { session_id: session.id, operation, result };
  }

  async diagnostics(options) {
    const session = this.#get(options.session_id);
    if (!options.file) {
      return { session_id: session.id, diagnostics: session.client.diagnosticsFor() };
    }
    const filePath = resolveSource(session.root, session.sourceRoots, options.file);
    const uri = session.client.openDocument(filePath, session.language === "godot" ? "gdscript" : session.language);
    const waitMs = Math.max(0, Math.min(Number(options.wait_ms) || 0, 30000));
    let diagnostics = session.client.diagnosticsFor(uri);
    if (waitMs > 0 && !session.client.diagnostics.has(uri)) {
      diagnostics = await session.client.waitForDiagnostics(uri, waitMs);
    }
    return { session_id: session.id, file: filePath, diagnostics };
  }

  async stop(options) {
    const session = this.#get(options.session_id);
    this.sessions.delete(session.id);
    await session.client.shutdown();
    return { session_id: session.id, stopped: true };
  }

  status() {
    return [...this.sessions.values()].map(session => this.#describe(session));
  }

  async closeAll() {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map(session => session.client.shutdown()));
  }

  #get(id) {
    const normalized = assertSessionId(id);
    const session = this.sessions.get(normalized);
    if (!session) throw new Error(`Unknown LSP session: ${normalized}`);
    return session;
  }

  #describe(session, extra = {}) {
    return {
      session_id: session.id,
      language: session.language,
      root: session.root,
      source_roots: session.sourceRoots,
      transport: session.transport,
      started_at: session.startedAt,
      diagnostics_documents: session.client.diagnostics.size,
      stderr_tail: session.client.stderr.slice(-10),
      ...extra,
    };
  }
}

function nonNegativeInteger(value, name) {
  const number = Number(value ?? 0);
  if (!Number.isInteger(number) || number < 0) throw new Error(`${name} must be a zero-based non-negative integer`);
  return number;
}
