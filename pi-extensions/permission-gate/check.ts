/**
 * AST-based bash command checking using shfmt.
 *
 * Parses commands with `shfmt --tojson`, walks the syntax tree,
 * and evaluates ordered predicate rules from rules.yaml.
 *
 * Two phases:
 *   1. Statement rules — checked once against the whole AST.
 *   2. Command rules — checked per simple command. ALL must pass.
 *
 * Shared by the extension (index.ts) and the test runner (tests/run.mjs).
 */

import { execSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml } from "yaml";

// Cache resolved shfmt path to avoid repeated PATH lookups
const SHFMT_PATH = execSync("which shfmt", { encoding: "utf-8" }).trim();

// ── Types ───────────────────────────────────────────────────────────

export interface StatementPredicate {
	ast?: string[];
	background?: boolean;
	write_redirect_except?: string[];
}

export interface CommandPredicate {
	cmd?: string[];
	subcmd?: string[][];
	has_arg?: string[];
	arg_matches?: RegExp[];
	no_args?: boolean;
	assignments?: boolean;
}

export interface Rule<P> {
	action: "allow" | "deny";
	predicate: P;
}

export interface Rules {
	statement_rules: Rule<StatementPredicate>[];
	command_rules: Rule<CommandPredicate>[];
}

export interface CheckResult {
	allowed: boolean;
	reason?: string;
}

export interface DebugInfo {
	parsed: boolean;
	parse_error?: string;
	statement_match?: { action: string; reason: string };
	commands: {
		name: string;
		args: string[];
		allowed: boolean;
		reason?: string;
	}[];
}

// ── Load rules ──────────────────────────────────────────────────────

function toStringArray(val: unknown): string[] {
	if (val === undefined || val === null) return [];
	if (typeof val === "string") return [val];
	if (Array.isArray(val)) return val.map(String);
	return [String(val)];
}

function expandTilde(s: string): string {
	return s.startsWith("~") ? homedir() + s.slice(1) : s;
}

export function loadRules(dir: string): Rules {
	const raw = readFileSync(join(dir, "rules.yaml"), "utf-8");
	const doc = parseYaml(raw) ?? {};

	const statement_rules: Rule<StatementPredicate>[] = [];
	for (const entry of doc.statement_rules ?? []) {
		const [action, pred] = Object.entries(entry)[0] as [string, any];
		const p: StatementPredicate = {};
		if (pred.ast) p.ast = toStringArray(pred.ast);
		if (pred.background !== undefined) p.background = pred.background;
		if (pred.write_redirect_except) p.write_redirect_except = toStringArray(pred.write_redirect_except);
		statement_rules.push({ action: action as "allow" | "deny", predicate: p });
	}

	const command_rules: Rule<CommandPredicate>[] = [];
	for (const entry of doc.command_rules ?? []) {
		const [action, pred] = Object.entries(entry)[0] as [string, any];
		const p: CommandPredicate = {};
		if (pred.cmd) p.cmd = toStringArray(pred.cmd).map(expandTilde);
		if (pred.subcmd) p.subcmd = pred.subcmd;
		if (pred.has_arg) p.has_arg = toStringArray(pred.has_arg);
		if (pred.arg_matches) p.arg_matches = toStringArray(pred.arg_matches).map((s) => new RegExp(s, "i"));
		if (pred.no_args !== undefined) p.no_args = pred.no_args;
		if (pred.assignments !== undefined) p.assignments = pred.assignments;
		// Empty predicate object (catch-all) — all fields undefined
		command_rules.push({ action: action as "allow" | "deny", predicate: p });
	}

	return { statement_rules, command_rules };
}

/**
 * Try to load rules from a directory. Returns null if rules.yaml doesn't exist.
 */
export function tryLoadRules(dir: string): Rules | null {
	try {
		return loadRules(dir);
	} catch {
		return null;
	}
}

/**
 * Merge rules: project rules are prepended before global rules
 * so they take priority (first match wins).
 */
export function mergeRules(project: Rules, global: Rules): Rules {
	return {
		statement_rules: [...project.statement_rules, ...global.statement_rules],
		command_rules: [...project.command_rules, ...global.command_rules],
	};
}

// ── Parse ───────────────────────────────────────────────────────────

// shfmt redirect op codes
const WRITE_REDIRECT_OPS = new Set([
	54, // >
	55, // >>
	60, // >|
	64, // &>
]);

interface ShfmtResult {
	ast: any | null;
	error: string | null;
}

function parseShell(command: string): ShfmtResult {
	const result = spawnSync(SHFMT_PATH, ["--tojson"], {
		input: command,
		encoding: "utf-8",
		timeout: 5000,
	});

	if (result.error) {
		return { ast: null, error: `shfmt error: ${result.error.message}` };
	}

	if (result.status !== 0) {
		const msg = (result.stderr || "").trim();
		return { ast: null, error: `parse error: ${msg}` };
	}

	try {
		return { ast: JSON.parse(result.stdout), error: null };
	} catch (e: any) {
		return { ast: null, error: `JSON parse error: ${e.message}` };
	}
}

