/**
 * Core domain types for pi-multi-agent.
 * Kept runtime-independent so pure core modules (hub, presets, worktree) can be
 * tested directly without loading the pi UI/SDK runtime.
 */

export type AgentId = string;

export const MAIN_AGENT_ID: AgentId = "main";
export const BROADCAST_TARGET: AgentId = "*";

export type AgentStatus =
	| "starting"
	| "running"
	| "tool"
	| "waiting"
	| "compacting"
	| "retrying"
	| "idle"
	| "error"
	| "aborted"
	| "released";

export type DeliveryMode = "followUp" | "steer" | "inbox";

export type BuiltInRole = "worker" | "scout";

export interface WorktreeInfo {
	path: string;
	branch: string;
	baseRef: string;
	baseCommit: string;
	repoRoot: string;
	repoSlug: string;
	dirty?: boolean;
	aheadCommits?: number;
	diffStat?: string;
	preserved?: boolean;
	removed?: boolean;
}

export interface AgentUsage {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextPercent?: number;
}

export type ActivityKind = "text" | "tool_start" | "tool_end" | "mail_in" | "mail_out" | "status" | "error";

export interface ActivityItem {
	timestamp: number;
	kind: ActivityKind;
	summary: string;
	detail?: string;
}

export interface MailEnvelope {
	id: string;
	from: AgentId;
	/** Resolved concrete recipient IDs (never includes `from`). */
	to: AgentId[];
	broadcast: boolean;
	content: string;
	delivery: DeliveryMode;
	/** Actual delivery after anti-storm guard (may downgrade to "inbox"). */
	effectiveDelivery: DeliveryMode;
	replyTo?: string;
	/** Admitted automatic wake depth. Human and silent deliveries have no hop (0). */
	hopCount: number;
	timestamp: number;
	downgradedReason?: string;
	fromHuman?: boolean;
	/** True when this mail to `main` is replying to a human `@agent-id` direct message (render only, do not wake `main`). */
	directHumanReply?: boolean;
	readBy: AgentId[];
}

export interface AgentSnapshot {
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
	unreadCount: number;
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
}

export interface PresetConfig {
	name: string;
	description: string;
	tools?: string[];
	search?: boolean;
	worktree?: boolean;
	model?: string;
	thinkingLevel?: string;
	systemPrompt: string;
	source: "builtin" | "user" | "project";
	filePath?: string;
}

export interface SpawnOptions {
	id: string;
	task?: string;
	role?: string;
	systemPrompt?: string;
	worktree?: boolean;
	model?: string;
	thinkingLevel?: string;
	tools?: string[];
	search?: boolean;
	ttlMinutes?: number;
}

export interface MultiAgentConfig {
	maxActiveAgents: number;
	idleTtlMs: number;
	errorTtlMs: number;
	maxAutoHops: number;
	reaperIntervalMs: number;
	maxMailHistory: number;
	maxActivityPerAgent: number;
}

export const DEFAULT_CONFIG: MultiAgentConfig = {
	maxActiveAgents: 6,
	idleTtlMs: 15 * 60_000,
	errorTtlMs: 5 * 60_000,
	maxAutoHops: 6,
	reaperIntervalMs: 30_000,
	maxMailHistory: 200,
	maxActivityPerAgent: 80,
};

/**
 * Runtime-agnostic handle representing a live agent session (either `main` or a spawned SDK child).
 */
export interface AgentHandle {
	/** Return "queued" to defer wake activation until the session calls hub.startMail(). */
	deliverMail(envelope: MailEnvelope, effectiveDelivery: DeliveryMode, triggerTurn: boolean): Promise<void | "queued">;
	abort(): Promise<void>;
	dispose(): Promise<void>;
}

export interface SendMailInput {
	from: AgentId;
	to: AgentId | AgentId[];
	content: string;
	delivery?: DeliveryMode;
	replyTo?: string;
	fromHuman?: boolean;
}

export interface SendMailResult {
	envelope: MailEnvelope;
	deliveredTo: AgentId[];
	downgraded: boolean;
	note?: string;
}

export interface WaitOptions {
	agentIds?: AgentId[];
	replyTo?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface WaitResult {
	satisfied: boolean;
	reason: "settled" | "reply" | "timeout" | "aborted" | "deadlock";
	message?: string;
	snapshots: AgentSnapshot[];
	replies: MailEnvelope[];
}

export interface WorktreeCleanupResult {
	removed: boolean;
	preserved: boolean;
	dirty: boolean;
	aheadCommits: number;
	diffStat?: string;
	reason: string;
}

export interface MailMessageDetails {
	envelopeId: string;
	from: AgentId;
	to: AgentId[];
	broadcast: boolean;
	delivery: DeliveryMode;
	effectiveDelivery: DeliveryMode;
	replyTo?: string;
	timestamp: number;
	downgradedReason?: string;
	directHumanReply?: boolean;
}

export interface DirectReplyEntryData {
	direction: "in" | "out";
	from: string;
	to: string;
	delivery: DeliveryMode;
	content: string;
	replyTo?: string;
	timestamp: number;
}

export function createEmptyUsage(): AgentUsage {
	return {
		turns: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
	};
}

export function isTerminalOrReleased(status: AgentStatus): boolean {
	return status === "released";
}

export function isSettledStatus(status: AgentStatus): boolean {
	return status === "idle" || status === "error" || status === "aborted" || status === "released";
}

export function isActiveStatus(status: AgentStatus): boolean {
	return status !== "released";
}

export function isBusyStatus(status: AgentStatus): boolean {
	return (
		status === "starting" ||
		status === "running" ||
		status === "tool" ||
		status === "waiting" ||
		status === "compacting" ||
		status === "retrying"
	);
}
