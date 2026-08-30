import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function canonicalExisting(target) {
  return fs.realpathSync.native(path.resolve(target));
}

export function resolveWorkspaceRoot(root = process.cwd()) {
  const resolved = canonicalExisting(root);
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${resolved}`);
  }
  return resolved;
}

export function isWithinRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function resolveInsideRoot(root, target, { kind = "any", mustExist = true } = {}) {
  const resolvedRoot = resolveWorkspaceRoot(root);
  const candidate = path.isAbsolute(target) ? path.resolve(target) : path.resolve(resolvedRoot, target);
  let resolvedTarget = candidate;

  if (mustExist) {
    resolvedTarget = canonicalExisting(candidate);
  } else {
    const parent = canonicalExisting(path.dirname(candidate));
    resolvedTarget = path.join(parent, path.basename(candidate));
  }

  if (!isWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new Error(`Path escapes workspace root: ${target}`);
  }

  if (mustExist && kind !== "any") {
    const stat = fs.statSync(resolvedTarget);
    if (kind === "file" && !stat.isFile()) throw new Error(`Expected a file: ${resolvedTarget}`);
    if (kind === "directory" && !stat.isDirectory()) throw new Error(`Expected a directory: ${resolvedTarget}`);
  }

  return resolvedTarget;
}

export function fileUri(filePath) {
  return pathToFileURL(filePath).href;
}

export function assertLoopbackHost(host) {
  const normalized = String(host || "127.0.0.1").trim().toLowerCase();
  if (!["127.0.0.1", "localhost", "::1"].includes(normalized)) {
    throw new Error(`Only loopback debugger and language-server hosts are allowed, received: ${host}`);
  }
  return normalized;
}

export function assertPort(port, fallback) {
  const value = port == null ? fallback : Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Invalid TCP port: ${port}`);
  }
  return value;
}

export function assertSessionId(sessionId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(String(sessionId || ""))) {
    throw new Error("session_id must be 1-64 letters, digits, dots, underscores, or hyphens");
  }
  return String(sessionId);
}
