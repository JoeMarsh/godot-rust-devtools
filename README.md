# Godot Rust Devtools for Codex

A Codex plugin that gives agents stateful Language Server Protocol (LSP) and
Debug Adapter Protocol (DAP) tools for Godot projects and Rust kernels.

It supports:

- GDScript diagnostics and navigation through Godot's language server
- Rust diagnostics and navigation through `rust-analyzer`
- GDScript breakpoints, stepping, stacks, scopes, and variables through Godot DAP
- native Rust debugging and Godot GDExtension attachment through LLDB DAP
- a static read/execute tool split so Codex can request approval only for actions
  that change live debugger or process state

## Install

Add the public marketplace and install the plugin:

```powershell
codex plugin marketplace add JoeMarsh/CodexPlugins --ref main
codex plugin add godot-rust-devtools@JoeMarsh
```

Start a new Codex task after installation so its skill and MCP tools are loaded.

## Requirements

- Node.js available as `node`
- Godot 4 with the editor open for GDScript LSP/DAP sessions
- `rust-analyzer` on `PATH`, in Cargo's default bin directory, or provided with
  `RUST_ANALYZER_PATH`
- CodeLLDB or `lldb-dap` with `liblldb` for native Rust debugging; paths can be
  supplied with `CODELLDB_PATH`, `LLDB_DAP_PATH`, and `LIBLLDB_PATH`
- `GODOT_PATH` if the Godot executable is not available on `PATH`

Godot's default loopback ports are 6005 for LSP and 6006 for DAP.

## Approval model

Inspection tools are declared as read actions. Debugger startup, launch/attach,
breakpoint changes, execution control, expression evaluation, and stop actions
are declared as execute actions. Configure the MCP server with
`default_tools_approval_mode = "writes"` to route only execute-class actions
through **Approve for me**.

## Development

```powershell
npm.cmd test
npm.cmd run smoke
```

## License

MIT
