/**
 * Git Checkpoint Extension
 *
 * Creates git stash checkpoints per agent cycle. Persisted as git refs under
 * refs/pi-checkpoint/ so they survive crashes. Browse and view via /diff.
 *
 * User-controlled via /checkpoint (toggle on/off).
 * Requires being inside a git repository.
 *
 * Limitation: git stash create only captures changes to tracked files.
 * Brand-new files (untracked) are invisible to stash and won't appear
 * in checkpoints or /diff. For checkpoints to be useful, the files the
 * agent modifies must already be committed (or at least git-added).
 *
 * See also: examples/extensions/git-checkpoint.ts
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { DynamicBorder, getMarkdownTheme } from "@mariozechner/pi-coding-agent";
import { Container, Markdown, matchesKey, type SelectItem, SelectList, Text } from "@mariozechner/pi-tui";

export default function (pi: ExtensionAPI) {
	let enabled = false;
	let lastRef: string | undefined;
	let candidateRef: string | undefined;
	let lastStoredTree: string | undefined;

	pi.registerCommand("checkpoint", {
		description: "Toggle git checkpoint tracking on/off",
		handler: async (_args, ctx) => {
			if (enabled) {
				enabled = false;
				pi.events.emit("checkpoint:disabled", {});
				ctx.ui.setStatus("checkpoint", undefined);
				ctx.ui.notify("Git checkpoints disabled", "info");
				return;
			}

			const { code, stdout } = await pi.exec("git", ["rev-parse", "--show-toplevel"], { timeout: 5000 });
			if (code !== 0) {
				ctx.ui.notify("Not inside a git repository — cannot enable checkpoints", "warning");
				return;
			}

			const root = stdout.trim();
			enabled = true;
			pi.events.emit("checkpoint:enabled", { root });
			ctx.ui.setStatus("checkpoint", ctx.ui.theme.fg("accent", `● checkpoint [${root}]`));
			ctx.ui.notify(`Git checkpoints enabled — repo root: ${root}`, "info");
		},
	});

	pi.on("agent_start", async () => {
		if (!enabled) return;
		// Snapshot before the agent makes any changes
		const { stdout } = await pi.exec("git", ["stash", "create"]);
		// If tree is clean, stash create returns empty — use HEAD as baseline
		candidateRef = stdout.trim() || "HEAD";

		// Deduplicate: skip if tree is identical to the last stored checkpoint
		const { stdout: tree } = await pi.exec("git", ["rev-parse", `${candidateRef}^{tree}`], { timeout: 5000 });
		const treeHash = tree.trim();

		if (treeHash !== lastStoredTree) {
			const ts = Date.now();
			await pi.exec("git", ["update-ref", `refs/pi-checkpoint/${ts}`, candidateRef]);
			lastStoredTree = treeHash;
		}
	});

	pi.on("agent_end", async () => {
		if (!enabled || !candidateRef) return;
		// Only update lastRef if the agent actually changed files
		// git diff --quiet exits with 1 when there are differences
		const { code } = await pi.exec("git", ["diff", "--quiet", candidateRef, "--"], { timeout: 5000 });
		if (code !== 0) {
			lastRef = candidateRef;
		}
	});

	// --- Fork rollback (disabled) -----------------------------------------------
	// The original extension offered to restore code on /fork via
	// session_before_fork. This relied on an in-memory map (entryId → stash ref)
	// which breaks on extension reload and suffers from currentEntryId not being
	// set when agent_start fires (it's populated by tool_result, which runs
	// later). Possible fixes:
	//
	// 1. Encode entryId in the persisted ref name:
	//    refs/pi-checkpoint/<timestamp>-<entryId>
	//    Then session_before_fork scans refs for matching entryId suffix.
	//    Problem: currentEntryId still not available at agent_start. Could
	//    rename the ref retroactively in tool_result once we know the ID.
	//
	// 2. Correlate by timestamp: look up the fork entry's timestamp from
	//    sessionManager, find the checkpoint ref closest in time.
	//    Simpler, no entryId encoding needed, but approximate.
	//
	// For now, /diff lets the user manually browse and restore checkpoints.

	/** Show a syntax-highlighted diff viewer for a given ref */
	async function showDiffViewer(ref: string, label: string, ctx: any) {
		const { stdout: rawDiff, code } = await pi.exec("git", ["diff", ref, "--"], { timeout: 15000 });

		if (code !== 0) {
			ctx.ui.notify("git diff failed", "error");
			return;
		}

		if (rawDiff.trim().length === 0) {
			ctx.ui.notify(`No changes since ${label}`, "info");
			return;
		}

		const mdText = "```diff\n" + rawDiff + "\n```";
		const mdTheme = getMarkdownTheme();

		await ctx.ui.custom<void>((_tui: any, theme: any, _kb: any, done: () => void) => {
			const container = new Container();
			container.addChild(new Text(theme.fg("accent", theme.bold(` Diff: ${label}`)), 0, 0));
			container.addChild(new Markdown(mdText, 1, 1, mdTheme));
			container.addChild(new Text(theme.fg("dim", "  Press q or Esc to close"), 0, 0));

			return {
				render: (width: number) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					if (matchesKey(data, "q") || matchesKey(data, "escape")) {
						done();
					}
				},
			};
		});
	}

	pi.registerCommand("diff", {
		description: "Browse git checkpoints and show diffs",
		handler: async (_args, ctx) => {
			if (!enabled) {
				ctx.ui.notify("Git checkpoints not active — use /checkpoint to enable", "warning");
				return;
			}

			// List persisted checkpoint refs
			const { stdout: refList } = await pi.exec("git", [
				"for-each-ref", "refs/pi-checkpoint/",
				"--sort=-refname",
				"--format=%(refname)\t%(creatordate:iso)"
			], { timeout: 5000 });

			const refs = refList.trim().split("\n").filter(Boolean).map(line => {
				const [refname, date] = line.split("\t");
				const ts = refname.split("/").pop() || "";
				return { refname, date: date || ts, ref: refname };
			});

			if (refs.length === 0) {
				ctx.ui.notify("No checkpoints stored yet", "info");
				return;
			}

			// Get diffstat for each ref to show as description
			const items: SelectItem[] = [];
			for (const r of refs) {
				const { stdout: stat } = await pi.exec("git", ["diff", "--stat", "--stat-width=60", r.ref, "--"], { timeout: 5000 });
				const statLine = stat.trim().split("\n").pop() || "no changes";
				items.push({
					value: r.ref,
					label: r.date,
					description: statLine,
				});
			}

			const selected = await ctx.ui.custom<string | null>((tui: any, theme: any, _kb: any, done: (v: string | null) => void) => {
				const container = new Container();
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
				container.addChild(new Text(theme.fg("accent", theme.bold(" Checkpoints")), 0, 0));

				const selectList = new SelectList(items, Math.min(items.length, tui.terminal.rows - 6), {
					selectedPrefix: (text: string) => theme.fg("accent", text),
					selectedText: (text: string) => theme.fg("accent", text),
					description: (text: string) => theme.fg("muted", text),
					scrollInfo: (text: string) => theme.fg("dim", text),
					noMatch: (text: string) => theme.fg("warning", text),
				});

				selectList.onSelect = (item: SelectItem) => done(item.value);
				selectList.onCancel = () => done(null);

				container.addChild(selectList);
				container.addChild(new Text(theme.fg("dim", " ↑↓ navigate • enter select • esc cancel"), 0, 0));
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

				return {
					render: (width: number) => container.render(width),
					invalidate: () => container.invalidate(),
					handleInput: (data: string) => {
						selectList.handleInput(data);
						tui.requestRender();
					},
				};
			});

			if (selected) {
				const item = items.find(i => i.value === selected);
				await showDiffViewer(selected, item?.label || "checkpoint", ctx);
			}
		},
	});
}
