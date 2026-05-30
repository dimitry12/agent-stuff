/**
 * Permission Gate Extension v3 — AST-based
 *
 * Gates bash commands, file reads, writes, and edits.
 *
 * Bash: Parsed into an AST via `shfmt --tojson`. Structural features
 * (subshells, command substitution, redirects, etc.) are checked first,
 * then each simple command is checked against the allow list in rules.yaml.
 *
 * Read/Write/Edit: Path is resolved to absolute, then evaluated against
 * ordered allow/deny rules (first match wins, like firewall rules).
 * Default action when no rule matches is deny. The token {cwd} in rule
 * files is expanded to the current working directory at check time.
 *
 * If no approval is given within the configured timeout, sends a push
 * notification via ntfy.sh.
 *
 * Config files (global: ~/.pi/agent/extensions/permission-gate/):
 *   config.yaml          - ntfy topic, approval timeout, sandbox toggle, auto_deny
 *   rules.yaml           - ordered AST-based bash command rules
 *   read-rules.txt       - ordered allow/deny rules for reads
 *   write-rules.txt      - ordered allow/deny rules for writes
 *   edit-rules.txt       - ordered allow/deny rules for edits
 *
 * Per-project overrides (.pi/extensions/permission-gate/):
 *   Any of the above files. Rule files are prepended before global
 *   rules, so they take priority (first match wins). Config values
 *   from the project config.yaml override global values per-key.
 *   Session approvals always have the highest priority.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { createBashTool } from "@mariozechner/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join, dirname, resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { loadRules, tryLoadRules, mergeRules, checkCommand } from "./check.js";

const extDir = dirname(fileURLToPath(import.meta.url));

// --- Config ------------------------------------------------------------------

interface Config {
	ntfy_topic: string | null;
	approval_timeout_seconds: number;
	sandbox: boolean;
	auto_deny: boolean;
}

const CONFIG_DEFAULTS: Config = {
	ntfy_topic: null,
	approval_timeout_seconds: 300,
	sandbox: false,
	auto_deny: false,
};

function loadConfigFrom(dir: string): Record<string, unknown> {
	try {
		const raw = readFileSync(join(dir, "config.yaml"), "utf-8");
		return parseYaml(raw) ?? {};
	} catch {
		return {};
	}
}

/** Load global config, then overlay project config (project keys win). */
function resolveConfig(globalDir: string, projectDir: string): Config {
	const global = loadConfigFrom(globalDir);
	const project = loadConfigFrom(projectDir);
	const merged = { ...CONFIG_DEFAULTS, ...global, ...project };
	return {
		ntfy_topic: merged.ntfy_topic as Config["ntfy_topic"],
		approval_timeout_seconds: merged.approval_timeout_seconds as number,
		sandbox: merged.sandbox as boolean,
		auto_deny: merged.auto_deny as boolean,
	};
}

// --- Ntfy --------------------------------------------------------------------

// NOTE: title must be ASCII — HTTP headers reject non-ASCII (e.g. emoji).
// Use the Tags header for emoji instead (ntfy renders them as icons).
function zellijDeepLink(): string | null {
	const session = process.env.ZELLIJ_SESSION_NAME;
	if (!session) return null;
	try {
		const layout = require("node:child_process")
			.execSync("zellij action dump-layout", { encoding: "utf-8", timeout: 3000 });
		const tabLines = layout.split("\n").filter((l: string) => /^\s*tab /.test(l));
		const tabIndex = tabLines.findIndex((l: string) => l.includes("focus=true")) + 1;
		if (tabIndex > 0) return `za ${session} ${tabIndex}`;
	} catch {}
	return `za ${session}`;
}

async function sendNtfyPing(topic: string | null, title: string, message: string, cwd?: string): Promise<void> {
	if (!topic) return;
	try {
		const lines: string[] = [];
		const deepLink = zellijDeepLink();
		if (deepLink) lines.push(`$ ${deepLink}\n`);
		if (cwd) lines.push(`[${cwd}]`);
		lines.push(message);

		await fetch(`https://ntfy.sh/${topic}`, {
			method: "POST",
			headers: {
				"Title": title,
				"Priority": "high",
				"Tags": "warning,robot",
			},
			body: lines.join("\n"),
		});
	} catch (err) {
		console.error(`[permission-gate] Failed to send ntfy notification: ${err}`);
	}
}

