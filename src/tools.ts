import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { MultiAgentHub } from "./hub.ts";
import { hasPendingWakeMailInBoundary, MAIL_CUSTOM_TYPE } from "./mail.ts";
import {
	type AgentId,
	type AgentSnapshot,
	BROADCAST_TARGET,
	type DeliveryMode,
	MAIN_AGENT_ID,
	type MailMessageDetails,
	type PresetConfig,
	type SendMailResult,
	type SpawnOptions,
	type WaitOptions,
	type WaitResult,
	type WorktreeCleanupResult,
} from "./types.ts";

export {
	buildMailDeliveryPayload,
	formatMailForPrompt,
	hasPendingWakeMailInBoundary,
	MAIL_CUSTOM_TYPE,
	type MailDeliveryContext,
	type MailDeliveryPayload,
	type MailSendOptions,
} from "./mail.ts";

export interface SpawnAgentResult {
	snapshot: AgentSnapshot;
	evictedId?: AgentId;
	searchEnabled: boolean;
	searchTools: string[];
	taskDispatched: boolean;
}

export interface StopAgentResult {
	snapshot: AgentSnapshot;
	worktreeResult?: WorktreeCleanupResult;
}

export interface CoordinatorAPI {
	readonly hub: MultiAgentHub;
	listPresets(): PresetConfig[];
	spawnAgent(options: SpawnOptions, hostCtx: ExtensionContext): Promise<SpawnAgentResult>;
	stopAgent(id: AgentId, options?: { forceCleanupWorktree?: boolean }): Promise<StopAgentResult>;
	sendMail(
		from: AgentId,
		to: AgentId | AgentId[],
		content: string,
		options?: { delivery?: DeliveryMode; replyTo?: string; fromHuman?: boolean },
	): Promise<SendMailResult>;
	waitFor(waiterId: AgentId, options: WaitOptions): Promise<WaitResult>;
	refreshWorktreeStatus(id: AgentId): Promise<void>;
}

export function formatSnapshotOneLine(snap: AgentSnapshot): string {
	const wtPart = snap.worktree
		? snap.worktree.removed
			? "[wt:removed]"
			: `[wt:${snap.worktree.branch}${snap.worktree.dirty ? "*" : ""}${snap.worktree.aheadCommits ? ` +${snap.worktree.aheadCommits}` : ""}]`
		: "[shared]";
	const activityPart = snap.currentActivity
		? ` | ${snap.currentActivity}`
		: snap.lastError
			? ` | error: ${snap.lastError.slice(0, 80)}`
			: "";
	const unreadPart = snap.unreadCount > 0 ? ` | unread:${snap.unreadCount}` : "";
	const costPart = snap.usage.cost > 0 ? ` | $${snap.usage.cost.toFixed(4)}` : "";
	const ctxPart = snap.usage.contextPercent !== undefined ? ` | ctx:${Math.round(snap.usage.contextPercent)}%` : "";
	return `- ${snap.id} (${snap.role}) [${snap.status}] ${wtPart}${activityPart}${unreadPart}${ctxPart}${costPart}`;
}

function truncateToolText(text: string): string {
	const res = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	if (!res.truncated) return res.content;
	return `${res.content}\n\n[Truncated: ${res.outputLines}/${res.totalLines} lines shown]`;
}

/**
 * Register the 3 peer mesh tools (`agent_send`, `agent_wait`, `agent_list`) on any agent session
 * (`main` or spawned subagent). All tools use `exposure: "model-only"` so they remain directly
 * callable under `codemode.mode = "only"` and never occupy QuickJS codemode worker slots.
 */
export interface MeshToolHooks {
	/** Called when entering/leaving the post-handler tail of `agent_before_settle`. */
	onBeforeSettleState?: (inBeforeSettle: boolean) => void;
}

