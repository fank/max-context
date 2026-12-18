import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";

const STATUS_ID = "max-context";
const STATE_ENTRY_TYPE = "max-context";
const MIN_BUFFER_TOKENS = 512;
const MAX_BUFFER_TOKENS = 16_384;

type PendingUserInput = {
	text: string;
	images?: ImageContent[];
	expandPromptTemplates: boolean;
};

export default function (pi: ExtensionAPI) {
	let maxContextTokens: number | null = null;
	let showStatus = true;
	let compactionInFlight = false;
	let lastCompactionStartedAtTokens: number | null = null;
	let pendingUserInputs: PendingUserInput[] = [];
	let sessionGeneration = 0;
	let idleCompactionTimer: ReturnType<typeof setTimeout> | undefined;

	// Parse token values like "256k", "128000", "1.5m".
	function parseTokenValue(input: string): number | undefined {
		const trimmed = input.trim().toLowerCase();

		const suffixMatch = trimmed.match(/^(\d+(?:\.\d+)?)([km])$/);
		if (suffixMatch) {
			const value = Number(suffixMatch[1]);
			if (!Number.isFinite(value) || value <= 0) return undefined;

			const multiplier = suffixMatch[2] === "k" ? 1000 : 1_000_000;
			const tokens = Math.round(value * multiplier);
			return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
		}

		if (!/^\d+$/.test(trimmed)) return undefined;
		const tokens = Number(trimmed);
		return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
	}

	function fmt(n: number): string {
		if (n >= 1_000_000) {
			const value = n / 1_000_000;
			return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}M`;
		}
		if (n >= 1000) {
			const value = n / 1000;
			return `${n >= 10_000 || Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}k`;
		}
		return String(n);
	}

	function isDisableValue(input: string): boolean {
		const trimmed = input.trim().toLowerCase();
		return trimmed === "off" || trimmed === "none" || trimmed === "0";
	}

	function isValidLimit(value: unknown): value is number {
		return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
	}

	// Record the limit in the session so it survives restarts, resumes, and forks.
	function persistLimit() {
		pi.appendEntry(STATE_ENTRY_TYPE, { limit: maxContextTokens });
	}

	// Restore the latest limit recorded on the active branch; none means disabled.
	function restoreLimit(ctx: ExtensionContext) {
		let restored: number | null = null;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) continue;
			const limit = (entry.data as { limit?: unknown } | undefined)?.limit;
			restored = isValidLimit(limit) ? limit : null;
		}
		maxContextTokens = restored;
	}

	function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info") {
		if (ctx.hasUI) ctx.ui.notify(message, type);
	}

	function getUsageTokens(ctx: ExtensionContext): number | null {
		const usage = ctx.getContextUsage();
		return usage && typeof usage.tokens === "number" ? usage.tokens : null;
	}

	function getBuffer(limit: number): number {
		const tenPercent = Math.floor(limit * 0.1);
		const desired = Math.max(MIN_BUFFER_TOKENS, Math.min(MAX_BUFFER_TOKENS, tenPercent));
		return Math.max(1, Math.min(desired, Math.floor(limit / 2)));
	}

	function getThreshold(limit: number): number {
		return Math.max(0, limit - getBuffer(limit));
	}

	function getCompactionDecision(ctx: ExtensionContext):
		| { shouldCompact: false }
		| { shouldCompact: true; tokens: number; threshold: number; buffer: number } {
		if (maxContextTokens === null) return { shouldCompact: false };

		const tokens = getUsageTokens(ctx);
		if (tokens === null) return { shouldCompact: false };

		const buffer = getBuffer(maxContextTokens);
		const threshold = getThreshold(maxContextTokens);
		if (tokens <= threshold) {
			lastCompactionStartedAtTokens = null;
			return { shouldCompact: false };
		}

		// If the last compaction did not reduce usage enough, avoid tight retry loops.
		const retryDelta = Math.max(buffer, Math.floor(maxContextTokens * 0.05));
		if (lastCompactionStartedAtTokens !== null && tokens <= lastCompactionStartedAtTokens + retryDelta) {
			return { shouldCompact: false };
		}

		return { shouldCompact: true, tokens, threshold, buffer };
	}

	function getStatusText(ctx: ExtensionContext): string | undefined {
		if (!showStatus || maxContextTokens === null) return undefined;

		const usage = ctx.getContextUsage();
		const tokens = usage && typeof usage.tokens === "number" ? usage.tokens : null;
		const contextWindow = usage?.contextWindow || ctx.model?.contextWindow;
		const state = compactionInFlight ? "compacting…" : "auto";
		const usageText =
			tokens === null
				? `ctx ?/${fmt(maxContextTokens)}`
				: `ctx ${((tokens / maxContextTokens) * 100).toFixed(1)}%/${fmt(maxContextTokens)}`;
		const windowText = contextWindow ? ` (${fmt(contextWindow)} window)` : "";
		return `${usageText}${windowText} ${state}`;
	}

	function updateStatus(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_ID, getStatusText(ctx));
	}

	function contentForPendingInput(input: PendingUserInput): string | (TextContent | ImageContent)[] {
		if (!input.images?.length) return input.text;

		const content: (TextContent | ImageContent)[] = [];
		if (input.text.trim().length > 0) content.push({ type: "text", text: input.text });
		content.push(...input.images);
		return content;
	}

	function enqueueUserInput(event: InputEvent) {
		pendingUserInputs.push({
			text: event.text,
			images: event.images ? [...event.images] : undefined,
			// Interactive input is expanded after input handlers; extension messages default to raw text.
			expandPromptTemplates: event.source !== "extension",
		});
	}

	function flushPendingUserInputs(ctx: ExtensionContext) {
		if (pendingUserInputs.length === 0) return;

		const queued = pendingUserInputs;
		pendingUserInputs = [];

		for (let i = 0; i < queued.length; i++) {
			try {
				pi.sendUserMessage(contentForPendingInput(queued[i]), {
					expandPromptTemplates: queued[i].expandPromptTemplates,
					deliverAs: i === 0 ? undefined : "followUp",
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notify(ctx, `Failed to resume queued message after compaction: ${message}`, "error");
			}
		}
	}

	function startCompaction(ctx: ExtensionContext, reason: string): boolean {
		if (maxContextTokens === null || compactionInFlight) return false;

		const decision = getCompactionDecision(ctx);
		if (!decision.shouldCompact) {
			updateStatus(ctx);
			return false;
		}

		compactionInFlight = true;
		const generation = sessionGeneration;
		lastCompactionStartedAtTokens = decision.tokens;
		updateStatus(ctx);

		notify(
			ctx,
			`Context at ${fmt(decision.tokens)} / ${fmt(maxContextTokens)}; ${reason}`,
			"info",
		);

		try {
			ctx.compact({
				customInstructions: `Compact the conversation to keep total context near the configured soft limit of ${maxContextTokens} tokens. Preserve all important decisions, code changes, and next steps.`,
				onComplete: (result) => {
					if (generation !== sessionGeneration) return;
					const tokensAfter = result.estimatedTokensAfter ?? getUsageTokens(ctx);
					lastCompactionStartedAtTokens =
						maxContextTokens === null || tokensAfter === null || tokensAfter <= getThreshold(maxContextTokens)
							? null
							: tokensAfter;
					compactionInFlight = false;
					updateStatus(ctx);
					notify(ctx, "Context compaction completed.", "info");
					flushPendingUserInputs(ctx);
				},
				onError: (error) => {
					if (generation !== sessionGeneration) return;
					compactionInFlight = false;
					updateStatus(ctx);
					notify(ctx, `Context compaction failed: ${error.message}`, "error");
					flushPendingUserInputs(ctx);
				},
			});
			return true;
		} catch (error) {
			compactionInFlight = false;
			updateStatus(ctx);
			const message = error instanceof Error ? error.message : String(error);
			notify(ctx, `Context compaction failed: ${message}`, "error");
			return false;
		}
	}

	pi.registerCommand("max-context", {
		description:
			"Set a soft context limit. Auto-compacts near the limit. Usage: /max-context 256k, /max-context off, /max-context status on|off",
		handler: async (args, ctx) => {
			if (!args || args.trim() === "") {
				if (maxContextTokens !== null) {
					const tokens = getUsageTokens(ctx);
					const current = tokens === null ? "current usage unknown" : `currently ${fmt(tokens)}`;
					notify(
						ctx,
						`Max context soft limit: ${fmt(maxContextTokens)} (${maxContextTokens.toLocaleString()} tokens), ${current}. Use /max-context off to clear.`,
						"info",
					);
				} else {
					notify(ctx, "No max context soft limit set. Usage: /max-context 256k", "info");
				}
				updateStatus(ctx);
				return;
			}

			const [option, value, ...extra] = args.trim().toLowerCase().split(/\s+/);
			if (option === "status") {
				if ((value !== "on" && value !== "off") || extra.length > 0) {
					notify(ctx, "Usage: /max-context status on|off", "error");
					return;
				}
				showStatus = value === "on";
				updateStatus(ctx);
				notify(ctx, `Max context status bar display ${showStatus ? "enabled" : "disabled"}.`, "info");
				return;
			}

			if (isDisableValue(args)) {
				maxContextTokens = null;
				lastCompactionStartedAtTokens = null;
				persistLimit();
				updateStatus(ctx);
				notify(ctx, "Max context auto-compaction disabled.", "info");
				return;
			}

			const parsed = parseTokenValue(args);
			if (parsed === undefined) {
				notify(
					ctx,
					"Invalid format. Use e.g. /max-context 256k, /max-context off, or /max-context status on|off",
					"error",
				);
				return;
			}

			maxContextTokens = parsed;
			lastCompactionStartedAtTokens = null;
			persistLimit();
			updateStatus(ctx);

			notify(
				ctx,
				`Max context soft limit set to ${fmt(parsed)} (${parsed.toLocaleString()} tokens). Will auto-compact near this limit.`,
				"info",
			);

			// ctx.compact() aborts whatever Pi is doing, including a running compaction.
			// While busy, leave it to the agent_settled and input handlers.
			if (ctx.isIdle()) {
				startCompaction(ctx, "compacting after setting a lower limit...");
			} else if (getCompactionDecision(ctx).shouldCompact) {
				notify(ctx, "Context is above the new limit; will compact once Pi is idle.", "info");
			}
		},
	});

	// If a prompt arrives while compaction is needed or in progress, hold it and replay it after compaction.
	// Extension messages are held too: Pi rejects prompts while compacting, and extensions such as
	// goal runners send their next prompt right after a run settles.
	pi.on("input", (event, ctx) => {
		const fromUser = event.source !== "extension";
		updateStatus(ctx);

		if (compactionInFlight) {
			enqueueUserInput(event);
			if (fromUser) notify(ctx, "Context compaction is still running; queued your message.", "info");
			return { action: "handled" };
		}

		if (maxContextTokens === null || !ctx.isIdle()) return { action: "continue" };

		if (!getCompactionDecision(ctx).shouldCompact) return { action: "continue" };

		const pendingStart = pendingUserInputs.length;
		enqueueUserInput(event);
		if (startCompaction(ctx, "compacting before processing your message...")) {
			if (fromUser) notify(ctx, "Queued your message until compaction finishes.", "info");
			return { action: "handled" };
		}

		pendingUserInputs.splice(pendingStart);
		return { action: "continue" };
	});

	function clearIdleCompactionTimer() {
		if (idleCompactionTimer === undefined) return;
		clearTimeout(idleCompactionTimer);
		idleCompactionTimer = undefined;
	}

	pi.on("agent_end", async (_event, ctx) => {
		updateStatus(ctx);
	});

	// Compact while idle once a run has fully settled. At agent_end the run is still active, and
	// ctx.compact() aborts it, so other extensions see the run as interrupted. Waiting one more task
	// lets prompts that extensions send from agent_settled reach the input handler first.
	pi.on("agent_settled", (_event, ctx) => {
		updateStatus(ctx);
		clearIdleCompactionTimer();
		const generation = sessionGeneration;
		idleCompactionTimer = setTimeout(() => {
			idleCompactionTimer = undefined;
			if (generation !== sessionGeneration || !ctx.isIdle()) return;
			startCompaction(ctx, "compacting while idle before the next prompt...");
		}, 0);
	});

	pi.on("session_shutdown", async () => {
		clearIdleCompactionTimer();
	});

	// A run can last many turns without any other event, so refresh the status after each turn.
	// Pi has saved the turn's messages by now, so usage includes them.
	pi.on("turn_end", (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionGeneration++;
		clearIdleCompactionTimer();
		compactionInFlight = false;
		lastCompactionStartedAtTokens = null;
		pendingUserInputs = [];
		restoreLimit(ctx);
		updateStatus(ctx);
	});

	// /tree navigation can move to a branch with a different recorded limit.
	pi.on("session_tree", async (_event, ctx) => {
		restoreLimit(ctx);
		lastCompactionStartedAtTokens = null;
		updateStatus(ctx);
	});
}