function loadLines(filename: string): string[] {
	try {
		return readFileSync(join(extDir, filename), "utf-8")
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && !l.startsWith("#"));
	} catch {
		return [];
	}
}

/** Escape string for use inside a RegExp. */
function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- Ordered allow/deny rules ------------------------------------------------

interface PathRule {
	action: "allow" | "deny";
	pattern: string; // regex with ~ expanded, {cwd} left for runtime
}

/**
 * Load ordered allow/deny rules from a file.
 * Each non-comment line: "allow <regex>" or "deny <regex>"
 * ~ is expanded to home directory. {cwd} left for runtime expansion.
 */
function loadPathRules(filename: string, dir?: string): PathRule[] {
	const home = homedir();
	const lines = dir ? loadLinesFrom(join(dir, filename)) : loadLines(filename);
	return lines
		.map((line) => {
			const match = line.match(/^(allow|deny)\s+(.+)$/);
			if (!match) return null;
			return {
				action: match[1] as "allow" | "deny",
				pattern: match[2].replace(/~/g, home),
			};
		})
		.filter((r): r is PathRule => r !== null);
}

function loadLinesFrom(path: string): string[] {
	try {
		return readFileSync(path, "utf-8")
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && !l.startsWith("#"));
	} catch {
		return [];
	}
}

/**
 * Evaluate a resolved absolute path against ordered rules.
 * First matching rule wins. Returns "allow", "deny", or "deny" if no rule matches.
 */
function evaluatePathRules(resolved: string, rules: PathRule[], cwd: string): "allow" | "deny" {
	const escapedCwd = escapeRegExp(resolve(cwd));
	for (const rule of rules) {
		const expanded = rule.pattern.replace(/\{cwd\}/g, escapedCwd);
		if (new RegExp(expanded, "i").test(resolved)) {
			return rule.action;
		}
	}
	return "deny"; // default deny
}

