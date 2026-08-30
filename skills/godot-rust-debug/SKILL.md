---
name: godot-rust-debug
description: Diagnose Godot GDScript and Rust kernel problems with local LSP and DAP sessions. Use for diagnostics, symbol navigation, breakpoints, stepping, stack inspection, or attaching LLDB to a Godot GDExtension; do not use for ordinary edits that need no language-server or runtime evidence.
---

# Godot and Rust debugging

Use `devtools_status` first to discover local tools, project markers, ports, and active sessions.

## Choose the protocol

- Use a Godot LSP session for GDScript diagnostics and source navigation. It connects to the running editor on loopback port 6005 by default.
- Use a Rust LSP session for Rust diagnostics and source navigation. It spawns `rust-analyzer`; when the selected repository contains `kernel/Cargo.toml`, the kernel directory becomes the Rust workspace root.
- Use a Godot DAP session for GDScript breakpoints and runtime state. It connects to the running editor on loopback port 6006 by default.
- Use an LLDB DAP session for standalone Rust binaries or native code inside the Godot process. Godot DAP and LLDB expose separate stacks; never claim a single mixed GDScript-to-Rust stack.

## Workflow

Start the smallest relevant session, collect evidence, and stop it when finished. For DAP launches, start the adapter, set or pass initial breakpoints, then launch or attach. Use `debug_wait` after continue or stepping so control calls return promptly.

Treat diagnostics, hover, definitions, references, stacks, scopes, variables, and queued events as inspection. Launch, attach, breakpoints, stepping, continue, pause, evaluation, and termination affect live process state. Do not attach to an inferred PID, launch an unrequested executable, evaluate an expression that may mutate state, or terminate a user-owned Godot process without explicit authorization.

The plugin deliberately uses separate MCP tools and exports a static `read`/`exec` approval contract. LSP session plumbing and queries plus debugger inspection/wait tools are read-tier. Debug adapter startup, launch/attach, breakpoint mutation, control, evaluation, and stop are exec-tier. With the plugin MCP server configured as `default_tools_approval_mode = "writes"`, only exec-tier calls go through **Approve for me**. Never collapse these tools into one action-enum tool because static permissions could no longer distinguish the call class.

Keep debugger observations separate from gameplay authority. Debugging may inspect Captain's Wake's Rust kernel and Godot adapter, but it must not bypass the kernel's canonical command, transaction, time, snapshot, or event paths.

If the Godot ports are closed, ask the user to open the project in the Godot editor and enable its language server/debug adapter. If native symbols are missing, build the Rust target in a symbol-bearing debug profile before judging LLDB results.
