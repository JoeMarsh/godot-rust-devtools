import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertLoopbackHost, resolveInsideRoot, resolveWorkspaceRoot } from "../scripts/lib/path-policy.mjs";

test("workspace policy accepts descendants and rejects escapes", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-rust-devtools-path-"));
  const child = path.join(root, "src", "main.rs");
  fs.mkdirSync(path.dirname(child));
  fs.writeFileSync(child, "fn main() {}\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(resolveWorkspaceRoot(root), fs.realpathSync.native(root));
  assert.equal(resolveInsideRoot(root, child, { kind: "file" }), fs.realpathSync.native(child));
  assert.throws(() => resolveInsideRoot(root, path.join(root, ".."), { kind: "directory" }), /escapes workspace root/);
});

test("only loopback protocol hosts are accepted", () => {
  assert.equal(assertLoopbackHost("localhost"), "localhost");
  assert.equal(assertLoopbackHost("127.0.0.1"), "127.0.0.1");
  assert.throws(() => assertLoopbackHost("192.168.1.20"), /Only loopback/);
});
