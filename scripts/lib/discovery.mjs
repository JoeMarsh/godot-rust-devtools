import fs from "node:fs";
import { unrealProjects } from "./unreal.mjs";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";

const USER_ROOT = process.env.USERPROFILE || process.env.HOME || "";

function firstExisting(candidates) {
  for (const candidate of candidates.filter(Boolean)) {
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch {}
  }
  return null;
}

function findOnPath(command) {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(locator, [command], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) return null;
  return result.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean) || null;
}

export function findClangd(override) {
  const executable = process.platform === "win32" ? "clangd.exe" : "clangd";
  const candidates = [override, process.env.CLANGD_PATH, findOnPath(executable)];
  if (process.platform === "win32") {
    candidates.push("C:\\Program Files\\LLVM\\bin\\clangd.exe");
    for (const edition of ["Community", "Professional", "Enterprise", "BuildTools"]) {
      candidates.push(path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft Visual Studio", "2022", edition, "VC", "Tools", "Llvm", "x64", "bin", executable));
    }
  }
  return firstExisting(candidates);
}

export function findRustAnalyzer(override) {
  const candidates = [
    override,
    process.env.RUST_ANALYZER_PATH,
    USER_ROOT && path.join(USER_ROOT, ".cargo", "bin", process.platform === "win32" ? "rust-analyzer.exe" : "rust-analyzer"),
    findOnPath(process.platform === "win32" ? "rust-analyzer.exe" : "rust-analyzer"),
  ];
  for (const candidate of candidates.filter(Boolean)) {
    const existing = firstExisting([candidate]);
    if (!existing) continue;
    const probe = spawnSync(existing, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (probe.status === 0) return existing;
  }
  return null;
}

export function findLldbDap(override) {
  const candidates = [
    override,
    process.env.LLDB_DAP_PATH,
    process.platform === "win32" && "C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Tools\\Llvm\\x64\\bin\\lldb-dap.exe",
    process.platform === "win32" && "C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional\\VC\\Tools\\Llvm\\x64\\bin\\lldb-dap.exe",
    process.platform === "win32" && "C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise\\VC\\Tools\\Llvm\\x64\\bin\\lldb-dap.exe",
    findOnPath(process.platform === "win32" ? "lldb-dap.exe" : "lldb-dap"),
  ];
  for (const candidate of candidates.filter(Boolean)) {
    const existing = firstExisting([candidate]);
    if (!existing) continue;
    if (process.platform === "win32" && !fs.existsSync(path.join(path.dirname(existing), "liblldb.dll"))) continue;
    return existing;
  }
  return null;
}

export function findCodeLldb(commandOverride, libraryOverride) {
  const commandCandidates = [commandOverride, process.env.CODELLDB_PATH];
  if (USER_ROOT) {
    for (const extensionRoot of [path.join(USER_ROOT, ".vscode", "extensions"), path.join(USER_ROOT, ".cursor", "extensions")]) {
      try {
        const extensions = fs.readdirSync(extensionRoot, { withFileTypes: true })
          .filter(entry => entry.isDirectory() && entry.name.startsWith("vadimcn.vscode-lldb-"))
          .map(entry => entry.name)
          .sort()
          .reverse();
        for (const extension of extensions) commandCandidates.push(path.join(extensionRoot, extension, "adapter", process.platform === "win32" ? "codelldb.exe" : "codelldb"));
      } catch {}
    }
  }
  commandCandidates.push(findOnPath(process.platform === "win32" ? "codelldb.exe" : "codelldb"));

  const command = firstExisting(commandCandidates);
  if (!command) return null;
  const inferredRoot = path.dirname(path.dirname(command));
  const library = firstExisting([
    libraryOverride,
    process.env.LIBLLDB_PATH,
    process.platform === "win32" && path.join(inferredRoot, "lldb", "bin", "liblldb.dll"),
    process.platform !== "win32" && path.join(inferredRoot, "lldb", "lib", "liblldb.so"),
  ]);
  if (!library) return null;
  return { command, library };
}

export function findNativeDap(options = {}) {
  const codeLldb = findCodeLldb(options.codelldb_path, options.liblldb_path);
  if (codeLldb) return { flavor: "codelldb", ...codeLldb };
  const command = findLldbDap(options.lldb_dap_path);
  if (command) return { flavor: "lldb-dap", command };
  return null;
}

export function findGodotExecutables() {
  const candidates = [
    process.env.GODOT_PATH,
    process.platform === "win32" && "C:\\Program Files\\Godot\\Godot_v4.7.1-stable_win64_console.exe",
    findOnPath(process.platform === "win32" ? "godot.exe" : "godot"),
  ];
  return [...new Set(candidates.filter(Boolean).map(candidate => firstExisting([candidate])).filter(Boolean))];
}

export function detectProject(root) {
  return {
    root,
    unrealProjects: unrealProjects(root),
    godotProject: fs.existsSync(path.join(root, "project.godot")),
    cargoWorkspace: fs.existsSync(path.join(root, "Cargo.toml")),
    kernelCargoWorkspace: fs.existsSync(path.join(root, "kernel", "Cargo.toml")),
    kernelGodotExtension: fs.existsSync(path.join(root, "kernel", "kernel-godot", "kernel_godot.gdextension")),
  };
}

export function selectRustRoot(root) {
  const kernelRoot = path.join(root, "kernel");
  if (fs.existsSync(path.join(kernelRoot, "Cargo.toml"))) return kernelRoot;
  return root;
}

export async function probeTcp(host, port, timeoutMs = 500) {
  return await new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = reachable => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}