// ── AST walkers ─────────────────────────────────────────────────────

const POS_KEYS = new Set([
	"Pos", "End", "Position", "ValuePos", "ValueEnd",
	"Left", "Right", "OpPos",
]);

function isPosKey(key: string): boolean {
	return POS_KEYS.has(key);
}

/** Collect all Type values in the AST. */
function collectNodeTypes(node: any, types: Set<string>): void {
	if (!node || typeof node !== "object") return;
	if (node.Type) types.add(node.Type);

	for (const key of Object.keys(node)) {
		if (isPosKey(key)) continue;
		const val = node[key];
		if (Array.isArray(val)) {
			for (const item of val) collectNodeTypes(item, types);
		} else if (typeof val === "object" && val !== null) {
			collectNodeTypes(val, types);
		}
	}
}

/** Check for Background: true anywhere in the AST. */
function hasBackground(node: any): boolean {
	if (!node || typeof node !== "object") return false;
	if (node.Background === true) return true;

	for (const key of Object.keys(node)) {
		if (isPosKey(key)) continue;
		const val = node[key];
		if (Array.isArray(val)) {
			for (const item of val) {
				if (hasBackground(item)) return true;
			}
		} else if (typeof val === "object" && val !== null) {
			if (hasBackground(val)) return true;
		}
	}
	return false;
}

/** Info about a redirect. */
interface RedirectInfo {
	op: number;
	target: string | null;
}

/** Collect all redirects from Stmt.Redirs fields. */
function collectRedirects(node: any, out: RedirectInfo[]): void {
	if (!node || typeof node !== "object") return;

	if (Array.isArray(node.Redirs)) {
		for (const redir of node.Redirs) {
			out.push({
				op: redir.Op,
				target: redir.Word ? wordToString(redir.Word) : null,
			});
		}
	}

	for (const key of Object.keys(node)) {
		if (key === "Redirs" || isPosKey(key)) continue;
		const val = node[key];
		if (Array.isArray(val)) {
			for (const item of val) collectRedirects(item, out);
		} else if (typeof val === "object" && val !== null) {
			collectRedirects(val, out);
		}
	}
}

/** Info about a simple command (CallExpr). */
interface CommandInfo {
	name: string;
	args: string[];
	has_assigns: boolean;
}

/** Collect all CallExpr nodes with resolved command name and args. */
function collectCommands(node: any, out: CommandInfo[]): void {
	if (!node || typeof node !== "object") return;

	if (node.Type === "CallExpr") {
		const args: string[] = [];
		if (node.Args) {
			for (const arg of node.Args) {
				const val = wordToString(arg);
				if (val !== null) args.push(val);
			}
		}
		const has_assigns =
			Array.isArray(node.Assigns) && node.Assigns.length > 0;
		if (args.length > 0) {
			out.push({ name: args[0], args, has_assigns });
		} else if (has_assigns) {
			out.push({ name: "", args: [], has_assigns: true });
		}
		return;
	}

	for (const key of Object.keys(node)) {
		if (isPosKey(key)) continue;
		const val = node[key];
		if (Array.isArray(val)) {
			for (const item of val) collectCommands(item, out);
		} else if (typeof val === "object" && val !== null) {
			collectCommands(val, out);
		}
	}
}

// ── Word resolution ─────────────────────────────────────────────────

function wordToString(word: any): string | null {
	if (!word?.Parts || word.Parts.length === 0) return null;

	let result = "";
	for (const part of word.Parts) {
		switch (part.Type) {
			case "Lit":
				result += part.Value;
				break;
			case "SglQuoted":
				result += part.Value;
				break;
			case "DblQuoted":
				if (part.Parts?.every((p: any) => p.Type === "Lit")) {
					result += part.Parts.map((p: any) => p.Value).join("");
				} else {
					return null;
				}
				break;
			default:
				return null;
		}
	}
	return result;
}

// ── Statement features (extracted once) ─────────────────────────────

interface StatementFeatures {
	nodeTypes: Set<string>;
	background: boolean;
	writeRedirects: RedirectInfo[];
}

function extractStatementFeatures(ast: any): StatementFeatures {
	const nodeTypes = new Set<string>();
	collectNodeTypes(ast, nodeTypes);

	const redirects: RedirectInfo[] = [];
	collectRedirects(ast, redirects);
	const writeRedirects = redirects.filter((r) => WRITE_REDIRECT_OPS.has(r.op));

	return {
		nodeTypes,
		background: hasBackground(ast),
		writeRedirects,
	};
}

// ── Predicate matching ──────────────────────────────────────────────

function matchStatementRule(pred: StatementPredicate, feat: StatementFeatures): { matches: boolean; reason?: string } {
	// ast: matches if ANY listed type is present
	if (pred.ast) {
		const found = pred.ast.find((t) => feat.nodeTypes.has(t));
		if (!found) return { matches: false };
		return { matches: true, reason: `denied structure: ${found}` };
	}

	// background: matches if background is present
	if (pred.background !== undefined) {
		if (feat.background !== pred.background) return { matches: false };
		return { matches: true, reason: "background execution" };
	}

	// write_redirect_except: matches if any write redirect targets unlisted destination
	if (pred.write_redirect_except !== undefined) {
		const allowed = new Set(pred.write_redirect_except);
		const bad = feat.writeRedirects.find((r) => r.target === null || !allowed.has(r.target));
		if (!bad) return { matches: false };
		const target = bad.target ?? "(unresolvable)";
		return { matches: true, reason: `write redirect to: ${target}` };
	}

	// Empty predicate — always matches
	return { matches: true, reason: "catch-all" };
}

