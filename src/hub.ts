import * as crypto from "node:crypto";
import {
	type ActivityItem,
	type ActivityKind,
	type AgentHandle,
	type AgentId,
	type AgentSnapshot,
	type AgentStatus,
	type AgentUsage,
	BROADCAST_TARGET,
	createEmptyUsage,
	DEFAULT_CONFIG,
	type DeliveryMode,
	isActiveStatus,
	isSettledStatus,
	MAIN_AGENT_ID,
	type MailEnvelope,
	type MultiAgentConfig,
	type SendMailInput,
	type SendMailResult,
	type WaitOptions,
	type WaitResult,
	type WorktreeCleanupResult,
	type WorktreeInfo,
} from "./types.ts";
import { WakeTracker } from "./wake.ts";

export interface RegisterAgentInput {
	id: AgentId;
	role: string;
	description?: string;
	cwd: string;
	worktree?: WorktreeInfo;
	model?: string;
	thinkingLevel?: string;
	sessionFile?: string;
	ttlMs?: number;
	handle: AgentHandle;
}

export interface HubHooks {
	onReleaseWorktree?: (
		agentId: AgentId,
		worktree: WorktreeInfo,
		options: { force?: boolean },
	) => Promise<WorktreeCleanupResult>;
	onAutoWakePaused?: (envelope: MailEnvelope) => void;
	onAgentReleased?: (snapshot: AgentSnapshot, worktreeResult?: WorktreeCleanupResult) => void;
	/**
	 * Called when a subagent woken directly by human `@id` settles with assistant output
	 * without having sent a reply back via `agent_send`, so the human still sees its answer.
	 */
	onDirectHumanFallbackReply?: (agentId: AgentId, content: string) => void;
}

interface InternalAgent {
	id: AgentId;
	role: string;
	description?: string;
	status: AgentStatus;
	cwd: string;
	worktree?: WorktreeInfo;
	model?: string;
	thinkingLevel?: string;
	currentActivity?: string;
	waitingOn?: AgentId[];
	unreadIds: Set<string>;
	unreadWakeIds: Set<string>;
	queuedCount: number;
	usage: AgentUsage;
	sessionFile?: string;
	lastOutput?: string;
	lastError?: string;
	createdAt: number;
	lastActiveAt: number;
	idleSince?: number;
	releasedAt?: number;
	releaseReason?: string;
	ttlMs: number;
	wakes: WakeTracker;
	lastWakeWasHuman: boolean;
	repliedToHumanInRun: boolean;
	handle?: AgentHandle;
	activity: ActivityItem[];
}

interface ActiveWaiter {
	id: string;
	waiterId: AgentId;
	targetIds: AgentId[];
	replyTo?: string;
	check: () => void;
}

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

export function normalizeAgentId(raw: string): AgentId {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("Agent id cannot be empty.");
	}
	if (trimmed === MAIN_AGENT_ID || trimmed === BROADCAST_TARGET) {
		throw new Error(`Agent id "${trimmed}" is reserved.`);
	}
	if (!VALID_ID_RE.test(trimmed)) {
		throw new Error(
			`Invalid agent id "${trimmed}". Use 1-48 alphanumeric characters, '.', '-', or '_' (starting with alphanumeric).`,
		);
	}
	return trimmed;
}

export class MultiAgentHub {
	readonly config: MultiAgentConfig;
	private readonly hooks: HubHooks;
	private readonly agents = new Map<AgentId, InternalAgent>();
	private readonly mailLog: MailEnvelope[] = [];
	private readonly archivedWorktrees: Array<{ agentId: AgentId; worktree: WorktreeInfo }> = [];
	private readonly listeners = new Set<() => void>();
	private readonly waitGraph = new Map<AgentId, Set<AgentId>>();
	private readonly waiters = new Set<ActiveWaiter>();
	private reaperTimer?: ReturnType<typeof setInterval>;
	private mailSeq = 0;

