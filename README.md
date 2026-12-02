# Game Devtools: Godot, Unreal and Rust

Stateful MCP tools for GDScript, C++ and Rust source inspection and debugging.
The `godot-rust-devtools` package/server ID and `godot-rust-debug` skill name
are retained for compatibility.

## Install

### Codex

Install the published version from the marketplace:

```powershell
codex plugin marketplace add JoeMarsh/CodexPlugins --ref main
codex plugin add godot-rust-devtools@JoeMarsh
```

Start a new Codex task after installation. Local source edits are not installed
or published by these instructions. For protocol testing, launch
`node scripts/mcp-server.mjs` directly from this repository.

### Antigravity

Install from GitHub with the Antigravity CLI:

```bash
agy plugin install https://github.com/JoeMarsh/godot-rust-devtools
```

Or clone directly into your global plugins folder for the Antigravity App:

```powershell
git clone https://github.com/JoeMarsh/godot-rust-devtools "$env:USERPROFILE\.gemini\config\plugins\godot-rust-devtools"
```

Antigravity automatically loads `plugin.json`, `mcp_config.json`, `hooks.json`,
and `skills/godot-rust-debug/SKILL.md` (invocable as `/godot-rust-debug`).

## Requirements

- Node.js available as `node`.
- Godot editor with loopback LSP/DAP services (6005/6006) for GDScript.
- rust-analyzer on PATH, in Cargo's bin directory, or `RUST_ANALYZER_PATH`.
- clangd on PATH, in a detected Windows LLVM/VS installation, or `CLANGD_PATH`.
- CodeLLDB or lldb-dap and liblldb for native debugging. Overrides:
  `CODELLDB_PATH`, `LLDB_DAP_PATH`, `LIBLLDB_PATH`.
- Matching binaries and symbols. PDB presence does not prove loaded symbols.

## Unreal

Call `devtools_status` with the actual project/worktree `workspace_root`.
It reports project files, engine associations, editor candidates, compilation
databases and nearby binary/symbol files. Windows process discovery is opt-in
with `include_processes: true`; access failures are returned explicitly.
Auto-discovery covers conventional Windows Epic Games installations. Use
`engine_root` or `UE_ENGINE_ROOT` for custom/source installations. Process-name
matching is only a hint and does not authorize attachment.

Generate a compilation database for the actual editor target with UnrealBuildTool.
From the project directory on Windows, substituting your engine and target:

```powershell
& 'C:\Program Files\Epic Games\UE_5.8\Engine\Build\BatchFiles\Build.bat' `
  -Mode=GenerateClangDatabase MyGameEditor Win64 Development `
  "-Project=$PWD\MyGame.uproject" "-OutputDir=$PWD"
```

Then `lsp_start` accepts:

```json
{"session_id":"cpp","language":"cpp","workspace_root":"G:/MyGame","engine_root":"C:/Program Files/Epic Games/UE_5.8/Engine"}
```

`compile_commands_dir` can select another directory inside the worktree.
Background indexing is disabled. Generated headers and correct flags are
required; LSP diagnostics do not replace a build. Queries refresh files from
disk and discard older versioned diagnostics when the server provides versions.

Start native debugging with `debug_start`:

```json
{"session_id":"native","adapter":"lldb","workspace_root":"G:/MyGame","engine_root":"C:/Program Files/Epic Games/UE_5.8/Engine"}
```

Use `debug_launch` with the editor executable as `program` and the `.uproject`
path, `-unattended`, and `-nosound` as separate `args`, or attach to an explicitly
authorized PID with `request: "attach"`. Native languages default to Rust/C++.
Only known UnrealEditor binaries in the explicitly selected engine may launch
outside the workspace. Engine Source/Plugins become source roots; explicit
`source_roots` allow other external source inspection and breakpoints, not
arbitrary executable launches.

Verify actual module symbols and a hit breakpoint. Windows PDB support varies
by adapter; complex Rust enums may not inspect correctly. Blueprint VM stepping
is not supported. Use Unreal's built-in MCP for editor operations.

`debug_stop` defaults to detach. Stopped native Windows sessions resume first
to avoid an observed CodeLLDB single-step detach failure. Adapter shutdown is
graceful; failures return `stopped: false` and retain the session. Setting
`terminate_debuggee: true` explicitly requests termination. Debugger-attached
timings are unsuitable for performance benchmarks.

## Permissions

Inspection and LSP tools retain their read classification. Debugger startup,
launch/attach, breakpoints, control, evaluation and stop are exec tools. Codex's
`default_tools_approval_mode = "writes"` uses this split, and Antigravity's
bundled `hooks.json` (`scripts/agy-approval-hook.mjs`) applies the same read vs.
exec confirmation gate on `PreToolUse`. Each client must enforce its permission
policy; MCP annotations are advisory.

## Development

```powershell
npm.cmd test
npm.cmd run smoke -- G:/MyGame
```

From an x64 Visual Studio developer shell with rustc, clangd and CodeLLDB:

```powershell
npm.cmd run smoke:native
npm.cmd run smoke:native -- --launch
```

The native smoke builds a temporary C++ executable and Rust DLL and checks C++
diagnostics, both source breakpoints, FFI stacks, variables, stepping, modules
and detach. It only attaches to its own process and prints its fixture directory
for inspection. This does not validate an Unreal build or Blueprint debugging.

MIT.
