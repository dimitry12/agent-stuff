/**
 * Sandbox Extension - OS-level sandboxing for bash and file tools
 *
 * Uses @anthropic-ai/sandbox-runtime to enforce filesystem and network
 * restrictions on bash commands and read/write/edit file operations at the OS level (sandbox-exec on macOS,
 * bubblewrap on Linux).
 *
 * Config files (merged, project takes precedence):
 * - ~/.srt-settings.json (global, same default used by the srt CLI)
 * - <cwd>/.pi/sandbox.json (project-local)
 *
 * Example .pi/sandbox.json:
 * ```json
 * {
 *   "enabled": true,
 *   "network": {
 *     "allowedDomains": ["github.com", "*.github.com"],
 *     "deniedDomains": []
 *   },
 *   "filesystem": {
 *     "denyRead": ["~/.ssh", "~/.aws"],
 *     "allowWrite": [".", "/tmp"],
 *     "denyWrite": [".env"]
 *   }
 * }
 * ```
 *
 * Usage:
 * - `pi -e ./sandbox` - sandbox enabled with default/config settings
 * - `pi -e ./sandbox --no-sandbox` - disable sandboxing
 * - `/sandbox` - show current sandbox configuration
 *
 * Setup:
 * 1. Copy sandbox/ directory to ~/.pi/agent/extensions/
 * 2. Run `npm install` in ~/.pi/agent/extensions/sandbox/
 *
 * Linux also requires: bubblewrap, socat, ripgrep
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	type BashOperations,
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
	type EditOperations,
	type ReadOperations,
	type WriteOperations,
} from "@mariozechner/pi-coding-agent";

interface SandboxConfig extends SandboxRuntimeConfig {
	enabled?: boolean;
}

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const INSTRUCTIONS_PATH = join(EXTENSION_DIR, "sandbox-instructions.md");

const DEFAULT_CONFIG: SandboxConfig = {
	enabled: true,
	network: {
		allowedDomains: [
			"npmjs.org",
			"*.npmjs.org",
			"registry.npmjs.org",
			"registry.yarnpkg.com",
			"pypi.org",
			"*.pypi.org",
			"github.com",
			"*.github.com",
			"api.github.com",
			"raw.githubusercontent.com",
		],
		deniedDomains: [],
	},
	filesystem: {
		denyRead: ["~/.ssh", "~/.aws", "~/.gnupg"],
		allowWrite: [".", "/tmp"],
		denyWrite: [".env", ".env.*", "*.pem", "*.key"],
	},
};

function loadConfig(cwd: string): SandboxConfig {
	const projectConfigPath = join(cwd, ".pi", "sandbox.json");
	const globalConfigPath = join(homedir(), ".srt-settings.json");

	let globalConfig: Partial<SandboxConfig> = {};
	let projectConfig: Partial<SandboxConfig> = {};

	if (existsSync(globalConfigPath)) {
		try {
			globalConfig = JSON.parse(readFileSync(globalConfigPath, "utf-8"));
		} catch (e) {
			console.error(`Warning: Could not parse ${globalConfigPath}: ${e}`);
		}
	}

	if (existsSync(projectConfigPath)) {
		try {
			projectConfig = JSON.parse(readFileSync(projectConfigPath, "utf-8"));
		} catch (e) {
			console.error(`Warning: Could not parse ${projectConfigPath}: ${e}`);
		}
	}

	return deepMerge(deepMerge(DEFAULT_CONFIG, globalConfig), projectConfig);
}

function deepMerge(base: SandboxConfig, overrides: Partial<SandboxConfig>): SandboxConfig {
	const result: SandboxConfig = { ...base, ...overrides };

	if (overrides.enabled !== undefined) result.enabled = overrides.enabled;
	if (overrides.network) {
		result.network = { ...base.network, ...overrides.network };
	}
	if (overrides.filesystem) {
		result.filesystem = { ...base.filesystem, ...overrides.filesystem };
	}

	return result;
}

function addUniquePath(paths: string[] | undefined, path: string): string[] {
	return Array.from(new Set([...(paths ?? []), path]));
}

function resolveUserPath(input: string, cwd: string): string {
	const path = input.trim();
	if (path.startsWith("~") || isAbsolute(path)) return path;
	return resolve(cwd, path);
}

function comparablePath(input: string, cwd: string): string {
	const path = input.trim();
	const expandedPath = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	return isAbsolute(expandedPath) ? resolve(expandedPath) : resolve(cwd, expandedPath);
}

function shellQuote(input: string): string {
	return `'${input.replace(/'/g, `'\\''`)}'`;
}

function getSandboxProcessEnv(cwd: string, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return {
		...process.env,
		...env,
		UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(cwd, ".uv-cache"),
		DVC_GLOBAL_CONFIG_DIR: process.env.DVC_GLOBAL_CONFIG_DIR ?? join(cwd, ".dvc-global-config"),
		DVC_SYSTEM_CONFIG_DIR: process.env.DVC_SYSTEM_CONFIG_DIR ?? join(cwd, ".dvc-system-config"),
		DVC_SITE_CACHE_DIR: process.env.DVC_SITE_CACHE_DIR ?? join(cwd, ".dvc-site-cache"),
		DVC_NO_ANALYTICS: process.env.DVC_NO_ANALYTICS ?? "1",
	};
}

function killProcessGroup(child: ReturnType<typeof spawn>) {
	if (!child.pid) return;
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

function runSandboxedCapture(
	command: string,
	cwd: string,
	getConfig: () => SandboxConfig | undefined,
	options: { input?: string | Buffer; signal?: AbortSignal } = {},
): Promise<Buffer> {
	if (!existsSync(cwd)) {
		throw new Error(`Working directory does not exist: ${cwd}`);
	}

	return new Promise((resolvePromise, reject) => {
		void (async () => {
			try {
				const wrappedCommand = await SandboxManager.wrapWithSandbox(command, undefined, getConfig(), options.signal);
				const child = spawn("bash", ["-c", wrappedCommand], {
					cwd,
					detached: true,
					env: getSandboxProcessEnv(cwd),
					stdio: ["pipe", "pipe", "pipe"],
				});

				const stdoutChunks: Buffer[] = [];
				const stderrChunks: Buffer[] = [];
				let settled = false;

				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					options.signal?.removeEventListener("abort", onAbort);
					fn();
				};

				const onAbort = () => {
					killProcessGroup(child);
					settle(() => reject(new Error("aborted")));
				};

				options.signal?.addEventListener("abort", onAbort, { once: true });
				child.stdout?.on("data", (data) => stdoutChunks.push(Buffer.from(data)));
				child.stderr?.on("data", (data) => stderrChunks.push(Buffer.from(data)));
				child.on("error", (err) => settle(() => reject(err)));
				child.on("close", (code) => {
					settle(() => {
						if (options.signal?.aborted) {
							reject(new Error("aborted"));
							return;
						}
						if (code !== 0) {
							const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();
							const stdout = Buffer.concat(stdoutChunks).toString("utf-8").trim();
							reject(new Error(`Sandboxed command failed (${code}): ${stderr || stdout || command}`));
							return;
						}
						resolvePromise(Buffer.concat(stdoutChunks));
					});
				});

				if (options.input !== undefined) {
					child.stdin?.end(options.input);
				} else {
					child.stdin?.end();
				}
			} catch (error) {
				reject(error);
			}
		})();
	});
}

function createSandboxedReadOps(cwd: string, getConfig: () => SandboxConfig | undefined, signal?: AbortSignal): ReadOperations {
	return {
		readFile: (path) => runSandboxedCapture(`cat -- ${shellQuote(path)}`, cwd, getConfig, { signal }),
		access: (path) => runSandboxedCapture(`test -r ${shellQuote(path)}`, cwd, getConfig, { signal }).then(() => {}),
		detectImageMimeType: async (path) => {
			try {
				const output = await runSandboxedCapture(`file --mime-type -b -- ${shellQuote(path)}`, cwd, getConfig, { signal });
				const mimeType = output.toString("utf-8").trim();
				return ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mimeType) ? mimeType : null;
			} catch {
				return null;
			}
		},
	};
}

function createSandboxedWriteOps(cwd: string, getConfig: () => SandboxConfig | undefined, signal?: AbortSignal): WriteOperations {
	return {
		mkdir: (dir) => runSandboxedCapture(`mkdir -p -- ${shellQuote(dir)}`, cwd, getConfig, { signal }).then(() => {}),
		writeFile: (path, content) => runSandboxedCapture(`cat > ${shellQuote(path)}`, cwd, getConfig, { input: content, signal }).then(() => {}),
	};
}

function createSandboxedEditOps(cwd: string, getConfig: () => SandboxConfig | undefined, signal?: AbortSignal): EditOperations {
	const readOps = createSandboxedReadOps(cwd, getConfig, signal);
	const writeOps = createSandboxedWriteOps(cwd, getConfig, signal);
	return {
		readFile: readOps.readFile,
		writeFile: writeOps.writeFile,
		access: (path) => runSandboxedCapture(`test -r ${shellQuote(path)} && test -w ${shellQuote(path)}`, cwd, getConfig, { signal }).then(() => {}),
	};
}

function createSandboxedBashOps(getConfig: () => SandboxConfig | undefined): BashOperations {
	return {
		async exec(command, cwd, { onData, signal, timeout, env }) {
			if (!existsSync(cwd)) {
				throw new Error(`Working directory does not exist: ${cwd}`);
			}

			const wrappedCommand = await SandboxManager.wrapWithSandbox(command, undefined, getConfig());

			return new Promise((resolve, reject) => {
				const child = spawn("bash", ["-c", wrappedCommand], {
					cwd,
					detached: true,
					env: getSandboxProcessEnv(cwd, env),
					stdio: ["ignore", "pipe", "pipe"],
				});

				let timedOut = false;
				let timeoutHandle: NodeJS.Timeout | undefined;

				if (timeout !== undefined && timeout > 0) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						killProcessGroup(child);
					}, timeout * 1000);
				}

				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);

				child.on("error", (err) => {
					if (timeoutHandle) clearTimeout(timeoutHandle);
					reject(err);
				});

				const onAbort = () => {
					killProcessGroup(child);
				};

				signal?.addEventListener("abort", onAbort, { once: true });

				child.on("close", (code) => {
					if (timeoutHandle) clearTimeout(timeoutHandle);
					signal?.removeEventListener("abort", onAbort);

					if (signal?.aborted) {
						reject(new Error("aborted"));
					} else if (timedOut) {
						reject(new Error(`timeout:${timeout}`));
					} else {
						resolve({ exitCode: code });
					}
				});
			});
		},
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerFlag("no-sandbox", {
		description: "Disable OS-level sandboxing for bash/read/write/edit tools",
		type: "boolean",
		default: false,
	});

	const localCwd = process.cwd();
	const localRead = createReadTool(localCwd);
	const localWrite = createWriteTool(localCwd);
	const localEdit = createEditTool(localCwd);
	const localBash = createBashTool(localCwd);

	let sandboxEnabled = false;
	let sandboxInitialized = false;
	let activeConfig: SandboxConfig | undefined;

	function setSandboxOffStatus(ctx: any) {
		ctx.ui.setStatus("sandbox", ctx.ui.theme.fg("error", "❌ Sandbox off"));
	}

	function emitSandboxOn(config: SandboxConfig) {
		pi.events.emit("sandbox:on", { config });
		pi.events.emit("sandbox:state", { enabled: true, config });
	}

	function emitSandboxOff(reason: string) {
		pi.events.emit("sandbox:off", { reason });
		pi.events.emit("sandbox:state", { enabled: false, reason });
	}

	function setSandboxStatus(ctx: any, config: SandboxConfig) {
		const networkCount = config.network?.allowedDomains?.length ?? 0;
		const writeCount = config.filesystem?.allowWrite?.length ?? 0;
		ctx.ui.setStatus(
			"sandbox",
			ctx.ui.theme.fg("success", `✅ Sandbox on: ${networkCount} domains, ${writeCount} write paths`),
		);
	}

	async function disableSandbox(ctx: any, message = "Sandbox disabled for this session") {
		sandboxEnabled = false;
		activeConfig = undefined;
		if (sandboxInitialized) {
			try {
				await SandboxManager.reset();
			} catch {
				// Ignore cleanup errors.
			}
			sandboxInitialized = false;
		}
		setSandboxOffStatus(ctx);
		emitSandboxOff(message);
		ctx.ui.notify(message, "warning");
	}

	async function enableSandbox(ctx: any, message = "Sandbox initialized") {
		const noSandbox = pi.getFlag("no-sandbox") as boolean;
		if (noSandbox) {
			await disableSandbox(ctx, "Sandbox disabled via --no-sandbox");
			return;
		}

		const config = loadConfig(ctx.cwd);
		if (!config.enabled) {
			await disableSandbox(ctx, "Sandbox disabled via config");
			return;
		}

		const platform = process.platform;
		if (platform !== "darwin" && platform !== "linux") {
			await disableSandbox(ctx, `Sandbox not supported on ${platform}`);
			return;
		}

		try {
			if (sandboxInitialized) {
				await SandboxManager.reset();
				sandboxInitialized = false;
			}

			const configExt = config as unknown as {
				ignoreViolations?: Record<string, string[]>;
				enableWeakerNestedSandbox?: boolean;
			};

			await SandboxManager.initialize({
				...config,
				ignoreViolations: configExt.ignoreViolations,
				enableWeakerNestedSandbox: configExt.enableWeakerNestedSandbox,
			});

			sandboxEnabled = true;
			sandboxInitialized = true;
			activeConfig = config;
			setSandboxStatus(ctx, config);
			emitSandboxOn(config);
			ctx.ui.notify(message, "info");
		} catch (err) {
			const reason = `Sandbox initialization failed: ${err instanceof Error ? err.message : err}`;
			sandboxEnabled = false;
			activeConfig = undefined;
			setSandboxOffStatus(ctx);
			emitSandboxOff(reason);
			ctx.ui.notify(reason, "error");
		}
	}

	pi.registerTool({
		...localRead,
		label: "read (sandboxed)",
		async execute(id, params, signal, onUpdate, _ctx) {
			if (!sandboxEnabled || !sandboxInitialized) {
				return localRead.execute(id, params, signal, onUpdate);
			}

			const sandboxedRead = createReadTool(localCwd, {
				operations: createSandboxedReadOps(localCwd, () => activeConfig, signal),
			});
			return sandboxedRead.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localWrite,
		label: "write (sandboxed)",
		async execute(id, params, signal, onUpdate, _ctx) {
			if (!sandboxEnabled || !sandboxInitialized) {
				return localWrite.execute(id, params, signal, onUpdate);
			}

			const sandboxedWrite = createWriteTool(localCwd, {
				operations: createSandboxedWriteOps(localCwd, () => activeConfig, signal),
			});
			return sandboxedWrite.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localEdit,
		label: "edit (sandboxed)",
		async execute(id, params, signal, onUpdate, _ctx) {
			if (!sandboxEnabled || !sandboxInitialized) {
				return localEdit.execute(id, params, signal, onUpdate);
			}

			const sandboxedEdit = createEditTool(localCwd, {
				operations: createSandboxedEditOps(localCwd, () => activeConfig, signal),
			});
			return sandboxedEdit.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localBash,
		label: "bash (sandboxed)",
		async execute(id, params, signal, onUpdate, _ctx) {
			if (!sandboxEnabled || !sandboxInitialized) {
				return localBash.execute(id, params, signal, onUpdate);
			}

			const sandboxedBash = createBashTool(localCwd, {
				operations: createSandboxedBashOps(() => activeConfig),
			});
			return sandboxedBash.execute(id, params, signal, onUpdate);
		},
	});

	pi.on("user_bash", () => {
		if (!sandboxEnabled || !sandboxInitialized) return;
		return { operations: createSandboxedBashOps(() => activeConfig) };
	});

	pi.on("before_agent_start", async (event) => {
		if (!sandboxEnabled || !sandboxInitialized || !activeConfig) return;

		let instructions = "The bash, read, write, and edit tools execute their filesystem operations in an OS-level sandbox.";
		try {
			instructions = readFileSync(INSTRUCTIONS_PATH, "utf-8").trim();
		} catch {
			// Fall back to inline instructions if the optional markdown file is missing.
		}

		return {
			systemPrompt:
				event.systemPrompt +
				`

${instructions}

Sandbox configuration currently in use:

\`\`\`json
${JSON.stringify(activeConfig, null, 2)}
\`\`\`
`,
		};
	});

	pi.on("session_start", async (_event, ctx) => {
		await enableSandbox(ctx);
	});

	pi.on("session_shutdown", async () => {
		if (sandboxInitialized) {
			try {
				await SandboxManager.reset();
			} catch {
				// Ignore cleanup errors
			}
		}
	});

	pi.registerCommand("sandbox-on", {
		description: "Enable sandboxing for bash/read/write/edit tools in this session",
		handler: async (_args, ctx) => {
			await enableSandbox(ctx, "Sandbox enabled for this session");
		},
	});

	pi.registerCommand("sandbox-off", {
		description: "Disable sandboxing for bash/read/write/edit tools in this session",
		handler: async (_args, ctx) => {
			await disableSandbox(ctx);
		},
	});

	pi.registerShortcut("ctrl+s", {
		description: "Toggle sandboxing on/off",
		handler: async (ctx) => {
			if (sandboxEnabled && sandboxInitialized) {
				await disableSandbox(ctx);
			} else {
				await enableSandbox(ctx, "Sandbox enabled for this session");
			}
		},
	});

	pi.registerCommand("sandbox-allow-read", {
		description: "Allow an extra read-only path for this sandboxed session",
		handler: async (args, ctx) => {
			if (!sandboxEnabled || !sandboxInitialized || !activeConfig) {
				ctx.ui.notify("Sandbox is disabled", "info");
				return;
			}

			const rawPath = args.trim();
			if (!rawPath) {
				ctx.ui.notify("Usage: /sandbox-allow-read <path>", "info");
				return;
			}

			const allowedPath = resolveUserPath(rawPath, ctx.cwd);
			activeConfig = {
				...activeConfig,
				filesystem: {
					...activeConfig.filesystem,
					allowRead: addUniquePath(activeConfig.filesystem?.allowRead, allowedPath),
				},
			};
			SandboxManager.updateConfig(activeConfig);

			ctx.ui.notify(`Sandbox read access allowed for this session: ${allowedPath}`, "info");
		},
	});

	pi.registerCommand("sandbox-allow-write", {
		description: "Allow an extra writable path for this sandboxed session",
		handler: async (args, ctx) => {
			if (!sandboxEnabled || !sandboxInitialized || !activeConfig) {
				ctx.ui.notify("Sandbox is disabled", "info");
				return;
			}

			const rawPath = args.trim();
			if (!rawPath) {
				ctx.ui.notify("Usage: /sandbox-allow-write <path>", "info");
				return;
			}

			const allowedPath = resolveUserPath(rawPath, ctx.cwd);
			const allowedComparablePath = comparablePath(allowedPath, ctx.cwd);
			const previousDenyWrite = activeConfig.filesystem?.denyWrite ?? [];
			const remainingDenyWrite = previousDenyWrite.filter(
				(path) => comparablePath(path, ctx.cwd) !== allowedComparablePath,
			);
			const removedDenyWrite = previousDenyWrite.filter(
				(path) => comparablePath(path, ctx.cwd) === allowedComparablePath,
			);

			activeConfig = {
				...activeConfig,
				filesystem: {
					...activeConfig.filesystem,
					allowRead: addUniquePath(activeConfig.filesystem?.allowRead, allowedPath),
					allowWrite: addUniquePath(activeConfig.filesystem?.allowWrite, allowedPath),
					denyWrite: remainingDenyWrite,
				},
			};
			SandboxManager.updateConfig(activeConfig);

			const removedMessage =
				removedDenyWrite.length > 0
					? ` Removed matching denyWrite entries for this session: ${removedDenyWrite.join(", ")}`
					: "";
			ctx.ui.notify(`Sandbox write access allowed for this session: ${allowedPath}.${removedMessage}`, "warning");
		},
	});

	pi.registerCommand("sandbox", {
		description: "Show the full effective sandbox configuration",
		handler: async (_args, ctx) => {
			if (!sandboxEnabled || !activeConfig) {
				ctx.ui.notify("Sandbox is disabled", "info");
				return;
			}

			ctx.ui.notify(`Sandbox effective configuration:\n\n${JSON.stringify(activeConfig, null, 2)}`, "info");
		},
	});
}