function resolveCommandName(name: string): string {
	return name.startsWith("~") ? homedir() + name.slice(1) : name;
}

function matchCommandRule(pred: CommandPredicate, cmd: CommandInfo): { matches: boolean; reason?: string } {
	const resolvedName = resolveCommandName(cmd.name);
	const userArgs = cmd.args.slice(1);

	// cmd: command name must match one of the listed names
	if (pred.cmd) {
		if (!pred.cmd.includes(cmd.name) && !pred.cmd.includes(resolvedName)) {
			return { matches: false };
		}
	}

	// assignments: command must have env var assignments
	if (pred.assignments !== undefined) {
		if (cmd.has_assigns !== pred.assignments) return { matches: false };
		if (pred.assignments) return { matches: true, reason: `env assignment before command: ${cmd.name || "(bare)"}` };
	}

	// no_args: command must have no arguments beyond name
	if (pred.no_args !== undefined) {
		const hasNoArgs = userArgs.length === 0;
		if (hasNoArgs !== pred.no_args) return { matches: false };
	}

	// has_arg: at least one of these args must be present
	if (pred.has_arg) {
		const found = pred.has_arg.some((a) => userArgs.includes(a));
		if (!found) return { matches: false };
		const matched = pred.has_arg.find((a) => userArgs.includes(a));
		return { matches: true, reason: `has arg: ${matched}` };
	}

	// arg_matches: at least one arg must match a pattern
	if (pred.arg_matches) {
		let matchedArg: string | null = null;
		for (const arg of userArgs) {
			if (pred.arg_matches.some((re) => re.test(arg))) {
				matchedArg = arg;
				break;
			}
		}
		if (!matchedArg) return { matches: false };
		return { matches: true, reason: `denied arg pattern: ${matchedArg}` };
	}

	// subcmd: args must start with one of the allowed chains
	if (pred.subcmd) {
		const match = pred.subcmd.some((chain) =>
			chain.every((expected, i) => userArgs[i] === expected),
		);
		if (!match) return { matches: false };
	}

	return { matches: true, reason: `command: ${cmd.name}` };
}

// ── Main entry points ───────────────────────────────────────────────

export function checkCommand(command: string, rules: Rules): CheckResult {
	// 1. Parse
	const { ast, error } = parseShell(command);
	if (!ast) {
		return { allowed: false, reason: error ?? "parse failed" };
	}

	// 2. Extract features
	const feat = extractStatementFeatures(ast);

	// 3. Statement rules — first match wins
	for (const rule of rules.statement_rules) {
		const m = matchStatementRule(rule.predicate, feat);
		if (m.matches) {
			if (rule.action === "deny") {
				return { allowed: false, reason: m.reason };
			}
			break; // allow — skip to command rules
		}
	}

	// 4. Command rules — each command must pass
	const commands: CommandInfo[] = [];
	collectCommands(ast, commands);
	if (commands.length === 0) {
		return { allowed: false, reason: "no commands found in AST" };
	}

	for (const cmd of commands) {
		let decided = false;
		for (const rule of rules.command_rules) {
			const m = matchCommandRule(rule.predicate, cmd);
			if (m.matches) {
				if (rule.action === "deny") {
					return { allowed: false, reason: m.reason };
				}
				decided = true;
				break; // this command is allowed, check next
			}
		}
		if (!decided) {
			return { allowed: false, reason: `command not allowed: ${cmd.name}` };
		}
	}

	return { allowed: true };
}

export function debugCommand(command: string, rules: Rules): DebugInfo {
	const { ast, error } = parseShell(command);
	if (!ast) {
		return {
			parsed: false,
			parse_error: error ?? "parse failed",
			commands: [],
		};
	}

	const feat = extractStatementFeatures(ast);

	let statement_match: { action: string; reason: string } | undefined;
	for (const rule of rules.statement_rules) {
		const m = matchStatementRule(rule.predicate, feat);
		if (m.matches) {
			statement_match = { action: rule.action, reason: m.reason ?? "" };
			break;
		}
	}

	const rawCommands: CommandInfo[] = [];
	collectCommands(ast, rawCommands);

	const commands = rawCommands.map((cmd) => {
		for (const rule of rules.command_rules) {
			const m = matchCommandRule(rule.predicate, cmd);
			if (m.matches) {
				return {
					name: cmd.name,
					args: cmd.args,
					allowed: rule.action === "allow",
					reason: m.reason,
				};
			}
		}
		return {
			name: cmd.name,
			args: cmd.args,
			allowed: false,
			reason: "no matching rule",
		};
	});

	return {
		parsed: true,
		statement_match,
		commands,
	};
}
