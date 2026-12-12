import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { MultiAgentHub } from "./hub.ts";
import { discoverPresets, resolveSpawnProfile } from "./presets.ts";
import {
	buildRosterNotice,
	buildTopologySignature,
	type CoordinatorAPI,
	formatMailForPrompt,
	MAIL_CUSTOM_TYPE,
	registerMeshTools,
	type SpawnAgentResult,
	type StopAgentResult,
} from "./tools.ts";
import {
	type AgentHandle,
	type AgentId,
	type DeliveryMode,
	type MailEnvelope,
	type MailMessageDetails,
	type PresetConfig,
	type SpawnOptions,
	type WaitOptions,
	type WaitResult,
	type WorktreeInfo,
} from "./types.ts";
import type { WorktreeManager } from "./worktree.ts";

const SEARCH_TOOL_NAMES = new Set([
	"web_search",
	"fetch_content",
	"get_search_content",
	"source_check",
	"web_fetch",
]);

const MESH_TOOL_NAMES = ["agent_send", "agent_wait", "agent_list"] as const;

export const SESSION_EVENT_ENTRY_TYPE = "multiagent:event";

export function ensureCodemodeWorkerCapacity(maxActiveAgents: number): void {
	const needed = Math.max(4, maxActiveAgents + 2);
	const current = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	if (!Number.isInteger(current) || current < needed) {
		process.env.PI_CODEMODE_MAX_WORKERS = String(needed);
	}
}

function extractAssistantText(msg: AssistantMessage): string {
	const parts: string[] = [];
	for (const block of msg.content) {
		if (block.type === "text" && block.text.trim()) {
			parts.push(block.text.trim());
		}
	}
	return parts.join("\n");
}

function formatToolActivity(toolName: string, args: unknown): string {
	const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	switch (toolName) {
		case "codemode": {
			const code = typeof input.code === "string" ? input.code.trim().split("\n")[0] ?? "" : "";
			const preview = code.length > 48 ? `${code.slice(0, 47)}…` : code;
			return preview ? `codemode: ${preview}` : "codemode";
		}
		case "bash": {
			const cmd = typeof input.command === "string" ? input.command.replace(/\s+/g, " ").trim() : "";
			return `$ ${cmd.length > 48 ? `${cmd.slice(0, 47)}…` : cmd || "..."}`;
		}
		case "read":
		case "edit":
		case "write": {
			const file = String(input.path ?? input.file_path ?? "...");
			return `${toolName} ${path.basename(file) || file}`;
		}
		case "grep":
		case "find": {
			const pat = String(input.pattern ?? "...");
			return `${toolName} ${pat.slice(0, 32)}`;
		}
		case "web_search": {
			const q = Array.isArray(input.queries) ? String(input.queries[0] ?? "") : String(input.query ?? "");
			return `web_search ${q.slice(0, 36)}`;
		}
		default:
			return toolName;
	}
}

export class MultiAgentCoordinator implements CoordinatorAPI {
	readonly hub: MultiAgentHub;
	readonly worktreeManager: WorktreeManager;
	private readonly hostPi: ExtensionAPI;
	private hostCwd = process.cwd();
	private hostSessionId = "session";
	private hostSessionDir?: string;
	private hostSessionFile?: string;
	private projectTrusted = false;
	private sharedModelRuntimePromise?: Promise<ModelRuntime>;

	constructor(hostPi: ExtensionAPI, hub: MultiAgentHub, worktreeManager: WorktreeManager) {
		this.hostPi = hostPi;
		this.hub = hub;
		this.worktreeManager = worktreeManager;
	}

	bindHostSession(ctx: ExtensionContext): void {
		this.hostCwd = ctx.cwd;
		this.hostSessionId = ctx.sessionManager.getSessionId() || "session";
		this.hostSessionDir = ctx.sessionManager.getSessionDir();
		this.hostSessionFile = ctx.sessionManager.getSessionFile();
		this.projectTrusted = ctx.isProjectTrusted();
		ensureCodemodeWorkerCapacity(this.hub.config.maxActiveAgents);
	}

