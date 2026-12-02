import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveInsideRoot, resolveWorkspaceRoot } from "./path-policy.mjs";

export function unrealProjects(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".uproject"))
    .map(entry => {
      const file = resolveInsideRoot(root, entry.name, { kind: "file" });
      try {
        const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
        return { file, engine_association: data.EngineAssociation || null };
      } catch (error) {
        return { file, error: error.message };
      }
    });
}

export function resolveEngineRoot(value) {
  let root = resolveWorkspaceRoot(value);
  if (fs.existsSync(path.join(root, "Engine", "Build", "Build.version"))) root = resolveWorkspaceRoot(path.join(root, "Engine"));
  resolveInsideRoot(root, "Build/Build.version", { kind: "file" });
  resolveInsideRoot(root, "Binaries", { kind: "directory" });
  return root;
}

export function enginePrograms(root) {
  if (!root) return [];
  const relativePaths = process.platform === "win32"
    ? ["Binaries/Win64/UnrealEditor.exe", "Binaries/Win64/UnrealEditor-Cmd.exe", "Binaries/Win64/UnrealEditor-Win64-Debug.exe"]
    : process.platform === "darwin"
      ? ["Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor"]
      : ["Binaries/Linux/UnrealEditor"];
  return relativePaths.flatMap(file => {
    try { return [resolveInsideRoot(root, file, { kind: "file" })]; } catch { return []; }
  });
}

export function findEngineRoots(projects, override) {
  if (override) return [resolveEngineRoot(override)];
  const candidates = [process.env.UE_ENGINE_ROOT];
  if (process.platform === "win32") {
    for (const project of projects) {
      if (/^\d+\.\d+(\.\d+)?$/.test(project.engine_association || "")) {
        candidates.push(path.join(process.env.ProgramFiles || "C:\\Program Files", "Epic Games", `UE_${project.engine_association}`, "Engine"));
      }
    }
  }
  return [...new Set(candidates.filter(Boolean).flatMap(candidate => {
    try { return [resolveEngineRoot(candidate)]; } catch { return []; }
  }))];
}

export function resolveDebugProgram(root, program, engineRoot) {
  try { return resolveInsideRoot(root, program, { kind: "file" }); } catch (error) {
    if (!engineRoot || !path.isAbsolute(program)) throw error;
    const candidate = fs.realpathSync.native(program);
    if (!enginePrograms(engineRoot).includes(candidate)) throw new Error("External programs must be a known UnrealEditor executable under the explicitly selected engine_root");
    return candidate;
  }
}

export function sourceRoots(root, additional = [], engineRoot) {
  const roots = [resolveWorkspaceRoot(root), ...additional.map(resolveWorkspaceRoot)];
  if (engineRoot) {
    for (const subdir of ["Source", "Plugins"]) {
      try { roots.push(resolveInsideRoot(engineRoot, subdir, { kind: "directory" })); } catch {}
    }
  }
  return [...new Set(roots)];
}

export function resolveSource(root, roots, file) {
  const target = path.isAbsolute(file) ? file : path.resolve(root, file);
  for (const allowed of roots) {
    try { return resolveInsideRoot(allowed, target, { kind: "file" }); } catch {}
  }
  throw new Error(`Source is missing or outside the session source roots: ${file}`);
}

export function compilationDatabase(root, directory) {
  if (directory) return resolveInsideRoot(root, path.join(directory, "compile_commands.json"), { kind: "file" });
  for (const subdir of [".", "build", "Intermediate", "Intermediate/Build"]) {
    try { return resolveInsideRoot(root, path.join(subdir, "compile_commands.json"), { kind: "file" }); } catch {}
  }
  return null;
}

function binaryCandidates(root) {
  const files = [];
  const directories = ["Binaries/Win64", "kernel/target/debug", "kernel/target/release", "target/debug", "target/release"];
  try {
    for (const plugin of fs.readdirSync(path.join(root, "Plugins"), { withFileTypes: true })) {
      if (plugin.isDirectory()) directories.push(`Plugins/${plugin.name}/Binaries/Win64`);
    }
  } catch {}
  for (const directory of directories) {
    try {
      const folder = resolveInsideRoot(root, directory, { kind: "directory" });
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.(exe|dll|pdb)$/i.test(entry.name)) continue;
        const file = resolveInsideRoot(root, path.join(folder, entry.name), { kind: "file" });
        files.push({ file, bytes: fs.statSync(file).size });
        if (files.length >= 100) return { files, truncated: true };
      }
    } catch {}
  }
  return { files, truncated: false };
}

function processCandidates(projects) {
  if (process.platform !== "win32") return { supported: false, processes: [] };
  const command = "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'UnrealEditor*' -or $_.Name -like '*-Win64-*' } | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", timeout: 8000, windowsHide: true });
  if (probe.error || probe.status !== 0) return { supported: true, processes: [], error: probe.error?.message || probe.stderr.trim() };
  const processes = JSON.parse(probe.stdout.trim() || "[]");
  return { supported: true, processes: (Array.isArray(processes) ? processes : [processes]).map(item => ({
    pid: item.ProcessId, name: item.Name, executable: item.ExecutablePath, command_line: item.CommandLine,
    project_path_mentioned: projects.some(project => (item.CommandLine || "").toLowerCase().includes(project.file.toLowerCase())),
  })) };
}

export function unrealStatus(root, { engine_root, include_processes = false } = {}) {
  const projects = unrealProjects(root);
  const engines = findEngineRoots(projects, engine_root).map(engine => ({ root: engine, programs: enginePrograms(engine) }));
  return {
    projects, engines, compilation_database: compilationDatabase(root),
    binary_candidates: binaryCandidates(root),
    symbol_note: "PDB presence is not proof of matching or loaded symbols; verify modules and resolved breakpoints in DAP.",
    ...(include_processes ? { process_candidates: processCandidates(projects) } : {}),
  };
}
