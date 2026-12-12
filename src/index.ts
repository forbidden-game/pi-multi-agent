import * as path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import { MultiAgentHub } from "./hub.ts";
import { MultiAgentCoordinator } from "./runner.ts";
import {
	buildMailDeliveryPayload,
	buildRosterNotice,
	buildTopologySignature,
	registerMeshTools,
	registerOrchestratorTools,
} from "./tools.ts";
import {
	BROADCAST_TARGET,
	type AgentHandle,
	type DeliveryMode,
	type DirectReplyEntryData,
	MAIN_AGENT_ID,
	type MailEnvelope,
} from "./types.ts";
import {
	AgentUiController,
	DIRECT_REPLY_ENTRY_TYPE,
	openAgentsDashboard,
	registerDirectReplyRenderer,
	registerMailRenderer,
} from "./ui.ts";
import { WorktreeManager } from "./worktree.ts";

const DIRECT_MENTION_RE = /^(!?)@([a-zA-Z0-9][a-zA-Z0-9._-]{0,47}|\*)\s+([\s\S]+)$/;
const DEFAULT_DASHBOARD_SHORTCUT = "alt+a";

function createAgentAutocompleteProvider(
	current: AutocompleteProvider,
	hub: MultiAgentHub,
): AutocompleteProvider {
	return {
		triggerCharacters: ["@"],
		async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
			if (cursorLine === 0) {
				const beforeCursor = (lines[0] ?? "").slice(0, cursorCol);
				const match = beforeCursor.match(/^(!?)@([^\s]*)$/);
				if (match) {
					const bang = match[1] ?? "";
					const query = (match[2] ?? "").toLowerCase();
					const active = hub.listSnapshots({ includeMain: false, includeReleased: false });
					if (active.length > 0) {
						const items: AutocompleteItem[] = active
							.filter((a) => a.id.toLowerCase().startsWith(query))
							.map((a) => ({
								value: `${bang}@${a.id} `,
								label: `${bang}@${a.id}`,
								description: `${a.role} [${a.status}]${a.worktree ? ` wt:${a.worktree.branch.replace(/^pi-agent\/[^/]+\//, "")}` : ""}`,
							}));

						if ("*".startsWith(query) || query === "") {
							items.push({
								value: `${bang}@* `,
								label: `${bang}@*`,
								description: `broadcast to all ${active.length} active agent(s)`,
							});
						}

						if (items.length > 0) {
							return {
								prefix: `${bang}@${match[2] ?? ""}`,
								items,
							};
						}
					}
				}
			}

			return current.getSuggestions(lines, cursorLine, cursorCol, options);
		},

		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},

		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
		},
	};
}

