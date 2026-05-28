/**
 * Auto-expand tool output on session start.
 *
 * Limitation: setToolsExpanded() is a global toggle — all tools or none.
 * Each ToolExecutionComponent has its own `expanded` boolean, and Ctrl+O
 * iterates all components individually, so per-tool-type defaults are
 * architecturally possible. But the extension API only exposes the global
 * getter/setter (getToolsExpanded / setToolsExpanded), with no access to
 * individual components or per-tool-type overrides.
 *
 * Ideally: read tool output would stay collapsed while edit/write/bash
 * default to expanded.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setToolsExpanded(true);
  });
}