	listPresets(): PresetConfig[] {
		const map = discoverPresets({
			cwd: this.hostCwd,
			agentDir: getAgentDir(),
			includeProject: this.projectTrusted,
		});
		return Array.from(map.values());
	}

	private getSessionShortId(): string {
		const cleaned = this.hostSessionId.replace(/[^a-zA-Z0-9]/g, "");
		return (cleaned.slice(0, 8) || "session").toLowerCase();
	}

	private async getModelRuntime(): Promise<ModelRuntime> {
		this.sharedModelRuntimePromise ??= ModelRuntime.create({
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		return this.sharedModelRuntimePromise;
	}

	private resolveSearchExtensions(): { paths: string[]; toolNames: string[] } {
		const paths = new Set<string>();
		const toolNames: string[] = [];

		for (const tool of this.hostPi.getAllTools()) {
			if (!SEARCH_TOOL_NAMES.has(tool.name)) continue;
			toolNames.push(tool.name);
			const source = tool.sourceInfo?.source;
			const toolPath = tool.sourceInfo?.path;
			if (source !== "builtin" && source !== "sdk" && toolPath && fs.existsSync(toolPath)) {
				paths.add(toolPath);
			}
		}

		return {
			paths: Array.from(paths),
			toolNames: [...new Set(toolNames)],
		};
	}

	private resolveChildModel(
		modelRuntime: ModelRuntime,
		requested: string | undefined,
		hostCtx: ExtensionContext,
	): Model<any> | undefined {
		if (!requested) {
			if (!hostCtx.model) return undefined;
			return modelRuntime.getModel(hostCtx.model.provider, hostCtx.model.id) ?? hostCtx.model;
		}

		const trimmed = requested.trim();
		const slashIdx = trimmed.indexOf("/");
		if (slashIdx > 0) {
			const provider = trimmed.slice(0, slashIdx);
			const modelId = trimmed.slice(slashIdx + 1);
			const found = modelRuntime.getModel(provider, modelId) ?? hostCtx.modelRegistry.find(provider, modelId);
			if (!found) {
				throw new Error(`Model "${trimmed}" not found.`);
			}
			return found;
		}

		const byId =
			modelRuntime.getModels().find((m) => m.id === trimmed) ??
			hostCtx.modelRegistry.getAll().find((m) => m.id === trimmed);
		if (!byId) {
			throw new Error(`Model "${trimmed}" not found.`);
		}
		return byId;
	}

	async spawnAgent(options: SpawnOptions, hostCtx: ExtensionContext): Promise<SpawnAgentResult> {
		this.bindHostSession(hostCtx);
		const { id, evictedId } = await this.hub.prepareForSpawn(options.id);

		const presets = discoverPresets({
			cwd: hostCtx.cwd,
			agentDir: getAgentDir(),
			includeProject: hostCtx.isProjectTrusted(),
		});
		const profile = resolveSpawnProfile(options, presets);

		let worktree: WorktreeInfo | undefined;
		let agentCwd = hostCtx.cwd;
		if (profile.worktree) {
			worktree = await this.worktreeManager.createWorktree(hostCtx.cwd, this.getSessionShortId(), id);
			agentCwd = worktree.path;
		}

		let session: AgentSession | undefined;
		let unsubscribe: (() => void) | undefined;

		try {
			const modelRuntime = await this.getModelRuntime();
			const model = this.resolveChildModel(modelRuntime, profile.model, hostCtx);
			const thinkingLevel = (profile.thinkingLevel ?? hostCtx.thinkingLevel) as ThinkingLevel | undefined;

			const searchInfo = profile.search ? this.resolveSearchExtensions() : { paths: [], toolNames: [] };

			const effectiveTools = [
				...new Set([
					...profile.tools,
					...searchInfo.toolNames,
					"codemode",
					...MESH_TOOL_NAMES,
				]),
			];

			const workerExtension = this.createWorkerExtension(id);
			const roleBanner = [
				`Your agent id is "${id}" (role: ${profile.role}).`,
				worktree
					? `You are working inside an isolated git worktree at ${worktree.path} on branch ${worktree.branch} (base HEAD ${worktree.baseCommit.slice(0, 8)}). Commit completed changes on this branch so main can merge cleanly.`
					: `You share the workspace directory ${agentCwd} with other agents. Coordinate via agent_send before editing shared files.`,
				profile.systemPrompt,
			]
				.filter(Boolean)
				.join("\n\n");

			const settingsManager = SettingsManager.inMemory(
				{
					codemode: { mode: "only" },
					cacheWarming: "off",
					defaultTools: effectiveTools,
				},
				{ projectTrusted: hostCtx.isProjectTrusted() },
			);

			const resourceLoader = new DefaultResourceLoader({
				cwd: agentCwd,
				agentDir: getAgentDir(),
				settingsManager,
				noExtensions: true,
				noThemes: true,
				noPromptTemplates: true,
				noSkills: true,
				additionalExtensionPaths: searchInfo.paths,
				extensionFactories: [
					createCodemodeExtension({ mode: "only" }),
					workerExtension,
				],
				appendSystemPrompt: [roleBanner],
			});
			await resourceLoader.reload();

			const subSessionDir = path.join(
				this.hostSessionDir ?? path.join(getAgentDir(), "sessions", "multiagent"),
				"subagents",
				this.hostSessionId,
			);
			const sessionManager = SessionManager.create(agentCwd, subSessionDir, {
				parentSession: this.hostSessionFile,
			});

			const created = await createAgentSession({
				cwd: agentCwd,
				agentDir: getAgentDir(),
				modelRuntime,
				model,
				thinkingLevel,
				tools: effectiveTools,
				resourceLoader,
				settingsManager,
				sessionManager,
			});
			session = created.session;
			session.setSessionName(`multiagent:${id}`);
			await session.bindExtensions({});

			const childSession = session;
			const ttlMs =
				options.ttlMinutes !== undefined ? Math.max(0, options.ttlMinutes) * 60_000 : this.hub.config.idleTtlMs;

			let lastStopReason: string | undefined;
			let lastErrorMessage: string | undefined;

			unsubscribe = childSession.subscribe((event: AgentSessionEvent) => {
				this.handleChildEvent(id, childSession, event, {
					setStopState(stopReason, errorMessage) {
						lastStopReason = stopReason;
						lastErrorMessage = errorMessage;
					},
					consumeStopState() {
						const out = { stopReason: lastStopReason, errorMessage: lastErrorMessage };
						lastStopReason = undefined;
						lastErrorMessage = undefined;
						return out;
					},
				});
			});

			const handle: AgentHandle = {
				deliverMail: async (envelope: MailEnvelope, effectiveDelivery: DeliveryMode, triggerTurn: boolean) => {
					const details: MailMessageDetails = {
						envelopeId: envelope.id,
						from: envelope.from,
						to: envelope.to,
						broadcast: envelope.broadcast,
						delivery: envelope.delivery,
						effectiveDelivery,
						replyTo: envelope.replyTo,
						timestamp: envelope.timestamp,
						downgradedReason: envelope.downgradedReason,
					};
					const msg = {
						customType: MAIL_CUSTOM_TYPE,
						content: formatMailForPrompt(envelope),
						display: true,
						details,
					};
					const deliverAs = effectiveDelivery === "inbox" ? "nextTurn" : effectiveDelivery;

					// Keep P2P messaging non-blocking:
					// - Passive inbox writes and queueing into a busy session resolve immediately.
					// - Waking an idle session launches the turn in the background.
					if (!triggerTurn || childSession.isStreaming) {
						await childSession.sendCustomMessage(msg, { deliverAs, triggerTurn });
					} else {
						this.hub.updateStatus(id, "running", { currentActivity: `mail from ${envelope.from}` });
						void childSession.sendCustomMessage(msg, { deliverAs, triggerTurn }).catch((err) => {
							const message = err instanceof Error ? err.message : String(err);
							this.hub.recordActivity(id, "error", message);
							this.hub.updateStatus(id, "error", { lastError: message });
						});
					}
					return "queued";
				},
				abort: async () => {
					await childSession.abort();
				},
				dispose: async () => {
					unsubscribe?.();
					childSession.dispose();
				},
			};

			this.hub.registerAgent({
				id,
				role: profile.role,
				description: profile.description,
				cwd: agentCwd,
				worktree,
				model: childSession.model ? `${childSession.model.provider}/${childSession.model.id}` : undefined,
				thinkingLevel: childSession.thinkingLevel,
				sessionFile: childSession.sessionFile,
				ttlMs,
				handle,
			});

			try {
				this.hostPi.appendEntry(SESSION_EVENT_ENTRY_TYPE, {
					event: "spawn",
					id,
					role: profile.role,
					cwd: agentCwd,
					worktreeBranch: worktree?.branch,
					worktreePath: worktree?.path,
					sessionFile: childSession.sessionFile,
					timestamp: Date.now(),
				});
			} catch {
				// ignore if session cannot append
			}

			let taskDispatched = false;
			if (options.task?.trim()) {
				taskDispatched = true;
				this.hub.updateStatus(id, "running", { currentActivity: "starting task..." });
				void childSession.prompt(options.task.trim()).catch((err) => {
					const message = err instanceof Error ? err.message : String(err);
					this.hub.recordActivity(id, "error", message);
					this.hub.updateStatus(id, "error", { lastError: message });
				});
			} else {
				this.hub.updateStatus(id, "idle");
			}

			return {
				snapshot: this.hub.getSnapshot(id)!,
				evictedId,
				searchEnabled: profile.search,
				searchTools: searchInfo.toolNames,
				taskDispatched,
			};
		} catch (error) {
			unsubscribe?.();
			session?.dispose();
			if (worktree) {
				await this.worktreeManager.cleanupWorktree(worktree, { force: true }).catch(() => {});
			}
			throw error;
		}
	}

	async stopAgent(id: AgentId, options: { forceCleanupWorktree?: boolean } = {}): Promise<StopAgentResult> {
		const res = await this.hub.releaseAgent(id, "manual-stop", options);
		try {
			this.hostPi.appendEntry(SESSION_EVENT_ENTRY_TYPE, {
				event: "release",
				id,
				reason: res.snapshot.releaseReason,
				sessionFile: res.snapshot.sessionFile,
				worktreeRemoved: res.worktreeResult?.removed,
				worktreePreserved: res.worktreeResult?.preserved,
				worktreeBranch: res.snapshot.worktree?.branch,
				timestamp: Date.now(),
			});
		} catch {
			// ignore
		}
		return res;
	}

	async sendMail(
		from: AgentId,
		to: AgentId | AgentId[],
		content: string,
		options: { delivery?: DeliveryMode; replyTo?: string; fromHuman?: boolean } = {},
	) {
		return this.hub.sendMail({
			from,
			to,
			content,
			delivery: options.delivery,
			replyTo: options.replyTo,
			fromHuman: options.fromHuman,
		});
	}

	async waitFor(waiterId: AgentId, options: WaitOptions): Promise<WaitResult> {
		return this.hub.waitFor(waiterId, options);
	}

	async refreshWorktreeStatus(id: AgentId): Promise<void> {
		const snap = this.hub.getSnapshot(id);
		if (!snap?.worktree || snap.worktree.removed) return;
		const inspection = await this.worktreeManager.inspectWorktree(snap.worktree);
		this.hub.updateWorktree(id, {
			dirty: inspection.dirty,
			aheadCommits: inspection.aheadCommits,
			diffStat: inspection.diffStat,
			removed: !inspection.exists,
		});
	}

	private createWorkerExtension(agentId: AgentId): ExtensionFactory {
		return (childPi: ExtensionAPI) => {
			registerMeshTools(childPi, agentId, this);

			let lastTopologySig = "";
			childPi.on("before_agent_start", () => {
				this.hub.markInboxRead(agentId);
				const sig = buildTopologySignature(agentId, this.hub);
				if (sig !== lastTopologySig) {
					lastTopologySig = sig;
					return {
						message: {
							customType: "multiagent:roster",
							content: buildRosterNotice(agentId, this.hub),
							display: false,
						},
					};
				}
				return undefined;
			});
		};
	}

	private handleChildEvent(
		id: AgentId,
		session: AgentSession,
		event: AgentSessionEvent,
		stopTracker: {
			setStopState(stopReason: string | undefined, errorMessage: string | undefined): void;
			consumeStopState(): { stopReason: string | undefined; errorMessage: string | undefined };
		},
	): void {
		const current = this.hub.getSnapshot(id);
		if (!current || current.status === "released") return;

		switch (event.type) {
			case "agent_start": {
				this.hub.markInboxRead(id);
				this.hub.updateStatus(id, "running", { currentActivity: "thinking..." });
				break;
			}
			case "tool_execution_start": {
				const summary = formatToolActivity(event.toolName, event.args);
				this.hub.recordActivity(id, "tool_start", summary);
				// Preserve "waiting" status if agent_wait already transitioned it.
				if (this.hub.getSnapshot(id)?.status !== "waiting") {
					this.hub.updateStatus(id, "tool", { currentActivity: summary });
				}
				break;
			}
			case "tool_execution_end": {
				const dur = event.durationMs !== undefined ? ` (${Math.round(event.durationMs)}ms)` : "";
				this.hub.recordActivity(
					id,
					event.isError ? "error" : "tool_end",
					`${event.toolName}${event.isError ? " failed" : ""}${dur}`,
				);
				if (this.hub.getSnapshot(id)?.status === "tool") {
					this.hub.updateStatus(id, "running", { currentActivity: "thinking..." });
				}
				break;
			}
			case "queue_update": {
				const snap = this.hub.getSnapshot(id);
				if (snap && snap.status !== "released") {
					this.hub.updateStatus(id, snap.status, {
						currentActivity: snap.currentActivity,
						queuedCount: event.steering.length + event.followUp.length,
					});
				}
				break;
			}
			case "compaction_start": {
				this.hub.recordActivity(id, "status", `compacting (${event.reason})`);
				this.hub.updateStatus(id, "compacting", { currentActivity: `compacting (${event.reason})` });
				break;
			}
			case "compaction_end": {
				const snap = this.hub.getSnapshot(id);
				if (snap?.status === "compacting") {
					this.hub.updateStatus(id, "running", { currentActivity: "thinking..." });
				}
				break;
			}
			case "auto_retry_start": {
				const summary = `retry ${event.attempt}/${event.maxAttempts}`;
				this.hub.recordActivity(id, "status", `${summary}: ${event.errorMessage}`);
				this.hub.updateStatus(id, "retrying", { currentActivity: summary });
				break;
			}
			case "message_end": {
				if (event.message.role === "assistant") {
					const msg = event.message as AssistantMessage;
					const text = extractAssistantText(msg);
					if (text) {
						const preview = text.replace(/\s+/g, " ").slice(0, 100);
						this.hub.recordActivity(id, "text", preview, text);
					}

					const ctxUsage = session.getContextUsage();
					const contextPercent = ctxUsage?.percent ?? undefined;

					this.hub.updateUsage(id, {
						delta: {
							turns: 1,
							input: msg.usage.input,
							output: msg.usage.output,
							cacheRead: msg.usage.cacheRead,
							cacheWrite: msg.usage.cacheWrite,
							cost: msg.usage.cost.total,
						},
						...(contextPercent !== undefined ? { contextPercent } : {}),
					});

					try {
						this.hostPi.appendUsage({
							kind: "subagent",
							provider: msg.provider,
							model: msg.model,
							usage: msg.usage,
							note: id,
						});
					} catch {
						// host session may be shutting down
					}

					if (msg.stopReason === "error" || msg.stopReason === "aborted") {
						stopTracker.setStopState(msg.stopReason, msg.errorMessage);
					} else {
						stopTracker.setStopState(msg.stopReason, undefined);
					}
				}
				break;
			}
			case "agent_settled": {
				const { stopReason, errorMessage } = stopTracker.consumeStopState();
				const lastOutput = session.getLastAssistantText();
				if (event.aborted || stopReason === "aborted") {
					this.hub.updateStatus(id, "aborted", { lastOutput });
				} else if (stopReason === "error") {
					this.hub.recordActivity(id, "error", errorMessage ?? "LLM request failed");
					this.hub.updateStatus(id, "error", {
						lastError: errorMessage ?? "LLM request failed",
						lastOutput,
					});
				} else {
					this.hub.updateStatus(id, "idle", { lastOutput });
				}
				void this.refreshWorktreeStatus(id).catch(() => {});
				break;
			}
		}
	}
}