export function registerMeshTools(
	pi: ExtensionAPI,
	selfId: AgentId,
	coordinator: CoordinatorAPI,
	hooks: MeshToolHooks = {},
): void {
	// Idle-wake mail arrives through message_start; mid-run buffered mail flushes via
	// _appendCustomMessage and activates its wake when it reaches the next model request's context.
	pi.on("message_start", ({ message }) => {
		if (message.role !== "custom" || message.customType !== MAIL_CUSTOM_TYPE) return;
		const details = message.details as MailMessageDetails | undefined;
		if (details?.envelopeId) coordinator.hub.startMail(selfId, details.envelopeId);
	});

	pi.on("agent_start", () => {
		hooks.onBeforeSettleState?.(false);
	});

	pi.on("turn_start", () => {
		hooks.onBeforeSettleState?.(false);
	});

	pi.on("agent_settled", () => {
		hooks.onBeforeSettleState?.(false);
	});

	// Mark mail read and activate buffered wakes only when the envelope actually reaches
	// a model request's context.
	pi.on("context", ({ messages }) => {
		const hasUnread = coordinator.hub.hasUnreadMail(selfId);
		const hasPendingWakes = coordinator.hub.hasPendingWakes(selfId);
		if (!hasUnread && !hasPendingWakes) return;

		const seenIds: string[] = [];
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== MAIL_CUSTOM_TYPE) continue;
			const details = message.details as MailMessageDetails | undefined;
			if (!details?.envelopeId) continue;
			seenIds.push(details.envelopeId);
			if (hasPendingWakes) coordinator.hub.startMail(selfId, details.envelopeId);
		}
		if (hasUnread && seenIds.length > 0) coordinator.hub.markMailRead(selfId, seenIds);
	});

	// If a turn is about to finish without tool calls while unread waking mail (followUp/steer)
	// arrived during the turn, request a single continuation turn so all arrived mail is handled
	// together instead of waiting for run-end one-at-a-time replay.
	pi.on("turn_end", (event) => {
		if (event.outcome !== "completed" || event.toolResults.length > 0) return undefined;
		if (hasPendingWakeMailInBoundary(event.context, (id) => coordinator.hub.isUnreadWakeMail(selfId, id))) {
			return { continue: true };
		}
		return undefined;
	});

	// Catch waking mail that slipped in between turn_end and settlement.
	pi.on("agent_before_settle", (event) => {
		if (event.outcome !== "completed") return undefined;
		if (hasPendingWakeMailInBoundary(event.context, (id) => coordinator.hub.isUnreadWakeMail(selfId, id))) {
			hooks.onBeforeSettleState?.(false);
			return { continue: true };
		}
		hooks.onBeforeSettleState?.(true);
		return undefined;
	});

	const sendParams = Type.Object({
		to: Type.Union(
			[
				Type.String({ description: 'Recipient agent id, "main", or "*" to broadcast to all active agents.' }),
				Type.Array(Type.String(), { description: "List of recipient agent ids." }),
			],
			{ description: 'Target agent id(s) or "*" for broadcast.' },
		),
		content: Type.String({ description: "Message body to deliver." }),
		delivery: Type.Optional(
			StringEnum(["followUp", "steer", "inbox"] as const, {
				description:
					'Delivery mode: "followUp" (default for P2P; wakes idle agent or delivers after current turn), "steer" (high-priority; wakes idle agent or delivers after current turn), "inbox" (default for broadcast "*"; silent, does not trigger a turn).',
			}),
		),
		replyTo: Type.Optional(
			Type.String({ description: "Envelope id of the message being answered. Preserves its wake chain across concurrent tasks." }),
		),
	});

	pi.registerTool({
		name: "agent_send",
		label: "Agent Send",
		description:
			'Send a message directly to another agent, "main", or broadcast "*". Use delivery="inbox" for non-urgent progress notes and delivery="followUp" when finished, blocked, or asking a direct question.',
		promptSnippet: 'Send a direct or broadcast message to other agents or "main"',
		promptGuidelines: [
			'Use agent_send with delivery="inbox" for non-urgent progress updates to "main" or broadcasts "*" so you do not interrupt active work.',
			'Use agent_send with delivery="followUp" (or "steer" if urgent) when reporting completed results, blockers, or questions that require a response.',
		],
		exposure: "model-only",
		parameters: sendParams,
		async execute(_toolCallId, params) {
			const res = await coordinator.sendMail(selfId, params.to, params.content, {
				delivery: params.delivery,
				replyTo: params.replyTo,
			});

			const targetDisplay = res.envelope.broadcast ? `*(${res.deliveredTo.join(", ")})` : res.deliveredTo.join(", ");
			let text = `Delivered message ${res.envelope.id} to ${targetDisplay} [${res.envelope.effectiveDelivery}]`;
			if (res.downgraded && res.note) {
				text += `\nNote: ${res.note}`;
			} else if (res.note) {
				text += `\n${res.note}`;
			}

			return {
				content: [{ type: "text", text }],
				details: {
					envelopeId: res.envelope.id,
					from: selfId,
					to: res.deliveredTo,
					broadcast: res.envelope.broadcast,
					effectiveDelivery: res.envelope.effectiveDelivery,
					downgraded: res.downgraded,
				},
			};
		},
		renderCall(args, theme) {
			const target = Array.isArray(args.to) ? args.to.join(",") : String(args.to ?? "");
			const mode = args.delivery ? ` [${args.delivery}]` : "";
			const preview = typeof args.content === "string" ? args.content.replace(/\s+/g, " ").slice(0, 60) : "";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("agent_send"))} ${theme.fg("accent", `→ ${target}`)}${theme.fg("muted", mode)} ${theme.fg("dim", preview)}`,
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const d = result.details as
				| { envelopeId?: string; to?: string[]; effectiveDelivery?: string; downgraded?: boolean }
				| undefined;
			const firstLine = result.content[0]?.type === "text" ? result.content[0].text.split("\n")[0] : "Sent";
			const color = d?.downgraded ? "warning" : "success";
			let text = theme.fg(color, `✓ ${firstLine}`);
			if (expanded && result.content[0]?.type === "text") {
				text = result.content[0].text;
			}
			return new Text(text, 0, 0);
		},
	});

	const waitParams = Type.Object({
		agentIds: Type.Optional(
			Type.Array(Type.String(), {
				description: "Agent IDs to wait on. Omit to wait on all currently active peer subagents.",
			}),
		),
		replyTo: Type.Optional(
			Type.String({ description: "Optional message ID to wait for a reply to (returns as soon as a matching reply arrives)." }),
		),
		timeoutMs: Type.Optional(
			Type.Number({
				minimum: 1000,
				maximum: 600_000,
				description: "Maximum wait time in milliseconds (default 120000).",
			}),
		),
	});

	pi.registerTool({
		name: "agent_wait",
		label: "Agent Wait",
		description:
			"Wait for specified agents to settle (idle/error/aborted/released) or for a reply to a specific message id. Automatically detects circular wait deadlocks.",
		promptSnippet: "Wait for agents to finish or reply without polling",
		promptGuidelines: [
			"Use agent_wait instead of bash sleep loops when you need to wait for spawned agents or peer replies.",
		],
		exposure: "model-only",
		parameters: waitParams,
		async execute(_toolCallId, params, signal, onUpdate) {
			const targets = params.agentIds ?? [];
			onUpdate?.({
				content: [{ type: "text", text: `Waiting for ${targets.length > 0 ? targets.join(", ") : "active agents"}...` }],
				details: { waiting: true, targets },
			});

			const result = await coordinator.waitFor(selfId, {
				agentIds: params.agentIds,
				replyTo: params.replyTo,
				timeoutMs: params.timeoutMs,
				signal,
			});

			const lines: string[] = [];
			lines.push(`Wait ${result.satisfied ? "satisfied" : "ended"} (${result.reason})${result.message ? `: ${result.message}` : ""}`);

			if (result.replies.length > 0) {
				lines.push("\nReplies:");
				for (const r of result.replies) {
					lines.push(`--- from ${r.from} (${r.id}) ---\n${r.content}`);
				}
			}

			if (result.snapshots.length > 0) {
				lines.push("\nAgent statuses:");
				for (const snap of result.snapshots) {
					lines.push(formatSnapshotOneLine(snap));
					if (snap.lastOutput) {
						lines.push(`  lastOutput: ${snap.lastOutput.slice(0, 1500)}`);
					} else if (snap.lastError) {
						lines.push(`  lastError: ${snap.lastError}`);
					}
				}
			}

			return {
				content: [{ type: "text", text: truncateToolText(lines.join("\n")) }],
				details: {
					satisfied: result.satisfied,
					reason: result.reason,
					agentCount: result.snapshots.length,
					replyCount: result.replies.length,
				},
				...(result.reason === "deadlock" ? { isError: true } : {}),
			};
		},
		renderCall(args, theme) {
			const targets = Array.isArray(args.agentIds) && args.agentIds.length > 0 ? args.agentIds.join(", ") : "all active";
			const reply = args.replyTo ? ` replyTo=${args.replyTo}` : "";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("agent_wait"))} ${theme.fg("accent", targets)}${theme.fg("dim", reply)}`,
				0,
				0,
			);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) {
				return new Text(theme.fg("warning", "⏳ Waiting on agents..."), 0, 0);
			}
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const firstLine = text.split("\n")[0] || "Wait finished";
			const d = result.details as { satisfied?: boolean; reason?: string } | undefined;
			const color = d?.reason === "deadlock" ? "error" : d?.satisfied ? "success" : "warning";
			if (expanded) return new Text(text, 0, 0);
			return new Text(theme.fg(color, firstLine), 0, 0);
		},
	});

	const listParams = Type.Object({
		id: Type.Optional(
			Type.String({
				description: "Optional specific agent id to inspect in detail (recent output, unread mail, activity, worktree diff stat).",
			}),
		),
		includeReleased: Type.Optional(
			Type.Boolean({ description: "Include already released agents (default false)." }),
		),
	});

	pi.registerTool({
		name: "agent_list",
		label: "Agent List",
		description:
			"List all agents and their live statuses, worktree branches, and usage; pass `id` to inspect one agent's recent output, activity log, mail, and worktree diff.",
		promptSnippet: "List team agents and inspect agent status, output, mail, or worktree diff",
		promptGuidelines: [
			"Use agent_list to check who is active, idle, busy, or on which worktree before sending messages or spawning duplicates.",
		],
		exposure: "model-only",
		parameters: listParams,
		async execute(_toolCallId, params) {
			if (params.id) {
				const targetId = params.id.trim();
				await coordinator.refreshWorktreeStatus(targetId);
				const snap = coordinator.hub.getSnapshot(targetId);
				if (!snap) {
					return {
						content: [{ type: "text", text: `Agent "${targetId}" not found.` }],
						details: { found: false },
						isError: true,
					};
				}

				const activity = coordinator.hub.getActivity(targetId, 15);
				const mail = coordinator.hub.getMailHistory(10, targetId);
				const lines: string[] = [
					`Agent: ${snap.id} (${snap.role})`,
					`Status: ${snap.status}${snap.currentActivity ? ` (${snap.currentActivity})` : ""}`,
					`CWD: ${snap.cwd}`,
				];
				if (snap.model) lines.push(`Model: ${snap.model}${snap.thinkingLevel ? ` (${snap.thinkingLevel})` : ""}`);
				if (snap.worktree) {
					lines.push(
						`Worktree: ${snap.worktree.branch} @ ${snap.worktree.path} (dirty=${Boolean(snap.worktree.dirty)}, ahead=${snap.worktree.aheadCommits ?? 0}, preserved=${Boolean(snap.worktree.preserved)}, removed=${Boolean(snap.worktree.removed)})`,
					);
					if (snap.worktree.diffStat) {
						lines.push(`Diff stat:\n${snap.worktree.diffStat}`);
					}
				}
				if (snap.sessionFile) lines.push(`Log: ${snap.sessionFile}`);
				lines.push(
					`Usage: turns=${snap.usage.turns} in=${snap.usage.input} out=${snap.usage.output} cost=$${snap.usage.cost.toFixed(4)}${snap.usage.contextPercent !== undefined ? ` ctx=${Math.round(snap.usage.contextPercent)}%` : ""}`,
				);
				if (snap.lastError) lines.push(`Last error: ${snap.lastError}`);
				if (snap.lastOutput) {
					lines.push(`\nLast assistant output:\n${snap.lastOutput.slice(0, 4000)}`);
				}
				if (activity.length > 0) {
					lines.push("\nRecent activity:");
					for (const item of activity) {
						lines.push(`  [${new Date(item.timestamp).toLocaleTimeString()}] (${item.kind}) ${item.summary}`);
					}
				}
				if (mail.length > 0) {
					lines.push("\nRecent mail:");
					for (const m of mail) {
						lines.push(
							`  [${m.id}] ${m.from} -> ${m.broadcast ? "*" : m.to.join(",")} (${m.effectiveDelivery}): ${m.content.replace(/\s+/g, " ").slice(0, 140)}`,
						);
					}
				}

				return {
					content: [{ type: "text", text: truncateToolText(lines.join("\n")) }],
					details: { found: true, id: snap.id, status: snap.status },
				};
			}

			const snapshots = coordinator.hub.listSnapshots({
				includeMain: true,
				includeReleased: params.includeReleased ?? false,
			});
			const unreadForSelf = coordinator.hub.getUnreadMail(selfId);

			const lines: string[] = [
				`Self: ${selfId}`,
				`Active subagents: ${coordinator.hub.getActiveSubagentIds().length}/${coordinator.hub.config.maxActiveAgents}`,
				"",
				"Agents:",
				...snapshots.map(formatSnapshotOneLine),
			];

			if (unreadForSelf.length > 0) {
				lines.push(`\nUnread mail for ${selfId} (${unreadForSelf.length}):`);
				for (const m of unreadForSelf) {
					lines.push(`- [${m.id}] from ${m.from}: ${m.content.replace(/\s+/g, " ").slice(0, 200)}`);
				}
			}

			if (selfId === MAIN_AGENT_ID) {
				const presets = coordinator.listPresets();
				lines.push(`\nAvailable roles/presets: ${presets.map((p) => `${p.name}(${p.source})`).join(", ")}`);
			}

			return {
				content: [{ type: "text", text: truncateToolText(lines.join("\n")) }],
				details: { count: snapshots.length, selfId },
			};
		},
		renderCall(args, theme) {
			const target = args.id ? ` ${theme.fg("accent", String(args.id))}` : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("agent_list"))}${target}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			if (expanded) return new Text(text, 0, 0);
			const lines = text.split("\n").slice(0, 6).join("\n");
			return new Text(theme.fg("muted", lines), 0, 0);
		},
	});
}

