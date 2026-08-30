import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ContentLengthReader, writeFramedMessage } from "../scripts/lib/framed-connection.mjs";
import { DapClient, LspClient } from "../scripts/lib/protocol-clients.mjs";
import { fileUri } from "../scripts/lib/path-policy.mjs";

async function listen(handler) {
  const server = net.createServer(socket => {
    const reader = new ContentLengthReader();
    socket.on("data", chunk => reader.push(chunk));
    reader.on("message", message => handler(socket, message));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, port: server.address().port };
}

test("DapClient correlates responses and consumes events", async t => {
  let adapterSequence = 1;
  const { server, port } = await listen((socket, message) => {
    if (message.type !== "request") return;
    writeFramedMessage(socket, {
      seq: adapterSequence++,
      type: "response",
      request_seq: message.seq,
      command: message.command,
      success: true,
      body: message.command === "threads" ? { threads: [{ id: 1, name: "Main" }] } : { supportsConfigurationDoneRequest: true },
    });
    if (message.command === "initialize") {
      writeFramedMessage(socket, { seq: adapterSequence++, type: "event", event: "initialized", body: {} });
    }
  });
  t.after(() => server.close());

  const client = await DapClient.connect({ host: "127.0.0.1", port });
  t.after(() => client.close());
  const capabilities = await client.request("initialize", {});
  assert.equal(capabilities.supportsConfigurationDoneRequest, true);
  assert.equal((await client.waitForEvent("initialized", 1000)).event, "initialized");
  assert.deepEqual(await client.request("threads", {}), { threads: [{ id: 1, name: "Main" }] });
});

test("DapClient spawns and connects to a TCP adapter", async t => {
  const adapterSource = String.raw`
    const net = require("node:net");
    const port = Number(process.argv[1]);
    const server = net.createServer(socket => {
      let buffer = Buffer.alloc(0);
      socket.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        const header = buffer.subarray(0, headerEnd).toString("ascii");
        const length = Number(/Content-Length:\s*(\d+)/i.exec(header)[1]);
        const start = headerEnd + 4;
        if (buffer.length < start + length) return;
        const request = JSON.parse(buffer.subarray(start, start + length).toString("utf8"));
        const response = Buffer.from(JSON.stringify({ seq: 1, type: "response", request_seq: request.seq, command: request.command, success: true, body: { tcp: true } }), "utf8");
        socket.write(Buffer.concat([Buffer.from("Content-Length: " + response.length + "\r\n\r\n", "ascii"), response]));
      });
    });
    server.listen(port, "127.0.0.1");
  `;
  const client = await DapClient.spawnTcp({
    command: process.execPath,
    args: ["-e", adapterSource, "${port}"],
    cwd: process.cwd(),
    timeoutMs: 3000,
  });
  t.after(() => client.close());
  assert.deepEqual(await client.request("initialize", {}), { tcp: true });
});

test("LspClient initializes, opens a document, receives diagnostics, and queries", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-rust-devtools-lsp-"));
  const file = path.join(root, "main.rs");
  fs.writeFileSync(file, "fn main() {}\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const { server, port } = await listen((socket, message) => {
    if (message.method === "initialize") {
      writeFramedMessage(socket, { jsonrpc: "2.0", id: message.id, result: { capabilities: { hoverProvider: true } } });
    } else if (message.method === "initialized") {
      writeFramedMessage(socket, {
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: fileUri(file), diagnostics: [{ severity: 2, message: "test warning" }] },
      });
    } else if (message.method === "textDocument/hover") {
      writeFramedMessage(socket, { jsonrpc: "2.0", id: message.id, result: { contents: "hover result" } });
    } else if (message.method === "shutdown") {
      writeFramedMessage(socket, { jsonrpc: "2.0", id: message.id, result: null });
    }
  });
  t.after(() => server.close());

  const client = await LspClient.connect({ host: "127.0.0.1", port });
  t.after(() => client.close());
  await client.initialize(root);
  const uri = client.openDocument(file, "rust");
  assert.equal((await client.waitForDiagnostics(uri, 1000)).diagnostics[0].message, "test warning");
  const hover = await client.request("textDocument/hover", { textDocument: { uri }, position: { line: 0, character: 3 } });
  assert.equal(hover.contents, "hover result");
  await client.shutdown();
});
