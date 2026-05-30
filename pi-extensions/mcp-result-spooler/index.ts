import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Companion extension for pi-mcp-adapter direct tools.
 *
 * It lets pi-mcp-adapter execute direct MCP tools normally, then intercepts the
 * tool result before Pi stores/sends it to the model. Matching MCP direct-tool
 * results are written to a file and replaced with a small pointer + preview.
 */

type Config = {
  enabled: boolean;
  outputDir: string;
  logFile: string;
  debugLogging: boolean;
  minTextChars: number;
  previewChars: number;
  includeDetails: boolean;
  includeInput: boolean;
  spoolErrors: boolean;
  match: {
    sourceIncludes: string[];
    labelPrefixes: string[];
    namePrefixes: string[];
    nameExcludes: string[];
  };
};

const DEFAULT_CONFIG: Config = {
  enabled: true,
  outputDir: ".pi/mcp-results",
  logFile: ".pi/mcp-result-spooler.log",
  debugLogging: false,
  minTextChars: 0,
  previewChars: 2000,
  includeDetails: true,
  includeInput: true,
  spoolErrors: true,
  match: {
    sourceIncludes: ["pi-mcp-adapter"],
    labelPrefixes: ["MCP:"],
    namePrefixes: [],
    nameExcludes: ["mcp"],
  },
};

type RuntimeState = {
  config: Config;
  configPath?: string;
  matchedTools: Set<string>;
  lastRefresh: number;
  spooledCount: number;
  skippedCount: number;
  recent: Array<{ toolName: string; path?: string; action: string; reason?: string }>;
};

function mergeConfig(base: Config, override: unknown): Config {
  if (!override || typeof override !== "object") return base;
  const input = override as Partial<Config>;
  return {
    ...base,
    ...input,
    match: {
      ...base.match,
      ...(input.match ?? {}),
      sourceIncludes: input.match?.sourceIncludes ?? base.match.sourceIncludes,
      labelPrefixes: input.match?.labelPrefixes ?? base.match.labelPrefixes,
      namePrefixes: input.match?.namePrefixes ?? base.match.namePrefixes,
      nameExcludes: input.match?.nameExcludes ?? base.match.nameExcludes,
    },
  };
}

async function loadConfig(cwd: string): Promise<{ config: Config; path?: string }> {
  const path = resolve(cwd, ".pi", "mcp-result-spooler.json");
  if (!existsSync(path)) return { config: DEFAULT_CONFIG };

  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw);
  return { config: mergeConfig(DEFAULT_CONFIG, parsed), path };
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 120) || "unknown";
}