/**
 * Register orchestrator-only lifecycle tools (`agent_spawn` and `agent_stop`) exclusively on `main`.
 */
export function registerOrchestratorTools(pi: ExtensionAPI, coordinator: CoordinatorAPI): void {
	const spawnParams = Type.Object({
		id: Type.String({
			description: 'Short unique agent id (e.g. "auth", "ui", "scout-1"). Alphanumeric plus . _ -.',
		}),
		task: Type.Optional(
			Type.String({
				description: "Optional initial task prompt to start immediately in the background. Omit to spawn idle.",
			}),
		),
		role: Type.Optional(
			Type.String({
				description: 'Role or preset name. Built-ins: "worker" (default coding via codemode), "scout" (read-only + web search via codemode).',
			}),
		),
		worktree: Type.Optional(
			Type.Boolean({
				description:
					"Create an isolated git worktree strictly from HEAD under ~/.pi/agent/worktrees so parallel code edits do not conflict (default false).",
			}),
		),
		search: Type.Optional(
			Type.Boolean({
				description: "Attach the host's web search tool extension to this agent (default true for scout, false for worker).",
			}),
		),
		model: Type.Optional(
			Type.String({
				description: 'Optional model override ("provider/modelId" or "modelId"). Defaults to main session model.',
			}),
		),
		thinkingLevel: Type.Optional(
			StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
				description: "Optional thinking level override. Defaults to main session thinking level.",
			}),
		),
		tools: Type.Optional(
			Type.Array(Type.String(), {
				description: "Optional explicit tool allowlist (codemode and mesh tools are always included).",
			}),
		),
		systemPrompt: Type.Optional(
			Type.String({
				description: "Optional extra instructions appended to the agent's system prompt.",
			}),
		),
		ttlMinutes: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 240,
				description: "Idle auto-release TTL in minutes (default 15; 0 disables idle timeout until session shutdown).",
			}),
		),
	});

	pi.registerTool({
		name: "agent_spawn",
		label: "Agent Spawn",
		description:
			"Spawn a resident in-process subagent (codemode-only by default). Choose `worktree: true` for isolated parallel git editing, or `role: \"scout\"` for read-only codebase + web research. Returns immediately while the agent runs concurrently.",
		promptSnippet: "Spawn a concurrent resident subagent (optional git worktree or scout search role)",
		promptGuidelines: [
			"Use agent_spawn with worktree=true whenever spawning multiple agents that will edit files in parallel.",
			'Use agent_spawn with role="scout" for read-only codebase reconnaissance or web research.',
			"agent_spawn is non-blocking: spawn parallel agents first, then continue working or call agent_wait to collect results.",
		],
		exposure: "model-only",
		parameters: spawnParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const res = await coordinator.spawnAgent(
				{
					id: params.id,
					task: params.task,
					role: params.role,
					worktree: params.worktree,
					search: params.search,
					model: params.model,
					thinkingLevel: params.thinkingLevel,
					tools: params.tools,
					systemPrompt: params.systemPrompt,
					ttlMinutes: params.ttlMinutes,
				},
				ctx,
			);

			const lines = [
				`Spawned agent "${res.snapshot.id}" (role: ${res.snapshot.role}, status: ${res.snapshot.status})`,
				`CWD: ${res.snapshot.cwd}`,
			];
			if (res.snapshot.worktree) {
				lines.push(`Worktree branch: ${res.snapshot.worktree.branch} (base HEAD ${res.snapshot.worktree.baseCommit.slice(0, 8)})`);
			}
			if (res.snapshot.model) {
				lines.push(`Model: ${res.snapshot.model}${res.snapshot.thinkingLevel ? ` (${res.snapshot.thinkingLevel})` : ""}`);
			}
			if (res.searchEnabled) {
				lines.push(`Search tools: ${res.searchTools.length > 0 ? res.searchTools.join(", ") : "requested (none installed on host)"}`);
			}
			if (res.snapshot.sessionFile) {
				lines.push(`Session log: ${res.snapshot.sessionFile}`);
			}
			if (res.evictedId) {
				lines.push(`Note: LRU-evicted idle agent "${res.evictedId}" to free a slot.`);
			}
			lines.push(res.taskDispatched ? "Initial task started in background." : "Agent is idle and ready for messages.");

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					id: res.snapshot.id,
					role: res.snapshot.role,
					worktreeBranch: res.snapshot.worktree?.branch,
					evictedId: res.evictedId,
				},
			};
		},
		renderCall(args, theme) {
			const id = String(args.id ?? "?");
			const role = String(args.role ?? "worker");
			const wt = args.worktree ? theme.fg("accent", " +worktree") : "";
			const search = args.search || role === "scout" ? theme.fg("warning", " +search") : "";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("agent_spawn"))} ${theme.fg("accent", id)} ${theme.fg("muted", `(${role})`)}${wt}${search}`,
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			if (expanded) return new Text(text, 0, 0);
			const firstLine = text.split("\n")[0] || "Spawned";
			return new Text(theme.fg("success", `✓ ${firstLine}`), 0, 0);
		},
	});

	const stopParams = Type.Object({
		id: Type.String({ description: "Agent id to stop and release." }),
		forceCleanupWorktree: Type.Optional(
			Type.Boolean({
				description:
					"Force remove worktree and branch even if dirty or unmerged (default false: clean auto-removed, dirty/committed preserved).",
			}),
		),
	});

	pi.registerTool({
		name: "agent_stop",
		label: "Agent Stop",
		description:
			"Stop and release a subagent's in-memory session. Clean worktrees with no commits are removed automatically; dirty or committed worktrees are preserved unless forceCleanupWorktree=true.",
		promptSnippet: "Stop and release a subagent (preserving dirty/committed worktrees by default)",
		promptGuidelines: [
			"Use agent_stop to release subagents once their work is done and merged or no longer needed.",
		],
		exposure: "model-only",
		parameters: stopParams,
		async execute(_toolCallId, params) {
			const res = await coordinator.stopAgent(params.id.trim(), {
				forceCleanupWorktree: params.forceCleanupWorktree,
			});

			const lines = [`Released agent "${res.snapshot.id}" (${res.snapshot.releaseReason ?? "stopped"}).`];
			if (res.snapshot.sessionFile) {
				lines.push(`Log preserved at: ${res.snapshot.sessionFile}`);
			}
			if (res.worktreeResult) {
				lines.push(`Worktree: ${res.worktreeResult.reason}`);
				if (res.worktreeResult.preserved && res.snapshot.worktree) {
					lines.push(`Preserved branch: ${res.snapshot.worktree.branch} @ ${res.snapshot.worktree.path}`);
				}
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					id: res.snapshot.id,
					worktreeRemoved: res.worktreeResult?.removed,
					worktreePreserved: res.worktreeResult?.preserved,
				},
			};
		},
		renderCall(args, theme) {
			const force = args.forceCleanupWorktree ? theme.fg("error", " --force-wt") : "";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("agent_stop"))} ${theme.fg("accent", String(args.id ?? ""))}${force}`,
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			if (expanded) return new Text(text, 0, 0);
			const firstLine = text.split("\n")[0] || "Stopped";
			return new Text(theme.fg("muted", `■ ${firstLine}`), 0, 0);
		},
	});
}

/**
 * Build a concise, cache-friendly team roster string for `before_agent_start` custom messages
 * (only attached when active topology changed, never mutating the leading system prompt).
 */
export function buildTopologySignature(selfId: AgentId, hub: MultiAgentHub): string {
	return hub
		.listSnapshots({ includeMain: true, includeReleased: false })
		.map((s) => `${s.id}:${s.role}:${s.worktree?.branch ?? "shared"}`)
		.sort()
		.join("|")
		.concat(`::self=${selfId}`);
}

export function buildRosterNotice(selfId: AgentId, hub: MultiAgentHub): string {
	const active = hub.listSnapshots({ includeMain: true, includeReleased: false });
	const lines = [
		`[Multi-Agent Roster Update — you are "${selfId}"]`,
		...active.map((s) => {
			const tag = s.id === selfId ? " (you)" : "";
			const loc = s.worktree ? `worktree:${s.worktree.branch}` : "shared-cwd";
			return `- ${s.id}${tag}: role=${s.role}, ${loc}`;
		}),
		`You can message any listed agent directly via agent_send(to, content) or broadcast with to="${BROADCAST_TARGET}".`,
	];
	return lines.join("\n");
}