	constructor(config: Partial<MultiAgentConfig> = {}, hooks: HubHooks = {}) {
		this.config = { ...DEFAULT_CONFIG, ...config };
		this.hooks = hooks;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emitChange(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// isolate listener errors from hub state transitions
			}
		}
	}

	startReaper(): void {
		if (this.reaperTimer || this.config.reaperIntervalMs <= 0) return;
		this.reaperTimer = setInterval(() => {
			void this.sweepReaper(Date.now());
		}, this.config.reaperIntervalMs);
		if (typeof this.reaperTimer.unref === "function") {
			this.reaperTimer.unref();
		}
	}

	stopReaper(): void {
		if (!this.reaperTimer) return;
		clearInterval(this.reaperTimer);
		this.reaperTimer = undefined;
	}

	registerMain(
		options: { cwd: string; model?: string; thinkingLevel?: string; sessionFile?: string },
		handle: AgentHandle,
	): void {
		const now = Date.now();
		const existing = this.agents.get(MAIN_AGENT_ID);
		if (existing) {
			existing.cwd = options.cwd;
			existing.model = options.model ?? existing.model;
			existing.thinkingLevel = options.thinkingLevel ?? existing.thinkingLevel;
			existing.sessionFile = options.sessionFile ?? existing.sessionFile;
			existing.handle = handle;
			existing.status = "idle";
			this.emitChange();
			return;
		}
		this.agents.set(MAIN_AGENT_ID, {
			id: MAIN_AGENT_ID,
			role: "orchestrator",
			description: "Primary interactive pi session",
			status: "idle",
			cwd: options.cwd,
			model: options.model,
			thinkingLevel: options.thinkingLevel,
			unreadIds: new Set(),
			unreadWakeIds: new Set(),
			queuedCount: 0,
			usage: createEmptyUsage(),
			sessionFile: options.sessionFile,
			createdAt: now,
			lastActiveAt: now,
			idleSince: now,
			ttlMs: 0,
			wakes: new WakeTracker(),
			lastWakeWasHuman: false,
			repliedToHumanInRun: false,
			handle,
			activity: [],
		});
		this.emitChange();
	}

	/**
	 * Validate agent id and enforce `maxActiveAgents` using LRU eviction of idle/errored subagents.
	 * Call before allocating heavy resources (worktree / SDK session).
	 */
	async prepareForSpawn(rawId: string): Promise<{ id: AgentId; evictedId?: AgentId }> {
		const id = normalizeAgentId(rawId);
		const existing = this.agents.get(id);
		if (existing && isActiveStatus(existing.status)) {
			throw new Error(`Agent "${id}" is already active (status: ${existing.status}).`);
		}

		const activeSubagents = this.getActiveSubagents();
		let evictedId: AgentId | undefined;

		if (activeSubagents.length >= this.config.maxActiveAgents) {
			const candidate = activeSubagents
				.filter(
					(agent) =>
						(agent.status === "idle" || agent.status === "error" || agent.status === "aborted") &&
						agent.unreadIds.size === 0 &&
						!this.isAwaitedByAnyone(agent.id),
				)
				.sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];

			if (!candidate) {
				const summary = activeSubagents.map((a) => `${a.id}(${a.status})`).join(", ");
				throw new Error(
					`Maximum active agents (${this.config.maxActiveAgents}) reached and all are busy or protected: ${summary}. Stop an agent first.`,
				);
			}

			evictedId = candidate.id;
			await this.releaseAgent(candidate.id, "lru-evicted");
		}

		return { id, evictedId };
	}

	registerAgent(input: RegisterAgentInput): AgentSnapshot {
		const id = normalizeAgentId(input.id);
		const existing = this.agents.get(id);
		if (existing && isActiveStatus(existing.status)) {
			throw new Error(`Agent "${id}" is already active.`);
		}
		// Preserve any unremoved worktree reference from a prior released agent with the same ID.
		if (existing?.worktree && !existing.worktree.removed) {
			this.archivedWorktrees.push({ agentId: existing.id, worktree: existing.worktree });
		}

		const now = Date.now();
		const agent: InternalAgent = {
			id,
			role: input.role,
			description: input.description,
			status: "starting",
			cwd: input.cwd,
			worktree: input.worktree,
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			unreadIds: new Set(),
			unreadWakeIds: new Set(),
			queuedCount: 0,
			usage: createEmptyUsage(),
			sessionFile: input.sessionFile,
			createdAt: now,
			lastActiveAt: now,
			ttlMs: input.ttlMs ?? this.config.idleTtlMs,
			wakes: new WakeTracker(),
			lastWakeWasHuman: false,
			repliedToHumanInRun: false,
			handle: input.handle,
			activity: [],
		};

		this.agents.set(id, agent);
		this.recordActivity(id, "status", `spawned (${input.role}${input.worktree ? `, wt:${input.worktree.branch}` : ""})`);
		this.emitChange();
		return this.toSnapshot(agent);
	}

	updateStatus(
		id: AgentId,
		status: AgentStatus,
		details: { currentActivity?: string; lastError?: string; lastOutput?: string; queuedCount?: number } = {},
	): void {
		const agent = this.agents.get(id);
		if (!agent || agent.status === "released") return;

		const now = Date.now();
		agent.status = status;
		agent.lastActiveAt = now;

		if ("currentActivity" in details) {
			agent.currentActivity = details.currentActivity;
		} else if (status === "idle" || status === "error" || status === "aborted") {
			agent.currentActivity = undefined;
		}
		if (details.lastError !== undefined) agent.lastError = details.lastError;
		if (details.lastOutput !== undefined) agent.lastOutput = details.lastOutput;
		if (details.queuedCount !== undefined) agent.queuedCount = details.queuedCount;

		if (status === "idle") {
			agent.idleSince = agent.idleSince ?? now;
		} else {
			agent.idleSince = undefined;
		}

		let fallbackReplyText: string | undefined;
		if (id !== MAIN_AGENT_ID && isSettledStatus(status) && agent.lastWakeWasHuman) {
			if (!agent.repliedToHumanInRun && status === "idle") {
				const text = (details.lastOutput ?? agent.lastOutput)?.trim();
				if (text) fallbackReplyText = text;
			}
			agent.lastWakeWasHuman = false;
			agent.repliedToHumanInRun = false;
		}

		this.emitChange();
		if (fallbackReplyText) {
			this.hooks.onDirectHumanFallbackReply?.(id, fallbackReplyText);
		}
		if (isSettledStatus(status)) {
			agent.wakes.settle();
			this.notifyWaiters();
		}
	}

	updateUsage(id: AgentId, patch: Partial<AgentUsage> & { delta?: Partial<AgentUsage> }): void {
		const agent = this.agents.get(id);
		if (!agent) return;
		if (patch.delta) {
			agent.usage.turns += patch.delta.turns ?? 0;
			agent.usage.input += patch.delta.input ?? 0;
			agent.usage.output += patch.delta.output ?? 0;
			agent.usage.cacheRead += patch.delta.cacheRead ?? 0;
			agent.usage.cacheWrite += patch.delta.cacheWrite ?? 0;
			agent.usage.cost += patch.delta.cost ?? 0;
		}
		if (patch.turns !== undefined) agent.usage.turns = patch.turns;
		if (patch.input !== undefined) agent.usage.input = patch.input;
		if (patch.output !== undefined) agent.usage.output = patch.output;
		if (patch.cacheRead !== undefined) agent.usage.cacheRead = patch.cacheRead;
		if (patch.cacheWrite !== undefined) agent.usage.cacheWrite = patch.cacheWrite;
		if (patch.cost !== undefined) agent.usage.cost = patch.cost;
		if (patch.contextPercent !== undefined) agent.usage.contextPercent = patch.contextPercent;
		this.emitChange();
	}

	updateWorktree(id: AgentId, patch: Partial<WorktreeInfo>): void {
		const agent = this.agents.get(id);
		if (!agent?.worktree) return;
		Object.assign(agent.worktree, patch);
		this.emitChange();
	}

	recordActivity(id: AgentId, kind: ActivityKind, summary: string, detail?: string): void {
		const agent = this.agents.get(id);
		if (!agent) return;
		agent.activity.push({ timestamp: Date.now(), kind, summary, detail });
		if (agent.activity.length > this.config.maxActivityPerAgent) {
			agent.activity.splice(0, agent.activity.length - this.config.maxActivityPerAgent);
		}
		this.emitChange();
	}

	hasUnreadMail(agentId: AgentId): boolean {
		const agent = this.agents.get(agentId);
		return agent !== undefined && agent.unreadIds.size > 0;
	}

	isUnreadWakeMail(agentId: AgentId, envelopeId: string): boolean {
		const agent = this.agents.get(agentId);
		return agent !== undefined && agent.unreadWakeIds.has(envelopeId);
	}

	hasPendingWakes(agentId: AgentId): boolean {
		const agent = this.agents.get(agentId);
		return agent !== undefined && agent.wakes.hasPending;
	}

	markMailRead(agentId: AgentId, envelopeIds: Iterable<string>): MailEnvelope[] {
		const agent = this.agents.get(agentId);
		if (!agent || (agent.unreadIds.size === 0 && agent.unreadWakeIds.size === 0)) return [];
		const targetIds = new Set<string>();
		for (const id of envelopeIds) {
			if (agent.unreadIds.has(id) || agent.unreadWakeIds.has(id)) targetIds.add(id);
		}
		if (targetIds.size === 0) return [];
		const read: MailEnvelope[] = [];
		for (const env of this.mailLog) {
			if (targetIds.has(env.id)) {
				if (!env.readBy.includes(agentId)) env.readBy.push(agentId);
				read.push(env);
			}
		}
		for (const id of targetIds) {
			agent.unreadIds.delete(id);
			agent.unreadWakeIds.delete(id);
		}
		this.emitChange();
		return read;
	}

	markInboxRead(agentId: AgentId): MailEnvelope[] {
		const agent = this.agents.get(agentId);
		if (!agent || agent.unreadIds.size === 0) return [];
		return this.markMailRead(agentId, [...agent.unreadIds]);
	}

	resetAutoHops(agentId?: AgentId): void {
		if (agentId) {
			this.agents.get(agentId)?.wakes.reset();
			return;
		}
		for (const agent of this.agents.values()) agent.wakes.reset();
	}

	/** A queued wake takes effect when the session processes it, not while its previous task is running. */
	startMail(agentId: AgentId, envelopeId: string): void {
		const agent = this.agents.get(agentId);
		if (!agent) return;
		const envelope = agent.wakes.start(envelopeId);
		if (!envelope || agentId === MAIN_AGENT_ID) return;
		agent.lastWakeWasHuman = envelope.fromHuman === true;
		agent.repliedToHumanInRun = false;
	}

	async sendMail(input: SendMailInput): Promise<SendMailResult> {
		const sender = this.agents.get(input.from);
		if (!sender) {
			throw new Error(`Unknown sender agent "${input.from}".`);
		}

		const rawTargets = Array.isArray(input.to) ? input.to : [input.to];
		const broadcast = rawTargets.includes(BROADCAST_TARGET);

		let recipients: InternalAgent[];
		if (broadcast) {
			recipients = Array.from(this.agents.values()).filter(
				(agent) => agent.id !== input.from && isActiveStatus(agent.status),
			);
			if (recipients.length === 0) {
				throw new Error("Broadcast has no active recipients.");
			}
		} else {
			const uniqueIds = [...new Set(rawTargets.map((t) => t.trim()).filter(Boolean))];
			if (uniqueIds.length === 0) {
				throw new Error("No target agent specified.");
			}
			recipients = [];
			for (const targetId of uniqueIds) {
				if (targetId === input.from) {
					throw new Error(`Agent "${input.from}" cannot send a message to itself.`);
				}
				const target = this.agents.get(targetId);
				if (!target) {
					throw new Error(`Target agent "${targetId}" does not exist.`);
				}
				if (!isActiveStatus(target.status)) {
					const logHint = target.sessionFile ? ` (log: ${target.sessionFile})` : "";
					throw new Error(
						`Target agent "${targetId}" was released (${target.releaseReason ?? "stopped"})${logHint}. Spawn a new agent if more work is needed.`,
					);
				}
				recipients.push(target);
			}
		}

		const requestedDelivery: DeliveryMode = input.delivery ?? (broadcast ? "inbox" : "followUp");
		const replyParent = input.replyTo ? this.mailLog.find((m) => m.id === input.replyTo) : undefined;
		const targetsMainOnly = !broadcast && recipients.length === 1 && recipients[0]!.id === MAIN_AGENT_ID;
		const isDirectHumanReply =
			!input.fromHuman &&
			targetsMainOnly &&
			(replyParent?.fromHuman === true || (sender.lastWakeWasHuman && requestedDelivery !== "steer"));

		const delivery = isDirectHumanReply ? "inbox" : requestedDelivery;
		const wake = !input.fromHuman && delivery !== "inbox" ? sender.wakes.next(replyParent) : undefined;
		const overLimit = wake !== undefined && wake.hopCount > this.config.maxAutoHops;
		const effectiveDelivery = overLimit ? "inbox" : delivery;
		const triggerTurn = effectiveDelivery !== "inbox";
		const downgradedReason = overLimit
			? `auto-hop limit (${this.config.maxAutoHops}) reached; downgraded to inbox`
			: undefined;

		const now = Date.now();
		const envelope: MailEnvelope = {
			id: `m-${++this.mailSeq}-${crypto.randomBytes(2).toString("hex")}`,
			from: input.from,
			to: recipients.map((r) => r.id),
			broadcast,
			content: input.content,
			delivery: requestedDelivery,
			effectiveDelivery,
			replyTo: input.replyTo,
			hopCount: triggerTurn && wake ? wake.hopCount : 0,
			timestamp: now,
			downgradedReason,
			fromHuman: input.fromHuman,
			directHumanReply: isDirectHumanReply || undefined,
			readBy: isDirectHumanReply ? [MAIN_AGENT_ID] : [],
		};

		this.mailLog.push(envelope);
		if (this.mailLog.length > this.config.maxMailHistory) {
			this.mailLog.splice(0, this.mailLog.length - this.config.maxMailHistory);
		}

		sender.lastActiveAt = now;
		if (input.fromHuman && triggerTurn) sender.wakes.reset();
		if (isDirectHumanReply) {
			sender.repliedToHumanInRun = true;
		}
		const targetLabel = broadcast ? "*" : envelope.to.join(",");
		this.recordActivity(
			sender.id,
			"mail_out",
			`→ ${targetLabel} [${isDirectHumanReply ? "direct-reply" : effectiveDelivery}]: ${previewOneLine(input.content, 72)}`,
			input.content,
		);

		const deliveryErrors: string[] = [];

		for (const recipient of recipients) {
			if (!isDirectHumanReply) {
				recipient.unreadIds.add(envelope.id);
				if (triggerTurn) recipient.unreadWakeIds.add(envelope.id);
			}
			recipient.lastActiveAt = now;
			if (triggerTurn) recipient.idleSince = undefined;
			this.recordActivity(
				recipient.id,
				"mail_in",
				`← ${input.from}${input.fromHuman ? " (human)" : ""} [${isDirectHumanReply ? "direct-reply" : effectiveDelivery}]: ${previewOneLine(input.content, 72)}`,
				input.content,
			);

			if (recipient.handle) {
				try {
					if (triggerTurn) recipient.wakes.queue(envelope, wake);
					const result = await recipient.handle.deliverMail(envelope, effectiveDelivery, triggerTurn);
					if (triggerTurn && result !== "queued") this.startMail(recipient.id, envelope.id);
				} catch (error) {
					recipient.wakes.cancel(envelope.id);
					recipient.unreadIds.delete(envelope.id);
					recipient.unreadWakeIds.delete(envelope.id);
					deliveryErrors.push(`${recipient.id}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}

		if (overLimit && !wake.chain.warned) {
			wake.chain.warned = true;
			this.hooks.onAutoWakePaused?.(envelope);
		}

		this.emitChange();
		this.notifyWaiters();

		if (deliveryErrors.length > 0 && deliveryErrors.length === recipients.length) {
			throw new Error(`Failed to deliver message: ${deliveryErrors.join("; ")}`);
		}

		return {
			envelope,
			deliveredTo: envelope.to,
			downgraded: overLimit,
			note:
				deliveryErrors.length > 0
					? `Partial delivery errors: ${deliveryErrors.join("; ")}`
					: downgradedReason,
		};
	}

	/**
	 * Block until target agents settle (`idle`/`error`/`aborted`/`released`) or a reply matching
	 * `replyTo` arrives. Includes DFS cycle detection to prevent agent-to-agent wait deadlocks.
	 */
	async waitFor(waiterId: AgentId, options: WaitOptions = {}): Promise<WaitResult> {
		const waiter = this.agents.get(waiterId);
		if (!waiter) {
			throw new Error(`Unknown waiter agent "${waiterId}".`);
		}

		const requestedTargets =
			options.agentIds && options.agentIds.length > 0
				? [...new Set(options.agentIds)]
				: this.getActiveSubagents()
						.map((a) => a.id)
						.filter((id) => id !== waiterId);

		if (requestedTargets.includes(waiterId)) {
			return {
				satisfied: false,
				reason: "deadlock",
				message: `Deadlock detected: "${waiterId}" cannot wait on itself.`,
				snapshots: [],
				replies: [],
			};
		}

		for (const targetId of requestedTargets) {
			if (!this.agents.has(targetId)) {
				throw new Error(`Cannot wait on unknown agent "${targetId}".`);
			}
		}

		const cycle = this.findWaitCycle(waiterId, requestedTargets);
		if (cycle) {
			return {
				satisfied: false,
				reason: "deadlock",
				message: `Deadlock detected: ${cycle.join(" -> ")}. Send an async message instead of blocking.`,
				snapshots: requestedTargets.map((id) => this.getSnapshot(id)!).filter(Boolean),
				replies: [],
			};
		}

		const collectReplies = (): MailEnvelope[] => {
			if (options.replyTo) {
				return this.mailLog.filter(
					(m) =>
						m.replyTo === options.replyTo &&
						m.to.includes(waiterId) &&
						(requestedTargets.length === 0 || requestedTargets.includes(m.from)),
				);
			}
			return [];
		};

		const isSatisfied = (): { done: boolean; reason: "settled" | "reply" } => {
			if (options.replyTo && collectReplies().length > 0) {
				return { done: true, reason: "reply" };
			}
			if (!options.replyTo && requestedTargets.length > 0) {
				const allSettled = requestedTargets.every((id) => {
					const target = this.agents.get(id);
					return !target || isSettledStatus(target.status);
				});
				if (allSettled) return { done: true, reason: "settled" };
			}
			// Also unblock if waiting for a reply from targets that have all been released.
			if (options.replyTo && requestedTargets.length > 0) {
				const allReleased = requestedTargets.every((id) => {
					const target = this.agents.get(id);
					return !target || target.status === "released";
				});
				if (allReleased) return { done: true, reason: "settled" };
			}
			return { done: false, reason: "settled" };
		};

		const initialCheck = isSatisfied();
		if (initialCheck.done) {
			return {
				satisfied: true,
				reason: initialCheck.reason,
				snapshots: requestedTargets.map((id) => this.getSnapshot(id)!).filter(Boolean),
				replies: collectReplies(),
			};
		}

		if (options.signal?.aborted) {
			return {
				satisfied: false,
				reason: "aborted",
				snapshots: requestedTargets.map((id) => this.getSnapshot(id)!).filter(Boolean),
				replies: collectReplies(),
			};
		}

		const prevStatus = waiter.status;
		const prevActivity = waiter.currentActivity;
		this.addWaitEdges(waiterId, requestedTargets);
		if (waiter.status !== "released") {
			waiter.status = "waiting";
			waiter.waitingOn = requestedTargets;
			waiter.currentActivity = options.replyTo
				? `waiting reply:${options.replyTo}`
				: `waiting:${requestedTargets.join(",")}`;
			this.emitChange();
		}

		const timeoutMs = options.timeoutMs ?? 120_000;

		return new Promise<WaitResult>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;

			const finish = (satisfied: boolean, reason: WaitResult["reason"], message?: string) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				this.waiters.delete(entry);
				this.removeWaitEdges(waiterId, requestedTargets);

				if (waiter.status === "waiting") {
					waiter.status = prevStatus === "waiting" ? "running" : prevStatus;
					waiter.waitingOn = undefined;
					waiter.currentActivity = prevActivity;
					this.emitChange();
				}

				resolve({
					satisfied,
					reason,
					message,
					snapshots: requestedTargets.map((id) => this.getSnapshot(id)!).filter(Boolean),
					replies: collectReplies(),
				});
			};

			const onAbort = () => finish(false, "aborted", "Wait aborted.");

			const entry: ActiveWaiter = {
				id: crypto.randomBytes(4).toString("hex"),
				waiterId,
				targetIds: requestedTargets,
				replyTo: options.replyTo,
				check: () => {
					const status = isSatisfied();
					if (status.done) {
						finish(true, status.reason);
					}
				},
			};

			this.waiters.add(entry);
			options.signal?.addEventListener("abort", onAbort, { once: true });

			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					finish(false, "timeout", `Timed out after ${timeoutMs}ms waiting for ${requestedTargets.join(", ")}.`);
				}, timeoutMs);
				if (typeof timer.unref === "function") timer.unref();
			}
		});
	}

	async abortAgent(id: AgentId): Promise<void> {
		const agent = this.agents.get(id);
		if (!agent || !agent.handle || agent.status === "released") return;
		await agent.handle.abort();
		if (agent.status !== "released") {
			this.updateStatus(id, "aborted", { currentActivity: undefined });
			this.recordActivity(id, "status", "aborted");
		}
	}

	async releaseAgent(
		id: AgentId,
		reason: string,
		options: { forceCleanupWorktree?: boolean } = {},
	): Promise<{ snapshot: AgentSnapshot; worktreeResult?: WorktreeCleanupResult }> {
		if (id === MAIN_AGENT_ID) {
			throw new Error("Cannot release the main session.");
		}
		const agent = this.agents.get(id);
		if (!agent) {
			throw new Error(`Agent "${id}" does not exist.`);
		}
		if (agent.status === "released") {
			return { snapshot: this.toSnapshot(agent) };
		}

		const handle = agent.handle;
		agent.handle = undefined;
		agent.wakes.settle();
		agent.status = "released";
		agent.releasedAt = Date.now();
		agent.releaseReason = reason;
		agent.currentActivity = undefined;
		agent.waitingOn = undefined;
		agent.idleSince = undefined;

		this.recordActivity(id, "status", `released (${reason})`);
		this.emitChange();
		this.notifyWaiters();

		if (handle) {
			try {
				await handle.abort();
			} catch {
				// best effort
			}
			try {
				await handle.dispose();
			} catch {
				// best effort
			}
		}

		let worktreeResult: WorktreeCleanupResult | undefined;
		if (agent.worktree && !agent.worktree.removed && this.hooks.onReleaseWorktree) {
			try {
				worktreeResult = await this.hooks.onReleaseWorktree(id, agent.worktree, {
					force: options.forceCleanupWorktree,
				});
				if (worktreeResult.removed) {
					agent.worktree.removed = true;
					agent.worktree.preserved = false;
				} else if (worktreeResult.preserved) {
					agent.worktree.preserved = true;
					agent.worktree.dirty = worktreeResult.dirty;
					agent.worktree.aheadCommits = worktreeResult.aheadCommits;
					agent.worktree.diffStat = worktreeResult.diffStat;
				}
				this.emitChange();
			} catch (error) {
				this.recordActivity(
					id,
					"error",
					`worktree cleanup error: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		const snapshot = this.toSnapshot(agent);
		this.hooks.onAgentReleased?.(snapshot, worktreeResult);
		return { snapshot, worktreeResult };
	}

	/**
	 * Periodic reaper:
	 * - Releases `idle` subagents whose idle duration exceeds `ttlMs` (when ttlMs > 0),
	 *   unless they have unread inbox messages or another agent is waiting on them.
	 * - Releases `error`/`aborted` subagents after `errorTtlMs`.
	 */
	async sweepReaper(now = Date.now()): Promise<AgentId[]> {
		const released: AgentId[] = [];
		for (const agent of this.getActiveSubagents()) {
			if (this.isAwaitedByAnyone(agent.id)) continue;
			if (agent.unreadIds.size > 0) continue;

			if (agent.status === "idle" && agent.ttlMs > 0 && agent.idleSince !== undefined) {
				if (now - agent.idleSince >= agent.ttlMs) {
					await this.releaseAgent(agent.id, "idle-timeout");
					released.push(agent.id);
				}
			} else if (
				(agent.status === "error" || agent.status === "aborted") &&
				this.config.errorTtlMs > 0 &&
				now - agent.lastActiveAt >= this.config.errorTtlMs
			) {
				await this.releaseAgent(agent.id, "error-timeout");
				released.push(agent.id);
			}
		}
		return released;
	}

	async shutdownAll(): Promise<void> {
		this.stopReaper();
		const activeSubs = this.getActiveSubagents();
		await Promise.allSettled(activeSubs.map((agent) => this.releaseAgent(agent.id, "session-shutdown")));
		this.waiters.clear();
		this.waitGraph.clear();
		this.listeners.clear();
	}

	getSnapshot(id: AgentId): AgentSnapshot | undefined {
		const agent = this.agents.get(id);
		return agent ? this.toSnapshot(agent) : undefined;
	}

	listSnapshots(options: { includeMain?: boolean; includeReleased?: boolean } = {}): AgentSnapshot[] {
		const includeMain = options.includeMain ?? false;
		const includeReleased = options.includeReleased ?? true;
		const out: AgentSnapshot[] = [];
		for (const agent of this.agents.values()) {
			if (!includeMain && agent.id === MAIN_AGENT_ID) continue;
			if (!includeReleased && agent.status === "released") continue;
			out.push(this.toSnapshot(agent));
		}
		return out;
	}

	getActiveSubagentIds(): AgentId[] {
		return this.getActiveSubagents().map((a) => a.id);
	}

	getActivity(id: AgentId, limit = 50): ActivityItem[] {
		const agent = this.agents.get(id);
		if (!agent) return [];
		return agent.activity.slice(-limit);
	}

	getMailHistory(limit = 50, agentId?: AgentId): MailEnvelope[] {
		const filtered = agentId
			? this.mailLog.filter((m) => m.from === agentId || m.to.includes(agentId))
			: this.mailLog;
		return filtered.slice(-limit);
	}

	getUnreadMail(agentId: AgentId): MailEnvelope[] {
		const agent = this.agents.get(agentId);
		if (!agent || agent.unreadIds.size === 0) return [];
		return this.mailLog.filter((m) => agent.unreadIds.has(m.id));
	}

	getWorktrees(): Array<{ agentId: AgentId; status: AgentStatus; worktree: WorktreeInfo }> {
		const result: Array<{ agentId: AgentId; status: AgentStatus; worktree: WorktreeInfo }> = [];
		for (const agent of this.agents.values()) {
			if (agent.worktree && !agent.worktree.removed) {
				result.push({ agentId: agent.id, status: agent.status, worktree: agent.worktree });
			}
		}
		for (const archived of this.archivedWorktrees) {
			if (!archived.worktree.removed) {
				result.push({ agentId: `${archived.agentId} (prev)`, status: "released", worktree: archived.worktree });
			}
		}
		return result;
	}

	private getActiveSubagents(): InternalAgent[] {
		return Array.from(this.agents.values()).filter(
			(agent) => agent.id !== MAIN_AGENT_ID && isActiveStatus(agent.status),
		);
	}

	private isAwaitedByAnyone(targetId: AgentId): boolean {
		for (const targets of this.waitGraph.values()) {
			if (targets.has(targetId)) return true;
		}
		return false;
	}

	private addWaitEdges(waiterId: AgentId, targets: AgentId[]): void {
		let set = this.waitGraph.get(waiterId);
		if (!set) {
			set = new Set();
			this.waitGraph.set(waiterId, set);
		}
		for (const target of targets) set.add(target);
	}

	private removeWaitEdges(waiterId: AgentId, targets: AgentId[]): void {
		const set = this.waitGraph.get(waiterId);
		if (!set) return;
		for (const target of targets) set.delete(target);
		if (set.size === 0) this.waitGraph.delete(waiterId);
	}

	private findWaitCycle(waiterId: AgentId, newTargets: AgentId[]): AgentId[] | undefined {
		const visited = new Set<AgentId>();
		const dfs = (current: AgentId, path: AgentId[]): AgentId[] | undefined => {
			if (current === waiterId) return [...path, waiterId];
			if (visited.has(current)) return undefined;
			visited.add(current);
			const nextSet = this.waitGraph.get(current);
			if (!nextSet) return undefined;
			for (const next of nextSet) {
				const found = dfs(next, [...path, current]);
				if (found) return found;
			}
			return undefined;
		};

		for (const target of newTargets) {
			const cycle = dfs(target, [waiterId]);
			if (cycle) return cycle;
		}
		return undefined;
	}

	private notifyWaiters(): void {
		for (const waiter of Array.from(this.waiters)) {
			waiter.check();
		}
	}

	private toSnapshot(agent: InternalAgent): AgentSnapshot {
		return {
			id: agent.id,
			role: agent.role,
			description: agent.description,
			status: agent.status,
			cwd: agent.cwd,
			worktree: agent.worktree ? { ...agent.worktree } : undefined,
			model: agent.model,
			thinkingLevel: agent.thinkingLevel,
			currentActivity: agent.currentActivity,
			waitingOn: agent.waitingOn ? [...agent.waitingOn] : undefined,
			unreadCount: agent.unreadIds.size,
			queuedCount: agent.queuedCount,
			usage: { ...agent.usage },
			sessionFile: agent.sessionFile,
			lastOutput: agent.lastOutput,
			lastError: agent.lastError,
			createdAt: agent.createdAt,
			lastActiveAt: agent.lastActiveAt,
			idleSince: agent.idleSince,
			releasedAt: agent.releasedAt,
			releaseReason: agent.releaseReason,
			ttlMs: agent.ttlMs,
		};
	}
}

function previewOneLine(text: string, maxChars: number): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length > maxChars ? `${single.slice(0, maxChars - 1)}…` : single;
}