function isoSegment(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function makeJsonStringifier() {
  const seen = new WeakSet<object>();
  return (_key: string, value: unknown) => {
    if (typeof value === "bigint") return value.toString();
    if (value && typeof value === "object") {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
    }
    return value;
  };
}

function stringifyForFile(value: unknown): string {
  return JSON.stringify(value, makeJsonStringifier(), 2);
}

function blockToPreviewText(block: unknown): string {
  if (!block || typeof block !== "object") return String(block);
  const b = block as Record<string, unknown>;
  if (b.type === "text") return typeof b.text === "string" ? b.text : String(b.text ?? "");
  if (b.type === "image") return "[image content saved to result file]";
  if (b.type === "audio") return "[audio content saved to result file]";
  if (b.type === "resource") return "[resource content saved to result file]";
  return `[${String(b.type ?? "unknown")} content saved to result file]`;
}

function contentToPreviewText(content: unknown): string {
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map(blockToPreviewText).join("\n").trim();
}

function remember(state: RuntimeState, item: RuntimeState["recent"][number]) {
  state.recent.unshift(item);
  state.recent = state.recent.slice(0, 20);
}

async function logLine(cwd: string, state: RuntimeState, message: string, data?: unknown) {
  if (!state.config.debugLogging) return;
  const line = `[${new Date().toISOString()}] ${message}${data === undefined ? "" : ` ${stringifyForFile(data)}`}\n`;
  const logPath = resolve(cwd, state.config.logFile);
  await mkdir(dirname(logPath), { recursive: true });
  await appendFile(logPath, line, "utf8");
}

function toolMatches(config: Config, tool: Record<string, unknown>): boolean {
  const name = String(tool.name ?? "");
  if (!name) return false;
  if (config.match.nameExcludes.includes(name)) return false;

  const label = typeof tool.label === "string" ? tool.label : "";
  const sourceInfo = tool.sourceInfo && typeof tool.sourceInfo === "object"
    ? tool.sourceInfo as Record<string, unknown>
    : {};
  const sourceHaystack = [
    sourceInfo.source,
    sourceInfo.path,
    sourceInfo.baseDir,
    sourceInfo.origin,
  ].filter(Boolean).join(" ");

  if (config.match.sourceIncludes.some(part => sourceHaystack.includes(part))) return true;
  if (config.match.labelPrefixes.some(prefix => label.startsWith(prefix))) return true;
  if (config.match.namePrefixes.some(prefix => name.startsWith(prefix))) return true;

  return false;
}

function refreshMatchedTools(pi: ExtensionAPI, state: RuntimeState): { all: number; matched: string[] } {
  const allTools = (pi.getAllTools() as unknown as Array<Record<string, unknown>>) ?? [];
  state.matchedTools.clear();
  for (const tool of allTools) {
    const name = String(tool.name ?? "");
    if (toolMatches(state.config, tool)) state.matchedTools.add(name);
  }
  state.lastRefresh = Date.now();
  return { all: allTools.length, matched: Array.from(state.matchedTools).sort() };
}

async function writeSpooledResult(cwd: string, state: RuntimeState, event: any, preview: string): Promise<string> {
  const outputDir = resolve(cwd, state.config.outputDir);
  await mkdir(outputDir, { recursive: true });

  const fileName = `${isoSegment()}-${safeSegment(event.toolName)}-${safeSegment(event.toolCallId ?? "call")}.json`;
  const absolutePath = join(outputDir, fileName);
  const relativePath = relative(cwd, absolutePath);

  const payload = {
    savedAt: new Date().toISOString(),
    toolName: event.toolName,
    toolCallId: event.toolCallId,
    isError: event.isError ?? false,
    input: state.config.includeInput ? event.input : "[omitted by mcp-result-spooler config]",
    content: event.content,
    details: state.config.includeDetails ? event.details : "[omitted by mcp-result-spooler config]",
    preview,
  };

  await writeFile(absolutePath, stringifyForFile(payload), "utf8");
  return relativePath;
}

export default function mcpResultSpooler(pi: ExtensionAPI) {
  const state: RuntimeState = {
    config: DEFAULT_CONFIG,
    matchedTools: new Set(),
    lastRefresh: 0,
    spooledCount: 0,
    skippedCount: 0,
    recent: [],
  };

  pi.on("session_start", async (_event, ctx) => {
    try {
      const loaded = await loadConfig(ctx.cwd);
      state.config = loaded.config;
      state.configPath = loaded.path;
      const refreshed = refreshMatchedTools(pi, state);
      await logLine(ctx.cwd, state, "session_start", {
        enabled: state.config.enabled,
        configPath: state.configPath ?? "<defaults>",
        allTools: refreshed.all,
        matchedTools: refreshed.matched,
      });
      if (ctx.hasUI) {
        ctx.ui.notify(`MCP result spooler loaded (${refreshed.matched.length} matched tools)`, "info");
      }
    } catch (error) {
      console.error("[mcp-result-spooler] failed during session_start", error);
      if (ctx.hasUI) ctx.ui.notify(`MCP result spooler failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  });

  pi.registerCommand("mcp-spooler", {
    description: "Show MCP result spooler status; use '/mcp-spooler refresh' to rescan tools",
    handler: async (args, ctx) => {
      if (args.trim() === "refresh") {
        const loaded = await loadConfig(ctx.cwd);
        state.config = loaded.config;
        state.configPath = loaded.path;
        const refreshed = refreshMatchedTools(pi, state);
        await logLine(ctx.cwd, state, "manual_refresh", refreshed);
      }

      const matched = Array.from(state.matchedTools).sort();
      const logPath = relative(ctx.cwd, resolve(ctx.cwd, state.config.logFile));
      const outputDir = relative(ctx.cwd, resolve(ctx.cwd, state.config.outputDir));
      const text = [
        `MCP result spooler: ${state.config.enabled ? "enabled" : "disabled"}`,
        `Config: ${state.configPath ? relative(ctx.cwd, state.configPath) : "defaults"}`,
        `Matched direct tools: ${matched.length}${matched.length ? ` (${matched.slice(0, 20).join(", ")}${matched.length > 20 ? ", ..." : ""})` : ""}`,
        `Spooled: ${state.spooledCount}; skipped: ${state.skippedCount}`,
        `Output directory: ${outputDir}`,
        `Debug logging: ${state.config.debugLogging ? `enabled (${logPath})` : "disabled"}`,
        state.recent.length ? `Recent:\n${state.recent.map(item => `- ${item.action} ${item.toolName}${item.path ? ` -> ${item.path}` : ""}${item.reason ? ` (${item.reason})` : ""}`).join("\n")}` : "Recent: none",
      ].join("\n");

      if (ctx.hasUI) ctx.ui.notify(text, "info");
    },
  });

  pi.on("tool_result", async (event, ctx) => {
    try {
      if (!state.config.enabled) return;

      // Direct tools may be registered after our session_start depending on extension load order.
      if (!state.matchedTools.has(event.toolName)) {
        const refreshed = refreshMatchedTools(pi, state);
        if (!state.matchedTools.has(event.toolName)) {
          state.skippedCount += 1;
          remember(state, { toolName: event.toolName, action: "skipped", reason: "not matched" });
          await logLine(ctx.cwd, state, "skipped_tool_result_not_matched", {
            toolName: event.toolName,
            knownMatchedTools: refreshed.matched,
          });
          return;
        }
      }

      if (event.isError && !state.config.spoolErrors) {
        state.skippedCount += 1;
        remember(state, { toolName: event.toolName, action: "skipped", reason: "error result" });
        return;
      }

      const previewText = contentToPreviewText(event.content);
      const charCount = previewText.length;
      if (charCount < state.config.minTextChars) {
        state.skippedCount += 1;
        remember(state, { toolName: event.toolName, action: "skipped", reason: `below threshold (${charCount} chars)` });
        return;
      }

      const relPath = await writeSpooledResult(ctx.cwd, state, event, previewText);
      state.spooledCount += 1;
      remember(state, { toolName: event.toolName, action: "spooled", path: relPath });
      await logLine(ctx.cwd, state, "spooled_tool_result", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        path: relPath,
        previewChars: charCount,
      });

      const preview = previewText.slice(0, state.config.previewChars);
      const truncated = previewText.length > preview.length;
      return {
        content: [{
          type: "text" as const,
          text: [
            `MCP direct-tool result saved to ${relPath}.`,
            `The full result was not inlined into this tool result. Use the read tool on ${relPath} if you need it.`,
            "",
            `Preview (${preview.length}${truncated ? ` of ${previewText.length}` : ""} chars):`,
            preview || "(empty result)",
            truncated ? "\n[preview truncated]" : "",
          ].join("\n"),
        }],
        details: {
          ...(event.details ?? {}),
          mcpResultSpooled: true,
          mcpResultPath: relPath,
          originalPreviewChars: previewText.length,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[mcp-result-spooler] failed to spool tool result", error);
      try {
        await logLine(ctx.cwd, state, "spool_failed", { toolName: event.toolName, message });
      } catch {
        // Do not mask the original failure.
      }
      if (ctx.hasUI) ctx.ui.notify(`MCP result spooler failed for ${event.toolName}: ${message}`, "error");
      // Fail open: keep the original tool result rather than losing data.
      return;
    }
  });
}
