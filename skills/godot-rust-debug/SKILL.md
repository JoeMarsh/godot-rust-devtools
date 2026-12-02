---
name: godot-rust-debug
description: Diagnose Godot GDScript, Unreal C++ and Rust problems with local LSP and DAP sessions. Use for diagnostics, symbol navigation, breakpoints, stepping, stack inspection, or native engine attachment; do not use for ordinary edits that need no language-server or runtime evidence.
---

# Godot, Unreal and Rust debugging

Use `devtools_status` with the actual project/worktree root first. It reports available tools, Unreal projects/engines, compilation databases and symbol candidates. `include_processes: true` optionally lists Windows process candidates; inaccessible metadata is an error, not proof no processes exist. Never select a project or PID solely by display name.

## Choose the protocol

- Godot LSP: GDScript diagnostics/navigation through the running editor, loopback port 6005.
- Rust LSP: `language: "rust"` starts rust-analyzer and selects `kernel/` when it contains Cargo.toml.
- Unreal C++ LSP: `language: "cpp"` starts clangd. Generate `compile_commands.json` with UnrealBuildTool's `-Mode=GenerateClangDatabase` for the actual editor target/configuration and write it inside the worktree using `-OutputDir`. Pass its containing folder as `compile_commands_dir` if needed. Missing generated headers or stale build flags are setup problems; clangd does not replace an Unreal build. Background indexing is disabled to keep sessions bounded.
- Godot DAP: GDScript breakpoints/runtime state through the running editor, loopback port 6006.
- LLDB DAP: standalone Rust, Unreal C++, a Rust DLL inside Unreal, or a Godot GDExtension. Godot script/native stacks are separate. Native C++/Rust stacks can cross FFI calls, but not asynchronous thread boundaries. Blueprint VM stepping is not provided.

## Native engine sessions

Start `debug_start` with `adapter: "lldb"` and the project `workspace_root`. For an installed editor outside the workspace, explicitly supply `engine_root` (containing Build/Build.version, or its parent). This permits only known UnrealEditor executables under that engine and source inspection beneath its Source/Plugins directories. Other external sources require explicit `source_roots`; this does not permit launching arbitrary external programs.

Use `debug_launch` with either:

- `request: "launch"`, exact `program` and an argument array. For UnrealEditor, put the absolute `.uproject` path first. Use `-unattended` and `-nosound` unless testing audio. Set the intended project cwd if necessary.
- `request: "attach"` and an explicitly identified, authorized PID. Discovery does not establish attachment authorization.

Pass initial `breakpoints` or set them after initialization. Source breakpoint lines are one-based; LSP positions are zero-based. Native languages default to Rust and C++. Use `debug_wait` after continue/stepping. Verify loaded modules and a resolved, hit breakpoint; a nearby PDB does not prove matching symbols. Windows PDB and Rust enum support depend on the adapter.

`debug_stop` defaults to detach. On Windows, stopped native threads are resumed before detach to avoid an observed CodeLLDB single-step detach failure. Adapter shutdown is graceful; failures retain the session and return `stopped: false`. Inspect errors before retrying. Never report successful detach from a failed response.

## Process and authority boundaries

Start the smallest relevant session, collect evidence, and stop it when finished. Diagnostics, definitions, stacks, scopes, variables and queued events are inspection. Launch, attach, breakpoints, control, evaluation and termination affect live state. Do not attach to an inferred PID, launch an unrequested executable, evaluate potentially mutating expressions, or terminate a user-owned process without authorization. Existing authorization for specific validation need not be requested again.

Keep separate read/exec MCP tools and static approval classifications. Codex's `default_tools_approval_mode = "writes"` routes exec tools through its approval mechanism. Other clients need their own permission configuration; MCP annotations alone do not enforce permissions.

Use Unreal's own MCP toolsets for editor operations. Debugger tools do not replace them or authorize gameplay-state writes. Captain's Wake's Rust kernel remains gameplay authority; never bypass its command, transaction, time, snapshot or event paths.

If required Godot services are unavailable, report that the editor service must be started. If native symbols are missing, use a matching symbol-bearing build before judging breakpoint failures. See the plugin README for setup and the optional Windows C++/Rust smoke fixture.
