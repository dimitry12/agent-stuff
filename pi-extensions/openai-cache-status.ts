import type { AssistantMessage } from "@mariozechner/pi-ai";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

function formatCount(value: number): string {
	if (!Number.isFinite(value)) return "0";
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
	return `${value}`;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.setStatus("openai-cache-status", ctx.ui.theme.fg("dim", "Awaiting assistant message"));
	});

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;

		const message = event.message as AssistantMessage;
		const usage = message.usage;
		if (!usage) return;

		const theme = ctx.ui.theme;
		const totalInput = usage.input + usage.cacheRead;
		const modelLabel = ctx.model?.id ? `${ctx.model.id} · ` : "";
		const inputLabel = `in ${formatCount(totalInput)}`;
		const outputLabel = `out ${formatCount(usage.output)}`;

		let cacheLabel = "";
		if (ctx.model?.provider === "openai" && totalInput > 0) {
			const pct = Math.round((usage.cacheRead / totalInput) * 100);
			cacheLabel = ` · cached ${formatCount(usage.cacheRead)}/${formatCount(totalInput)} (${pct}%)`;
		} else if (usage.cacheRead > 0) {
			cacheLabel = ` · cache read ${formatCount(usage.cacheRead)}`;
		}

		const status =
			theme.fg("accent", "◉ ") +
			theme.fg("dim", `${modelLabel}${inputLabel} · ${outputLabel}${cacheLabel}`);
		ctx.ui.setStatus("openai-cache-status", status);
	});
}