export default function multiAgentExtension(pi: ExtensionAPI): void {
	let currentCtx: ExtensionContext | undefined;
	let lastMainTopologySig = "";
	let mainInActiveRun = false;
	let mainInBeforeSettle = false;

	const worktreeManager = new WorktreeManager({
		baseDir: path.join(getAgentDir(), "worktrees"),
	});

	const dashboardShortcut = process.env.PI_MULTIAGENT_SHORTCUT?.trim() || DEFAULT_DASHBOARD_SHORTCUT;

	const appendDirectReplyCard = (data: DirectReplyEntryData): void => {
		try {
			pi.appendEntry(DIRECT_REPLY_ENTRY_TYPE, data);
		} catch {
			// session may be unavailable
		}
	};

	const hub = new MultiAgentHub(
		{},
		{
			onReleaseWorktree: async (_agentId, worktree, options) => {
				return worktreeManager.cleanupWorktree(worktree, options);
			},
			onAutoWakePaused: (envelope) => {
				currentCtx?.ui.notify(
					`Auto-wake limit (${hub.config.maxAutoHops} hops): ${envelope.from} → ${envelope.to.join(",")} routed to inbox. Check /agents.`,
					"warning",
				);
			},
			onAgentReleased: (snapshot, wtResult) => {
				if (snapshot.releaseReason === "idle-timeout" || snapshot.releaseReason === "error-timeout") {
					const wtNote = wtResult?.preserved ? ` (worktree preserved: ${snapshot.worktree?.branch})` : "";
					currentCtx?.ui.notify(`Auto-released @${snapshot.id} (${snapshot.releaseReason})${wtNote}`, "info");
				}
			},
			onDirectHumanFallbackReply: (agentId, content) => {
				appendDirectReplyCard({
					direction: "in",
					from: agentId,
					to: "you",
					delivery: "inbox",
					content,
					timestamp: Date.now(),
				});
			},
		},
	);

	const coordinator = new MultiAgentCoordinator(pi, hub, worktreeManager);
	const ui = new AgentUiController(coordinator, dashboardShortcut);

	const mainHandle: AgentHandle = {
		deliverMail: async (envelope: MailEnvelope, effectiveDelivery: DeliveryMode, triggerTurn: boolean) => {
			// Replies to direct human `@agent-id` messages render immediately as a TUI card
			// without waking `main` or adding side-chat to `main`'s LLM context.
			if (envelope.directHumanReply) {
				appendDirectReplyCard({
					direction: "in",
					from: envelope.from,
					to: "you",
					delivery: envelope.delivery,
					content: envelope.content,
					replyTo: envelope.replyTo,
					timestamp: envelope.timestamp,
				});
				return;
			}

			const isRecipientStreaming = mainInActiveRun && !(currentCtx?.isIdle() ?? true);
			const { message, options } = buildMailDeliveryPayload(envelope, effectiveDelivery, triggerTurn, {
				isRecipientStreaming,
				isRecipientBeforeSettle: mainInBeforeSettle,
			});

			// Delivery rule for main:
			// - idle + followUp/steer => starts a run immediately
			// - streaming + followUp/steer => buffered and flushed together at turn_end (with
			//   boundary continuation if the turn was ending), avoiding run-end replay storms
			// - inbox => appends card + unread badge without starting or extending a run
			if (!isRecipientStreaming && options.triggerTurn) {
				mainInActiveRun = true;
			}
			pi.sendMessage(message, options);
			return "queued";
		},
		abort: async () => {
			currentCtx?.abort();
		},
		dispose: async () => {},
	};

	registerMailRenderer(pi);
	registerDirectReplyRenderer(pi);
	registerMeshTools(pi, MAIN_AGENT_ID, coordinator, {
		onBeforeSettleState: (inBeforeSettle) => {
			mainInBeforeSettle = inBeforeSettle;
		},
	});
	registerOrchestratorTools(pi, coordinator);

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		lastMainTopologySig = "";
		mainInActiveRun = false;
		mainInBeforeSettle = false;
		coordinator.bindHostSession(ctx);

		hub.registerMain(
			{
				cwd: ctx.cwd,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
				sessionFile: ctx.sessionManager.getSessionFile(),
			},
			mainHandle,
		);

		hub.startReaper();
		ui.attach(ctx);

		if (ctx.mode === "tui") {
			ctx.ui.addAutocompleteProvider((current) => createAgentAutocompleteProvider(current, hub));
		}

		// Background check for stale worktrees from previous sessions:
		// silently prunes clean/merged ones and notifies once if any dirty ones remain.
		const sessionShort = (ctx.sessionManager.getSessionId() || "session").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase() || "session";
		void worktreeManager
			.scanAndPruneStaleWorktrees(ctx.cwd, sessionShort)
			.then((scan) => {
				if (scan.preserved.length > 0 && currentCtx?.hasUI) {
					const names = scan.preserved.map((e) => e.branch ?? path.basename(e.path)).slice(0, 3).join(", ");
					const extra = scan.preserved.length > 3 ? ` +${scan.preserved.length - 3}` : "";
					currentCtx.ui.notify(
						`Found ${scan.preserved.length} preserved worktree(s) from prior sessions: ${names}${extra}`,
						"info",
					);
				}
			})
			.catch(() => {});
	});

	pi.on("agent_start", () => {
		mainInActiveRun = true;
		mainInBeforeSettle = false;
		hub.updateStatus(MAIN_AGENT_ID, "running");
	});

	pi.on("agent_settled", () => {
		mainInActiveRun = false;
		mainInBeforeSettle = false;
		hub.updateStatus(MAIN_AGENT_ID, "idle");
	});

	pi.on("model_select", (event) => {
		if (!currentCtx) return;
		hub.registerMain(
			{
				cwd: currentCtx.cwd,
				model: `${event.model.provider}/${event.model.id}`,
				thinkingLevel: currentCtx.thinkingLevel,
				sessionFile: currentCtx.sessionManager.getSessionFile(),
			},
			mainHandle,
		);
	});

	pi.on("before_agent_start", () => {
		mainInActiveRun = true;
		mainInBeforeSettle = false;
		const activeSubs = hub.getActiveSubagentIds();
		if (activeSubs.length === 0) return undefined;
		const sig = buildTopologySignature(MAIN_AGENT_ID, hub);
		if (sig === lastMainTopologySig) return undefined;
		lastMainTopologySig = sig;
		return {
			message: {
				customType: "multiagent:roster",
				content: buildRosterNotice(MAIN_AGENT_ID, hub),
				display: false,
			},
		};
	});

	// Direct human routing: `@agent-id <message>` (followUp) or `!@agent-id <message>` (steer).
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") {
			return { action: "continue" };
		}

		hub.resetAutoHops();

		const match = event.text.trim().match(DIRECT_MENTION_RE);
		if (!match) {
			return { action: "continue" };
		}

		const isSteer = match[1] === "!";
		const target = match[2]!;
		const body = match[3]!.trim();
		if (!body) {
			return { action: "continue" };
		}

		const activeIds = hub.getActiveSubagentIds();
		const isValidTarget =
			(target === BROADCAST_TARGET && activeIds.length > 0) || activeIds.includes(target);

		// If @token does not match an active agent id (e.g. `@src/file.ts`), let pi handle it normally.
		if (!isValidTarget) {
			return { action: "continue" };
		}

		const delivery: DeliveryMode = isSteer ? "steer" : "followUp";
		try {
			const res = await coordinator.sendMail(MAIN_AGENT_ID, target, body, {
				delivery,
				fromHuman: true,
			});
			const targetDisplay = target === BROADCAST_TARGET ? `*(${res.deliveredTo.join(",")})` : target;
			appendDirectReplyCard({
				direction: "out",
				from: "you",
				to: targetDisplay,
				delivery,
				content: body,
				timestamp: res.envelope.timestamp,
			});
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
		return { action: "handled" };
	});

	pi.on("session_shutdown", async () => {
		ui.detach();
		await hub.shutdownAll();
		mainInActiveRun = false;
		mainInBeforeSettle = false;
		currentCtx = undefined;
	});

	pi.registerShortcut(dashboardShortcut, {
		description: "Open Multi-Agent Dashboard",
		handler: async (ctx) => {
			await openAgentsDashboard(ctx, coordinator);
		},
	});

	pi.registerCommand("agents", {
		description: "Open Multi-Agent Dashboard or manage agents (toggle | stop <id> | stop-all | send <id> <msg> | wt merge|clean <id>)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const subcommands = [
				{ value: "toggle", label: "toggle", description: "Collapse/expand live agent widget" },
				{ value: "stop ", label: "stop <id>", description: "Stop and release an agent" },
				{ value: "stop-all", label: "stop-all", description: "Stop all active subagents" },
				{ value: "send ", label: "send <id> <msg>", description: "Send a message directly to an agent" },
				{ value: "wt merge ", label: "wt merge <id>", description: "Merge an agent's worktree branch into cwd" },
				{ value: "wt clean ", label: "wt clean <id>", description: "Force remove an agent's worktree & branch" },
			];
			const matches = subcommands.filter((item) => item.value.startsWith(prefix));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				await openAgentsDashboard(ctx, coordinator);
				return;
			}

			const parts = trimmed.split(/\s+/);
			const cmd = parts[0]!.toLowerCase();

			if (cmd === "toggle") {
				const collapsed = ui.toggleCollapsed();
				ctx.ui.notify(`Agent widget ${collapsed ? "collapsed" : "expanded"}`, "info");
				return;
			}

			if (cmd === "stop-all") {
				const ids = hub.getActiveSubagentIds();
				if (ids.length === 0) {
					ctx.ui.notify("No active subagents.", "info");
					return;
				}
				await Promise.allSettled(ids.map((id) => coordinator.stopAgent(id)));
				ctx.ui.notify(`Stopped ${ids.length} agent(s).`, "info");
				return;
			}

			if (cmd === "stop") {
				const id = parts[1];
				if (!id) {
					ctx.ui.notify("Usage: /agents stop <id> [--force]", "warning");
					return;
				}
				const force = parts.includes("--force");
				try {
					const res = await coordinator.stopAgent(id, { forceCleanupWorktree: force });
					const wtNote = res.worktreeResult ? ` (${res.worktreeResult.reason})` : "";
					ctx.ui.notify(`Released @${id}${wtNote}`, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			if (cmd === "send") {
				const id = parts[1];
				const message = parts.slice(2).join(" ").trim();
				if (!id || !message) {
					ctx.ui.notify("Usage: /agents send <id|*> <message>", "warning");
					return;
				}
				try {
					await coordinator.sendMail(MAIN_AGENT_ID, id, message, {
						delivery: "followUp",
						fromHuman: true,
					});
					ctx.ui.notify(`Sent to ${id}`, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			if (cmd === "wt") {
				const sub = parts[1]?.toLowerCase();
				const id = parts[2];
				if (!sub || !id || (sub !== "merge" && sub !== "squash" && sub !== "clean")) {
					ctx.ui.notify("Usage: /agents wt <merge|squash|clean> <id>", "warning");
					return;
				}
				const snap = hub.getSnapshot(id);
				if (!snap?.worktree) {
					ctx.ui.notify(`No worktree found for "${id}".`, "warning");
					return;
				}
				if (sub === "merge" || sub === "squash") {
					const res = await worktreeManager.mergeWorktree(snap.worktree, ctx.cwd, sub);
					ctx.ui.notify(res.message, res.ok ? "info" : "error");
					await coordinator.refreshWorktreeStatus(id);
					return;
				}
				if (sub === "clean") {
					const ok = await ctx.ui.confirm(
						`Force remove worktree ${snap.worktree.branch}?`,
						`Deletes ${snap.worktree.path} and branch ${snap.worktree.branch}.`,
					);
					if (ok) {
						const res = await worktreeManager.cleanupWorktree(snap.worktree, { force: true });
						hub.updateWorktree(id, { removed: res.removed, preserved: res.preserved });
						ctx.ui.notify(`Worktree ${snap.worktree.branch}: ${res.reason}`, "info");
					}
					return;
				}
			}

			ctx.ui.notify(`Unknown /agents subcommand "${cmd}". Run /agents for dashboard.`, "warning");
		},
	});
}
