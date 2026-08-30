export const TOOL_ACTION_CLASSES = Object.freeze({
  devtools_status: "read",
  lsp_start: "read",
  lsp_query: "read",
  lsp_diagnostics: "read",
  lsp_stop: "read",
  debug_start: "exec",
  debug_launch: "exec",
  debug_breakpoints: "exec",
  debug_control: "exec",
  debug_inspect: "read",
  debug_evaluate: "exec",
  debug_wait: "read",
  debug_stop: "exec",
});

export function actionClassForTool(name) {
  const actionClass = TOOL_ACTION_CLASSES[name];
  if (!actionClass) throw new Error(`Tool is missing an approval classification: ${name}`);
  return actionClass;
}

export function approvalContract() {
  return {
    source: "Oh My Pi debug/LSP read-vs-exec semantics",
    mode: "Use MCP default_tools_approval_mode=writes so only exec tools enter Approve for me.",
    read: Object.entries(TOOL_ACTION_CLASSES).filter(([, value]) => value === "read").map(([name]) => name),
    exec: Object.entries(TOOL_ACTION_CLASSES).filter(([, value]) => value === "exec").map(([name]) => name),
  };
}