function resolvePath(filePath: string, cwd: string): string {
	let p = filePath.startsWith("@") ? filePath.slice(1) : filePath;
	if (p === "~" || p.startsWith("~/")) {
		p = homedir() + p.slice(1);
	}
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

export default function (pi: ExtensionAPI) {
	const cwd = process.cwd();
	const projectDir = join(cwd, ".pi", "extensions", "permission-gate");

	// ── Config: global + project overlay ────────────────────────────
	const config = resolveConfig(extDir, projectDir);
	const ntfyTopic = process.env.PI_PERMISSION_GATE_NTFY_TOPIC?.trim() || config.ntfy_topic;
	const APPROVAL_TIMEOUT_MS = config.approval_timeout_seconds * 1000;

	// ── --yolo flag: start with gate disabled ───────────────────────
	pi.registerFlag("yolo", { description: "Disable permission gate for this session", type: "boolean", default: false });

	// ── Session-level gate mode overrides ───────────────────────────
	let autoAllowEnabled = false;
	let autoDenyOverride: boolean | undefined;
	let currentCtx: any | undefined;
	const shouldAutoDeny = () => autoDenyOverride ?? config.auto_deny;
	function updateGateStatus(ctx: any) {
		if (autoAllowEnabled) {
			ctx.ui.setStatus("permission-gate", ctx.ui.theme.fg("error", "❌ Gate auto-allow"));
		} else if (shouldAutoDeny()) {
			ctx.ui.setStatus("permission-gate", ctx.ui.theme.fg("warning", "⛔ Gate auto-deny"));
		} else {
			ctx.ui.setStatus("permission-gate", ctx.ui.theme.fg("success", "✅ Gate on"));
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		if (pi.getFlag("yolo")) {
			autoAllowEnabled = true;
			autoDenyOverride = false;
			ctx.ui.setStatus("permission-gate", ctx.ui.theme.fg("error", "❌ Gate auto-allow (--yolo)"));
			ctx.ui.notify("Permission gate auto-allow enabled via --yolo", "warning");
		} else {
			updateGateStatus(ctx);
		}
	});

	pi.events.on("sandbox:on", () => {
		autoAllowEnabled = true;
		autoDenyOverride = false;
		if (currentCtx) {
			updateGateStatus(currentCtx);
			currentCtx.ui.notify("Permission gate auto-allow enabled because sandbox is on", "info");
		}
	});

	pi.events.on("sandbox:off", () => {
		autoAllowEnabled = false;
		autoDenyOverride = undefined;
		if (currentCtx) {
			updateGateStatus(currentCtx);
			currentCtx.ui.notify("Permission gate reset to configured default because sandbox is off", "info");
		}
	});

	pi.registerCommand("gate-on", {
		description: "Reset permission gate to configured default mode for this session",
		handler: async (_args, ctx) => {
			autoAllowEnabled = false;
			autoDenyOverride = undefined;
			updateGateStatus(ctx);
			ctx.ui.notify(
				shouldAutoDeny()
					? "Permission gate reset to configured default (auto-deny)"
					: "Permission gate reset to configured default (approval prompts enabled)",
				"info",
			);
		},
	});

	pi.registerCommand("gate-auto-allow", {
		description: "Toggle permission gate auto-allow for this session (bypass all gate checks)",
		handler: async (_args, ctx) => {
			autoAllowEnabled = !autoAllowEnabled;
			if (autoAllowEnabled) {
				autoDenyOverride = false;
				ctx.ui.notify("Permission gate auto-allow enabled for this session", "warning");
			} else {
				ctx.ui.notify("Permission gate auto-allow disabled", "info");
			}
			updateGateStatus(ctx);
		},
	});

	pi.registerCommand("gate-auto-deny", {
		description: "Toggle permission gate auto-deny for this session (block denied calls without prompting)",
		handler: async (_args, ctx) => {
			const nextAutoDeny = !shouldAutoDeny();
			autoDenyOverride = nextAutoDeny;
			if (nextAutoDeny) {
				autoAllowEnabled = false;
				ctx.ui.notify("Permission gate auto-deny enabled for this session", "warning");
			} else {
				ctx.ui.notify("Permission gate auto-deny disabled for this session", "info");
			}
			updateGateStatus(ctx);
		},
	});

	// ── Bash rules: project prepended before global ─────────────────
	const globalBashRules = loadRules(extDir);
	const projectBashRules = tryLoadRules(projectDir);
	const bashRules = projectBashRules
		? mergeRules(projectBashRules, globalBashRules)
		: globalBashRules;

	// ── Sandboxed bash tool ─────────────────────────────────────────────
	// On macOS, wrap every bash command in sandbox-exec using the Seatbelt
	// profile shipped alongside this extension.
	if (config.sandbox && process.platform === "darwin") {
		const sandboxProfile = join(extDir, "sandbox.sb");
		const sandboxedBash = createBashTool(cwd, {
			spawnHook: (ctx) => {
				const escaped = ctx.command.replace(/'/g, "'\\''");
				return {
					...ctx,
					command: `sandbox-exec -f '${sandboxProfile}' -D 'CWD=${ctx.cwd}' bash -c '${escaped}'`,
				};
			},
		});
		pi.registerTool(sandboxedBash);
	}

	// ── Path rules: project prepended before global ─────────────────
	const globalPathRules = {
		read:  loadPathRules("read-rules.txt"),
		write: loadPathRules("write-rules.txt"),
		edit:  loadPathRules("edit-rules.txt"),
	};
	const pathRules = {
		read:  [...loadPathRules("read-rules.txt", projectDir), ...globalPathRules.read],
		write: [...loadPathRules("write-rules.txt", projectDir), ...globalPathRules.write],
		edit:  [...loadPathRules("edit-rules.txt", projectDir), ...globalPathRules.edit],
	};

	// In-memory session allow rules: paths approved with "Yes, for session"
	// are prepended at evaluation time so they take priority.
	const sessionAllows = {
		read:  [] as PathRule[],
		write: [] as PathRule[],
		edit:  [] as PathRule[],
	};

	// --- Checkpoint integration -------------------------------------------------
	// When git-checkpoint is enabled, allow writes and edits under the repo root.
	const checkpointRules: PathRule[] = [];

	pi.events.on("checkpoint:enabled", (data: { root: string }) => {
		const pattern = "^" + escapeRegExp(data.root);
		checkpointRules.length = 0;
		checkpointRules.push({ action: "allow", pattern });
	});

	pi.events.on("checkpoint:disabled", () => {
		checkpointRules.length = 0;
	});

	const approvedToolCallIds = new Set<string>();

	pi.on("tool_call", async (event, ctx) => {
		if (autoAllowEnabled) return undefined;

		if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
			const path = event.input.path as string;
			const resolved = resolvePath(path, ctx.cwd);
			const tool = event.toolName;

			// Evaluate: checkpoint allows, then session allows, then file rules
			const cpRules = (tool === "write" || tool === "edit") ? checkpointRules : [];
			const allRules = [...cpRules, ...sessionAllows[tool], ...pathRules[tool]];
			const decision = evaluatePathRules(resolved, allRules, ctx.cwd);

			if (decision === "deny") {
				const label = tool.charAt(0).toUpperCase() + tool.slice(1);

				if (shouldAutoDeny()) {
					return { block: true, reason: `${label}: denied by rules` };
				}

				if (!ctx.hasUI) {
					return { block: true, reason: `${label}: denied by rules (no UI for confirmation)` };
				}

				const ntfyTimer = setTimeout(() => {
					sendNtfyPing(ntfyTopic, "pi: approval needed", `${tool}: ${path}`, ctx.cwd);
				}, APPROVAL_TIMEOUT_MS);

				const choice = await ctx.ui.select(`Allow?`, ["Yes", "No", "Yes, for session"]);
				clearTimeout(ntfyTimer);

				if (choice !== "Yes" && choice !== "Yes, for session") {
					return { block: true, reason: "Blocked by user" };
				}

				if (choice === "Yes, for session") {
					sessionAllows[tool].push({ action: "allow", pattern: "^" + escapeRegExp(resolved) });
				}

				approvedToolCallIds.add(event.toolCallId);
			}
			return undefined;
		}

		if (event.toolName === "bash") {
			const result = checkCommand(event.input.command as string, bashRules);
			if (!result.allowed) {
				if (shouldAutoDeny()) {
					return { block: true, reason: result.reason };
				}

				if (!ctx.hasUI) {
					return { block: true, reason: `${result.reason} (no UI for confirmation)` };
				}

				const cmdPreview = (event.input.command as string).slice(0, 120);
				const ntfyTimer = setTimeout(() => {
					sendNtfyPing(ntfyTopic, "pi: approval needed", `bash: ${cmdPreview}`, ctx.cwd);
				}, APPROVAL_TIMEOUT_MS);

				const choice = await ctx.ui.select(`Allow?`, ["Yes", "No"]);
				clearTimeout(ntfyTimer);

				if (choice !== "Yes") {
					return { block: true, reason: "Blocked by user" };
				}

				approvedToolCallIds.add(event.toolCallId);
			}

			return undefined;
		}

		const reason = `Tool "${event.toolName}" is not explicitly handled by permission-gate`;
		if (shouldAutoDeny()) {
			return { block: true, reason };
		}

		if (!ctx.hasUI) {
			return { block: true, reason: `${reason} (no UI for confirmation)` };
		}

		let argsPreview = "";
		try {
			argsPreview = JSON.stringify(event.input).slice(0, 160);
		} catch {
			argsPreview = "(unserializable args)";
		}
		const ntfyTimer = setTimeout(() => {
			sendNtfyPing(ntfyTopic, "pi: approval needed", `${event.toolName}: ${argsPreview}`, ctx.cwd);
		}, APPROVAL_TIMEOUT_MS);

		const choice = await ctx.ui.select(`Allow unknown tool "${event.toolName}"?`, ["Yes", "No"]);
		clearTimeout(ntfyTimer);

		if (choice !== "Yes") {
			return { block: true, reason: "Blocked by user" };
		}

		approvedToolCallIds.add(event.toolCallId);
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {

		if (approvedToolCallIds.has(event.toolCallId)) {
			approvedToolCallIds.delete(event.toolCallId);
			const text = event.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			return {
				content: [{ type: "text", text: "[⚠️ user-approved]\n" + text }],
			};
		}

		return undefined;
	});
}
