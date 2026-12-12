import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

function resolvePiReleasePaths(): { codingAgentDist: string; piAiDist: string } | undefined {
	const installDir = path.join(os.homedir(), ".pi", "agent", "install");
	const versionFile = path.join(installDir, "current-version");
	if (!fs.existsSync(versionFile)) return undefined;
	const version = fs.readFileSync(versionFile, "utf8").trim();
	const nodeModules = path.join(installDir, "releases", version, "node_modules", "@earendil-works");
	const codingAgentDist = path.join(nodeModules, "pi-coding-agent", "dist", "index.js");
	const piAiDist = path.join(nodeModules, "pi-ai", "dist", "index.js");
	if (!fs.existsSync(codingAgentDist) || !fs.existsSync(piAiDist)) return undefined;
	return { codingAgentDist, piAiDist };
}

const piReleasePaths = resolvePiReleasePaths();
const piDistPath = piReleasePaths?.codingAgentDist;

function extractMessageText(message: any): string {
	if (!message) return "";
	const parts: string[] = [];
	if (typeof message.content === "string") {
		parts.push(message.content);
	} else if (Array.isArray(message.content)) {
		for (const block of message.content) {
			if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		}
	}
	if (message.sections && typeof message.sections === "object") {
		for (const val of Object.values(message.sections)) {
			if (typeof val === "string") parts.push(val);
		}
	}
	return parts.join("\n");
}

function extractSystemPrompt(context: any): string {
	const parts: string[] = [];
	if (typeof context?.systemPrompt === "string" && context.systemPrompt) parts.push(context.systemPrompt);
	for (const message of context?.messages ?? []) {
		if (message?.role === "system") parts.push(extractMessageText(message));
	}
	return parts.join("\n");
}

function createMockAssistantStream(
	createAssistantMessageEventStream: () => any,
	model: any,
	content: any[],
	stopReason: "stop" | "toolUse" = "stop",
): any {
	const stream = createAssistantMessageEventStream();
	const message = {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial: { ...message, content: [] } });
		stream.push({ type: "done", reason: stopReason, message });
		stream.end();
	});
	return stream;
}

function createMockModel() {
	return {
		id: "mock-model",
		name: "Mock Model",
		api: "anthropic-messages",
		provider: "mock-provider",
		baseUrl: "http://127.0.0.1:0",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

describe("e2e SDK integration", { skip: !piDistPath ? "pi release not installed locally" : false }, () => {
	it("loads multi-agent extension, spawns codemode worker + scout with worktree, preserves dirty wt, and shuts down cleanly", async () => {
		const pi = await import(pathToFileURL(piDistPath!).href);
		const {
			createAgentSession,
			createCodemodeExtension,
			DefaultResourceLoader,
			getAgentDir,
			SessionManager,
			SettingsManager,
		} = pi;

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-sdk-e2e-"));
		const repoDir = path.join(tmpRoot, "repo");
		fs.mkdirSync(repoDir, { recursive: true });

		const git = (cwd: string, args: string[]) =>
			execFileSync("git", args, {
				cwd,
				encoding: "utf8",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test User",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test User",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
			});

		git(repoDir, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(repoDir, "hello.txt"), "hello\n");
		git(repoDir, ["add", "hello.txt"]);
		git(repoDir, ["commit", "-m", "initial"]);

		const extEntry = path.resolve(import.meta.dirname, "../src/index.ts");
		const webAccessPath = path.join(getAgentDir(), "npm", "node_modules", "pi-web-access", "dist", "index.js");
		const additionalExtensionPaths = [extEntry];
		if (fs.existsSync(webAccessPath)) {
			additionalExtensionPaths.push(webAccessPath);
		}

		let session: any;
		let preservedWtPath: string | undefined;

		try {
			const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only" }, cacheWarming: "off" });
			const resourceLoader = new DefaultResourceLoader({
				cwd: repoDir,
				agentDir: getAgentDir(),
				settingsManager,
				noExtensions: true,
				noThemes: true,
				noPromptTemplates: true,
				noSkills: true,
				additionalExtensionPaths,
				extensionFactories: [createCodemodeExtension({ mode: "only" })],
			});
			await resourceLoader.reload();

			const loaded = resourceLoader.getExtensions();
			assert.equal(loaded.errors.length, 0, `Extension load errors: ${JSON.stringify(loaded.errors)}`);

			const created = await createAgentSession({
				cwd: repoDir,
				agentDir: getAgentDir(),
				resourceLoader,
				settingsManager,
				sessionManager: SessionManager.create(repoDir, path.join(tmpRoot, "sessions")),
			});
			session = created.session;
			await session.bindExtensions({});

			// 1) Verify all 5 tools are registered as model-only & PI_CODEMODE_MAX_WORKERS bumped
			const allTools = session.getAllTools();
			for (const name of ["agent_spawn", "agent_stop", "agent_send", "agent_wait", "agent_list"]) {
				const tool = allTools.find((t: any) => t.name === name);
				assert.ok(tool, `expected tool ${name} to be registered`);
				assert.equal(tool.exposure, "model-only", `expected ${name} to be model-only`);
			}
			assert.ok(Number(process.env.PI_CODEMODE_MAX_WORKERS) >= 8);

			const toolCtx = session.extensionRunner.createToolContext("e2e-1", undefined);
			const spawnTool = session.getToolDefinition("agent_spawn");
			const listTool = session.getToolDefinition("agent_list");
			const sendTool = session.getToolDefinition("agent_send");
			const stopTool = session.getToolDefinition("agent_stop");

			// 2) Spawn worker-clean with worktree -> stop -> clean auto-removed
			const cleanSpawn = await spawnTool.execute(
				"c1",
				{ id: "w-clean", role: "worker", worktree: true },
				undefined,
				undefined,
				toolCtx,
			);
			assert.match(cleanSpawn.content[0].text, /Worktree branch: pi-agent\//);
			const cleanStop = await stopTool.execute("c2", { id: "w-clean" }, undefined, undefined, toolCtx);
			assert.match(cleanStop.content[0].text, /clean-auto-removed/);

			// 3) Spawn worker-dirty with worktree, edit file in worktree, stop -> preserved!
			const dirtySpawn = await spawnTool.execute(
				"c3",
				{ id: "w-dirty", role: "worker", worktree: true },
				undefined,
				undefined,
				toolCtx,
			);
			const cwdMatch = dirtySpawn.content[0].text.match(/^CWD: (.+)$/m);
			assert.ok(cwdMatch?.[1]);
			preservedWtPath = cwdMatch[1].trim();
			fs.writeFileSync(path.join(preservedWtPath, "work.txt"), "uncommitted\n");

			// 4) Spawn scout -> discovers web_search if pi-web-access is installed
			const scoutSpawn = await spawnTool.execute("c4", { id: "scout-1", role: "scout" }, undefined, undefined, toolCtx);
			if (fs.existsSync(webAccessPath)) {
				assert.match(scoutSpawn.content[0].text, /Search tools:.*web_search/);
			}

			// 5) Broadcast silent inbox & verify agent_list reflects both agents
			const broadcastRes = await sendTool.execute(
				"c5",
				{ to: "*", content: "status sync", delivery: "inbox" },
				undefined,
				undefined,
				toolCtx,
			);
			assert.match(broadcastRes.content[0].text, /\[inbox\]/);

			const listRes = await listTool.execute("c6", {}, undefined, undefined, toolCtx);
			assert.match(listRes.content[0].text, /w-dirty \(worker\) \[idle\] \[wt:/);
			assert.match(listRes.content[0].text, /scout-1 \(scout\) \[idle\] \[shared\]/);

			// 6) Verify non-agent @file mention passes through input handler untouched
			const fileMention = await session.extensionRunner.emitInput("@hello.txt explain this", undefined, "interactive");
			assert.equal(fileMention.action, "continue");

			// 7) Stop dirty worker -> worktree preserved; then force clean it up
			const dirtyStop = await stopTool.execute("c7", { id: "w-dirty" }, undefined, undefined, toolCtx);
			assert.match(dirtyStop.content[0].text, /preserved/);
			assert.equal(fs.existsSync(preservedWtPath), true);

			// Clean up our test worktree so we leave ~/.pi/agent/worktrees spotless
			git(repoDir, ["worktree", "remove", "--force", preservedWtPath]);
			const repoWtParent = path.dirname(path.dirname(preservedWtPath));
			fs.rmSync(repoWtParent, { recursive: true, force: true });
			preservedWtPath = undefined;

			// 8) Clean host shutdown releases scout-1
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			session = undefined;
		} finally {
			if (session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
				session.dispose();
			}
			if (preservedWtPath && fs.existsSync(preservedWtPath)) {
				fs.rmSync(path.dirname(path.dirname(preservedWtPath)), { recursive: true, force: true });
			}
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("flushes inbox mail to main at turn_end (during streaming) and immediately (when idle) without dumping stale cards after the next user prompt", async () => {
		const pi = await import(pathToFileURL(piReleasePaths!.codingAgentDist).href);
		const piAi = await import(pathToFileURL(piReleasePaths!.piAiDist).href);
		const {
			createAgentSession,
			createCodemodeExtension,
			DefaultResourceLoader,
			getAgentDir,
			ModelRuntime,
			SessionManager,
			SettingsManager,
		} = pi;

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-inbox-main-"));
		const repoDir = path.join(tmpRoot, "repo");
		fs.mkdirSync(repoDir, { recursive: true });

		const extEntry = path.resolve(import.meta.dirname, "../src/index.ts");
		const mockModel = createMockModel();
		const originalStreamSimple = ModelRuntime.prototype.streamSimple;
		const originalHasConfiguredAuth = ModelRuntime.prototype.hasConfiguredAuth;
		ModelRuntime.prototype.hasConfiguredAuth = function (provider: string) {
			return provider === mockModel.provider || originalHasConfiguredAuth.call(this, provider);
		};

		let resolveMainWaiting!: () => void;
		const mainWaiting = new Promise<void>((resolve) => {
			resolveMainWaiting = resolve;
		});

		let mainTurn = 0;
		let adminTurn = 0;
		const mainRequestTexts: string[][] = [];

		ModelRuntime.prototype.streamSimple = function (model: any, context: any) {
			const sys = extractSystemPrompt(context);
			const agentMatch = sys.match(/Your agent id is "([^"]+)"/);
			const caller = agentMatch ? agentMatch[1] : "main";
			const texts = (context?.messages ?? [])
				.filter((m: any) => m?.role !== "system")
				.map(extractMessageText);

			if (caller === "main") {
				mainTurn++;
				mainRequestTexts.push(texts);
				if (mainTurn === 1) {
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-spawn",
								name: "agent_spawn",
								arguments: { id: "admin", role: "worker", task: "build management ui" },
							},
						],
						"toolUse",
					);
				}
				if (mainTurn === 2) {
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-wait",
								name: "agent_wait",
								arguments: { agentIds: ["admin"], timeoutMs: 5_000 },
							},
						],
						"toolUse",
					);
				}
				return createMockAssistantStream(
					piAi.createAssistantMessageEventStream,
					model,
					[{ type: "text", text: `main reply #${mainTurn}` }],
					"stop",
				);
			}

			if (caller === "admin") {
				adminTurn++;
				if (adminTurn === 1) {
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-inbox-1",
								name: "agent_send",
								arguments: { to: "main", content: "progress-1", delivery: "inbox" },
							},
							{
								type: "toolCall",
								id: "tc-inbox-2",
								name: "agent_send",
								arguments: { to: "main", content: "progress-2", delivery: "inbox" },
							},
							{
								type: "toolCall",
								id: "tc-followup",
								name: "agent_send",
								arguments: { to: "main", content: "done-907454c", delivery: "followUp" },
							},
						],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					void mainWaiting.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "toolUse", message });
						stream.end();
					});
					return stream;
				}
				if (adminTurn === 3) {
					// Triggered later while main is idle: send a silent inbox note to main.
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-idle-inbox",
								name: "agent_send",
								arguments: { to: "main", content: "idle-note-from-admin", delivery: "inbox" },
							},
						],
						"toolUse",
					);
				}
				return createMockAssistantStream(
					piAi.createAssistantMessageEventStream,
					model,
					[{ type: "text", text: `admin done #${adminTurn}` }],
					"stop",
				);
			}

			throw new Error(`Unexpected mock caller: ${caller}`);
		};

		let session: any;
		try {
			const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only" }, cacheWarming: "off" });
			const resourceLoader = new DefaultResourceLoader({
				cwd: repoDir,
				agentDir: getAgentDir(),
				settingsManager,
				noExtensions: true,
				noThemes: true,
				noPromptTemplates: true,
				noSkills: true,
				additionalExtensionPaths: [extEntry],
				extensionFactories: [createCodemodeExtension({ mode: "only" })],
			});
			await resourceLoader.reload();

			const created = await createAgentSession({
				cwd: repoDir,
				agentDir: getAgentDir(),
				model: mockModel,
				resourceLoader,
				settingsManager,
				sessionManager: SessionManager.create(repoDir, path.join(tmpRoot, "sessions")),
			});
			session = created.session;
			await session.bindExtensions({});

			const renderedCustomMail: string[] = [];
			session.subscribe((event: any) => {
				if (event.type === "tool_execution_start" && event.toolName === "agent_wait") {
					resolveMainWaiting();
				}
				if (event.type === "message_start" && event.message?.role === "custom" && event.message?.customType === "multiagent:mail") {
					renderedCustomMail.push(extractMessageText(event.message));
				}
			});

			// 1) Run 1: main spawns admin and waits while admin sends two inbox updates + one followUp.
			await session.prompt("coordinate admin");

			// Both inbox cards AND the followUp must have already rendered during Run 1.
			assert.ok(renderedCustomMail.some((t) => t.includes("progress-1")), "progress-1 should render during Run 1");
			assert.ok(renderedCustomMail.some((t) => t.includes("progress-2")), "progress-2 should render during Run 1");
			assert.ok(renderedCustomMail.some((t) => t.includes("done-907454c")), "followUp should render during Run 1");

			// Turn 3 (right after agent_wait's turn_end flush) must already see progress-1, progress-2,
			// AND done-907454c together — with no extra ghost followUp turn after Turn 3!
			assert.equal(mainRequestTexts.length, 3, "Turn 3 should absorb inbox + followUp without extra replay turns");
			assert.ok(mainRequestTexts[2]!.some((t) => t.includes("progress-1")));
			assert.ok(mainRequestTexts[2]!.some((t) => t.includes("progress-2")));
			assert.ok(mainRequestTexts[2]!.some((t) => t.includes("done-907454c")));

			// 2) Run 2: user sends an unrelated follow-up prompt. No stale inbox mail may dump after it.
			const renderedBeforeRun2 = renderedCustomMail.length;
			await session.prompt("use opencode go instead");
			assert.deepEqual(
				renderedCustomMail.slice(renderedBeforeRun2),
				[],
				"no stale inbox cards should emit on the next user prompt",
			);
			const run2Messages = mainRequestTexts.at(-1)!;
			const run2UserIdx = run2Messages.indexOf("use opencode go instead");
			assert.ok(run2UserIdx >= 0, "Run 2 should include the new user prompt");
			assert.deepEqual(
				run2Messages.slice(run2UserIdx + 1).filter((t) => t.includes("[Agent Mail")),
				[],
				"no stale agent mail should appear after the new user prompt",
			);

			// Unread mail for main was cleared when the LLM saw progress-1/progress-2 in context.
			const toolCtx = session.extensionRunner.createToolContext("e2e-inbox", undefined);
			const listTool = session.getToolDefinition("agent_list");
			const sendTool = session.getToolDefinition("agent_send");
			const waitTool = session.getToolDefinition("agent_wait");
			const listAfterRun2 = await listTool.execute("l1", {}, undefined, undefined, toolCtx);
			assert.doesNotMatch(listAfterRun2.content[0].text, /Unread mail for main/);

			// 3) Idle main receives an inbox message from admin: renders & persists immediately without waking main.
			const mainTurnsBeforeIdleMail = mainTurn;
			const renderedBeforeIdleMail = renderedCustomMail.length;
			// Wake admin with a normal delegated followUp while main itself stays idle.
			await sendTool.execute(
				"s-wake-admin",
				{ to: "admin", content: "send an idle status note", delivery: "followUp" },
				undefined,
				undefined,
				toolCtx,
			);
			await waitTool.execute("w1", { agentIds: ["admin"], timeoutMs: 5_000 }, undefined, undefined, toolCtx);

			assert.equal(mainTurn, mainTurnsBeforeIdleMail, "inbox mail must not wake idle main");
			assert.equal(session.isStreaming, false);
			assert.equal(
				renderedCustomMail.slice(renderedBeforeIdleMail).some((t) => t.includes("idle-note-from-admin")),
				true,
				"idle inbox card should render immediately",
			);
			assert.ok(
				session.sessionManager.getBranch().some(
					(e: any) => e.type === "custom_message" && e.customType === "multiagent:mail" && String(e.content).includes("idle-note-from-admin"),
				),
				"idle inbox message should be persisted to session immediately",
			);

			// 4) Run 3: next user prompt sees idle-note-from-admin BEFORE the user's message, and clears unread.
			const renderedBeforeRun3 = renderedCustomMail.length;
			await session.prompt("next user question");
			assert.deepEqual(renderedCustomMail.slice(renderedBeforeRun3), []);
			const run3Messages = mainRequestTexts.at(-1)!;
			const idleNoteIdx = run3Messages.findIndex((t) => t.includes("idle-note-from-admin"));
			const userQuestionIdx = run3Messages.findIndex((t) => t === "next user question");
			assert.ok(idleNoteIdx >= 0 && userQuestionIdx > idleNoteIdx, "idle inbox mail must precede the next user prompt");

			const listAfterRun3 = await listTool.execute("l2", {}, undefined, undefined, toolCtx);
			assert.doesNotMatch(listAfterRun3.content[0].text, /Unread mail for main/);

			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			session = undefined;
		} finally {
			ModelRuntime.prototype.streamSimple = originalStreamSimple;
			ModelRuntime.prototype.hasConfiguredAuth = originalHasConfiguredAuth;
			if (session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
				session.dispose();
			}
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("delivers inbox mail to subagents immediately when idle and mid-run at turn_end without leaving stale unread count", async () => {
		const pi = await import(pathToFileURL(piReleasePaths!.codingAgentDist).href);
		const piAi = await import(pathToFileURL(piReleasePaths!.piAiDist).href);
		const {
			createAgentSession,
			createCodemodeExtension,
			DefaultResourceLoader,
			getAgentDir,
			ModelRuntime,
			SessionManager,
			SettingsManager,
		} = pi;

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-inbox-worker-"));
		const repoDir = path.join(tmpRoot, "repo");
		fs.mkdirSync(repoDir, { recursive: true });

		const extEntry = path.resolve(import.meta.dirname, "../src/index.ts");
		const mockModel = createMockModel();
		const originalStreamSimple = ModelRuntime.prototype.streamSimple;
		const originalHasConfiguredAuth = ModelRuntime.prototype.hasConfiguredAuth;
		ModelRuntime.prototype.hasConfiguredAuth = function (provider: string) {
			return provider === mockModel.provider || originalHasConfiguredAuth.call(this, provider);
		};

		let workerTurn = 0;
		const workerRequestTexts: string[][] = [];
		let sendMidRunInbox!: () => Promise<void>;

		ModelRuntime.prototype.streamSimple = function (model: any, context: any) {
			const sys = extractSystemPrompt(context);
			const agentMatch = sys.match(/Your agent id is "([^"]+)"/);
			const caller = agentMatch ? agentMatch[1] : "main";
			if (caller !== "w1") {
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "ok" }]);
			}

			workerTurn++;
			workerRequestTexts.push(
				(context?.messages ?? [])
					.filter((m: any) => m?.role !== "system")
					.map(extractMessageText),
			);
			if (workerTurn === 1) {
				const stream = piAi.createAssistantMessageEventStream();
				const message = {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc-w1-list",
							name: "agent_list",
							arguments: {},
						},
					],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
				// Deliver a mid-run inbox message to w1 while w1 is streaming Turn 1.
				void sendMidRunInbox().then(() => {
					stream.push({ type: "start", partial: { ...message, content: [] } });
					stream.push({ type: "done", reason: "toolUse", message });
					stream.end();
				});
				return stream;
			}

			return createMockAssistantStream(
				piAi.createAssistantMessageEventStream,
				model,
				[{ type: "text", text: "worker finished" }],
				"stop",
			);
		};

		let session: any;
		try {
			const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only" }, cacheWarming: "off" });
			const resourceLoader = new DefaultResourceLoader({
				cwd: repoDir,
				agentDir: getAgentDir(),
				settingsManager,
				noExtensions: true,
				noThemes: true,
				noPromptTemplates: true,
				noSkills: true,
				additionalExtensionPaths: [extEntry],
				extensionFactories: [createCodemodeExtension({ mode: "only" })],
			});
			await resourceLoader.reload();

			const created = await createAgentSession({
				cwd: repoDir,
				agentDir: getAgentDir(),
				model: mockModel,
				resourceLoader,
				settingsManager,
				sessionManager: SessionManager.create(repoDir, path.join(tmpRoot, "sessions")),
			});
			session = created.session;
			await session.bindExtensions({});

			const toolCtx = session.extensionRunner.createToolContext("e2e-worker-inbox", undefined);
			const spawnTool = session.getToolDefinition("agent_spawn");
			const sendTool = session.getToolDefinition("agent_send");
			const waitTool = session.getToolDefinition("agent_wait");
			const listTool = session.getToolDefinition("agent_list");

			sendMidRunInbox = async () => {
				await sendTool.execute(
					"s-mid",
					{ to: "w1", content: "mid-run-sync", delivery: "inbox" },
					undefined,
					undefined,
					toolCtx,
				);
			};

			// 1) Spawn idle worker and send it an inbox message: must persist immediately without waking it.
			const spawnRes = await spawnTool.execute("sp1", { id: "w1", role: "worker" }, undefined, undefined, toolCtx);
			const logMatch = spawnRes.content[0].text.match(/^Session log: (.+)$/m);
			assert.ok(logMatch?.[1]);
			const workerLogPath = logMatch[1].trim();

			await sendTool.execute("s-idle", { to: "w1", content: "idle-sync", delivery: "inbox" }, undefined, undefined, toolCtx);
			assert.equal(workerTurn, 0, "inbox mail must not wake an idle subagent");
			const listWhileIdle = await listTool.execute("l-w1-idle", {}, undefined, undefined, toolCtx);
			assert.match(listWhileIdle.content[0].text, /w1 \(worker\) \[idle\].*unread:1/);

			// 2) Wake w1 with followUp: Turn 1 sees idle-sync before start-work; mid-run-sync arrives during Turn 1
			//    and must be visible to Turn 2 in the same run, with unread cleared once w1 settles.
			await sendTool.execute("s-wake", { to: "w1", content: "start-work", delivery: "followUp" }, undefined, undefined, toolCtx);
			await waitTool.execute("w-done", { agentIds: ["w1"], timeoutMs: 5_000 }, undefined, undefined, toolCtx);

			assert.equal(workerTurn, 2);
			const turn1IdleIdx = workerRequestTexts[0]!.findIndex((t) => t.includes("idle-sync"));
			const turn1WakeIdx = workerRequestTexts[0]!.findIndex((t) => t.includes("start-work"));
			assert.ok(turn1IdleIdx >= 0 && turn1WakeIdx > turn1IdleIdx, "idle-sync must precede start-work");
			assert.ok(
				workerRequestTexts[1]!.some((t) => t.includes("mid-run-sync")),
				"mid-run inbox mail must be visible on the next turn of the active run",
			);

			const listRes = await listTool.execute("l-w1", {}, undefined, undefined, toolCtx);
			assert.match(listRes.content[0].text, /w1 \(worker\) \[idle\]/);
			assert.doesNotMatch(listRes.content[0].text, /w1 .*unread:/);
			assert.equal(fs.existsSync(workerLogPath), true);
			const workerLog = fs.readFileSync(workerLogPath, "utf8");
			assert.match(workerLog, /idle-sync/);
			assert.match(workerLog, /mid-run-sync/);

			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			session = undefined;
		} finally {
			ModelRuntime.prototype.streamSimple = originalStreamSimple;
			ModelRuntime.prototype.hasConfiguredAuth = originalHasConfiguredAuth;
			if (session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
				session.dispose();
			}
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("delivers mid-run followUp mail on the next turn without run-end ghost replays, and coalesces late-turn followUps into one continuation while keeping late inbox silent", async () => {
		const pi = await import(pathToFileURL(piReleasePaths!.codingAgentDist).href);
		const piAi = await import(pathToFileURL(piReleasePaths!.piAiDist).href);
		const {
			createAgentSession,
			createCodemodeExtension,
			DefaultResourceLoader,
			getAgentDir,
			ModelRuntime,
			SessionManager,
			SettingsManager,
		} = pi;

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-followup-replay-"));
		const repoDir = path.join(tmpRoot, "repo");
		fs.mkdirSync(repoDir, { recursive: true });

		const extEntry = path.resolve(import.meta.dirname, "../src/index.ts");
		const mockModel = createMockModel();
		const originalStreamSimple = ModelRuntime.prototype.streamSimple;
		const originalHasConfiguredAuth = ModelRuntime.prototype.hasConfiguredAuth;
		ModelRuntime.prototype.hasConfiguredAuth = function (provider: string) {
			return provider === mockModel.provider || originalHasConfiguredAuth.call(this, provider);
		};

		let resolveMainWaiting!: () => void;
		const mainWaiting = new Promise<void>((resolve) => {
			resolveMainWaiting = resolve;
		});
		let resolveLateFollowUpsSent!: () => void;
		let lateFollowUpsSent = new Promise<void>((resolve) => {
			resolveLateFollowUpsSent = resolve;
		});
		let resolveLateInboxSent!: () => void;
		let lateInboxSent = new Promise<void>((resolve) => {
			resolveLateInboxSent = resolve;
		});
		let onLateFollowUpMainTurn!: () => void;
		let onLateInboxMainTurn!: () => void;

		let mainTurn = 0;
		let membersTurn = 0;
		let budgetTurn = 0;
		let notifierTurn = 0;
		const mainRequestTexts: string[][] = [];

		ModelRuntime.prototype.streamSimple = function (model: any, context: any) {
			const sys = extractSystemPrompt(context);
			const agentMatch = sys.match(/Your agent id is "([^"]+)"/);
			const caller = agentMatch ? agentMatch[1] : "main";
			const texts = (context?.messages ?? [])
				.filter((m: any) => m?.role !== "system")
				.map(extractMessageText);

			if (caller === "main") {
				mainTurn++;
				mainRequestTexts.push(texts);
				if (mainTurn === 1) {
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-sp-m",
								name: "agent_spawn",
								arguments: { id: "members", role: "worker", task: "members work" },
							},
							{
								type: "toolCall",
								id: "tc-sp-b",
								name: "agent_spawn",
								arguments: { id: "budget", role: "worker", task: "budget work" },
							},
						],
						"toolUse",
					);
				}
				if (mainTurn === 2) {
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-wait-both",
								name: "agent_wait",
								arguments: { agentIds: ["members", "budget"], timeoutMs: 5_000 },
							},
						],
						"toolUse",
					);
				}
				if (mainTurn === 3) {
					// Simulate main stopping both workers and doing one more wrap-up turn before final summary.
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{ type: "toolCall", id: "tc-stop-m", name: "agent_stop", arguments: { id: "members" } },
							{ type: "toolCall", id: "tc-stop-b", name: "agent_stop", arguments: { id: "budget" } },
						],
						"toolUse",
					);
				}
				if (mainTurn === 4) {
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[{ type: "text", text: "0.6.0 complete" }],
						"stop",
					);
				}
				if (mainTurn === 5) {
					// Run 2 Turn 1 (no tool calls): while streaming this response, notifier sends TWO late followUps.
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [{ type: "text", text: "draft summary before late followUps" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					onLateFollowUpMainTurn();
					void lateFollowUpsSent.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "stop", message });
						stream.end();
					});
					return stream;
				}
				if (mainTurn === 7) {
					// Run 3 Turn 1 (no tool calls): while streaming, notifier sends a late INBOX only.
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [{ type: "text", text: "summary during late inbox" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					onLateInboxMainTurn();
					void lateInboxSent.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "stop", message });
						stream.end();
					});
					return stream;
				}
				return createMockAssistantStream(
					piAi.createAssistantMessageEventStream,
					model,
					[{ type: "text", text: `main reply #${mainTurn}` }],
					"stop",
				);
			}

			if (caller === "members") {
				membersTurn++;
				if (membersTurn === 1) {
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-m-1",
								name: "agent_send",
								arguments: { to: "main", content: "members-confirm-403", delivery: "followUp" },
							},
							{
								type: "toolCall",
								id: "tc-m-2",
								name: "agent_send",
								arguments: { to: "main", content: "members-commit-f3c5", delivery: "followUp" },
							},
						],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					void mainWaiting.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "toolUse", message });
						stream.end();
					});
					return stream;
				}
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "members done" }]);
			}

			if (caller === "budget") {
				budgetTurn++;
				if (budgetTurn === 1) {
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-b-1",
								name: "agent_send",
								arguments: { to: "main", content: "budget-commit-b09a", delivery: "followUp" },
							},
						],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					void mainWaiting.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "toolUse", message });
						stream.end();
					});
					return stream;
				}
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "budget done" }]);
			}

			if (caller === "notifier") {
				notifierTurn++;
				if (notifierTurn === 1) {
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-late-1",
								name: "agent_send",
								arguments: { to: "main", content: "late-followup-1", delivery: "followUp" },
							},
							{
								type: "toolCall",
								id: "tc-late-2",
								name: "agent_send",
								arguments: { to: "main", content: "late-followup-2", delivery: "followUp" },
							},
						],
						"toolUse",
					);
				}
				if (notifierTurn === 2) {
					resolveLateFollowUpsSent();
					return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "sent late followUps" }]);
				}
				if (notifierTurn === 3) {
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-late-inbox",
								name: "agent_send",
								arguments: { to: "main", content: "late-inbox-fyi", delivery: "inbox" },
							},
						],
						"toolUse",
					);
				}
				resolveLateInboxSent();
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "sent late inbox" }]);
			}

			throw new Error(`Unexpected mock caller: ${caller}`);
		};

		let session: any;
		try {
			const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only" }, cacheWarming: "off" });
			const resourceLoader = new DefaultResourceLoader({
				cwd: repoDir,
				agentDir: getAgentDir(),
				settingsManager,
				noExtensions: true,
				noThemes: true,
				noPromptTemplates: true,
				noSkills: true,
				additionalExtensionPaths: [extEntry],
				extensionFactories: [createCodemodeExtension({ mode: "only" })],
			});
			await resourceLoader.reload();

			const created = await createAgentSession({
				cwd: repoDir,
				agentDir: getAgentDir(),
				model: mockModel,
				resourceLoader,
				settingsManager,
				sessionManager: SessionManager.create(repoDir, path.join(tmpRoot, "sessions")),
			});
			session = created.session;
			await session.bindExtensions({});

			const renderedCustomMail: string[] = [];
			session.subscribe((event: any) => {
				if (event.type === "tool_execution_start" && event.toolName === "agent_wait") {
					resolveMainWaiting();
				}
				if (event.type === "message_start" && event.message?.role === "custom" && event.message?.customType === "multiagent:mail") {
					renderedCustomMail.push(extractMessageText(event.message));
				}
			});

			// 1) Run 1: three followUps arrive mid-run while main works; Turn 3 sees all three immediately,
			//    stops both workers, Turn 4 summarizes, and the run settles cleanly with ZERO ghost replays.
			await session.prompt("ship 0.6.0");
			assert.equal(mainTurn, 4, "no ghost followUp replay turns should fire after main's final summary");
			const turn3Texts = mainRequestTexts[2]!;
			assert.ok(turn3Texts.some((t) => t.includes("members-confirm-403")));
			assert.ok(turn3Texts.some((t) => t.includes("members-commit-f3c5")));
			assert.ok(turn3Texts.some((t) => t.includes("budget-commit-b09a")));

			// Spawn an idle notifier worker for late-turn boundary tests.
			const toolCtx = session.extensionRunner.createToolContext("e2e-late", undefined);
			const spawnTool = session.getToolDefinition("agent_spawn");
			const sendTool = session.getToolDefinition("agent_send");
			const waitTool = session.getToolDefinition("agent_wait");
			await spawnTool.execute("sp-noti", { id: "notifier", role: "worker" }, undefined, undefined, toolCtx);

			onLateFollowUpMainTurn = () => {
				void sendTool.execute(
					"wake-noti-1",
					{ to: "notifier", content: "send two late followUps", delivery: "followUp" },
					undefined,
					undefined,
					toolCtx,
				);
			};
			onLateInboxMainTurn = () => {
				void sendTool.execute(
					"wake-noti-2",
					{ to: "notifier", content: "send late inbox only", delivery: "followUp" },
					undefined,
					undefined,
					toolCtx,
				);
			};

			// 2) Run 2: two followUps arrive during main's final text-only turn -> turn_end coalesces both
			//    into ONE single continuation turn (Turn 6), not two separate one-at-a-time replies!
			await session.prompt("final turn with late followUps");
			await waitTool.execute("wait-noti-1", { agentIds: ["notifier"], timeoutMs: 5_000 }, undefined, undefined, toolCtx);
			assert.equal(mainTurn, 6, "two late followUps must coalesce into a single continuation turn");
			const turn6Texts = mainRequestTexts[5]!;
			assert.ok(turn6Texts.some((t) => t.includes("late-followup-1")));
			assert.ok(turn6Texts.some((t) => t.includes("late-followup-2")));

			// 3) Run 3: a pure inbox arrives during main's final text-only turn -> flushed & rendered
			//    immediately at turn_end, but MUST NOT trigger a continuation turn!
			const renderedBeforeRun3 = renderedCustomMail.length;
			await session.prompt("final turn with late inbox");
			await waitTool.execute("wait-noti-2", { agentIds: ["notifier"], timeoutMs: 5_000 }, undefined, undefined, toolCtx);
			assert.equal(mainTurn, 7, "late inbox mail must not trigger an extra continuation turn");
			assert.ok(
				renderedCustomMail.slice(renderedBeforeRun3).some((t) => t.includes("late-inbox-fyi")),
				"late inbox card should still render at turn_end",
			);

			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			session = undefined;
		} finally {
			ModelRuntime.prototype.streamSimple = originalStreamSimple;
			ModelRuntime.prototype.hasConfiguredAuth = originalHasConfiguredAuth;
			if (session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
				session.dispose();
			}
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("delivers peer-to-peer followUps mid-run to subagents without zombie re-wakes", async () => {
		const pi = await import(pathToFileURL(piReleasePaths!.codingAgentDist).href);
		const piAi = await import(pathToFileURL(piReleasePaths!.piAiDist).href);
		const {
			createAgentSession,
			createCodemodeExtension,
			DefaultResourceLoader,
			getAgentDir,
			ModelRuntime,
			SessionManager,
			SettingsManager,
		} = pi;

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-p2p-midrun-"));
		const repoDir = path.join(tmpRoot, "repo");
		fs.mkdirSync(repoDir, { recursive: true });

		const extEntry = path.resolve(import.meta.dirname, "../src/index.ts");
		const mockModel = createMockModel();
		const originalStreamSimple = ModelRuntime.prototype.streamSimple;
		const originalHasConfiguredAuth = ModelRuntime.prototype.hasConfiguredAuth;
		ModelRuntime.prototype.hasConfiguredAuth = function (provider: string) {
			return provider === mockModel.provider || originalHasConfiguredAuth.call(this, provider);
		};

		let resolveAStarted!: () => void;
		const aStarted = new Promise<void>((resolve) => {
			resolveAStarted = resolve;
		});
		let resolveBAsked!: () => void;
		const bAsked = new Promise<void>((resolve) => {
			resolveBAsked = resolve;
		});

		let aTurn = 0;
		let bTurn = 0;
		const aRequestTexts: string[][] = [];
		const bRequestTexts: string[][] = [];

		ModelRuntime.prototype.streamSimple = function (model: any, context: any) {
			const sys = extractSystemPrompt(context);
			const agentMatch = sys.match(/Your agent id is "([^"]+)"/);
			const caller = agentMatch ? agentMatch[1] : "main";
			const texts = (context?.messages ?? [])
				.filter((m: any) => m?.role !== "system")
				.map(extractMessageText);

			if (caller === "worker-a") {
				aTurn++;
				aRequestTexts.push(texts);
				if (aTurn === 1) {
					// Signal worker-b to send a followUp while worker-a is mid-run in Turn 1.
					resolveAStarted();
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-a-list", name: "agent_list", arguments: {} }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					void bAsked.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "toolUse", message });
						stream.end();
					});
					return stream;
				}
				if (aTurn === 2) {
					// Turn 2 must already see worker-b's question and answer once without later replay.
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: "tc-a-reply",
								name: "agent_send",
								arguments: { to: "worker-b", content: "yes-use-books-paused", delivery: "followUp" },
							},
						],
						"toolUse",
					);
				}
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "worker-a done" }]);
			}

			if (caller === "worker-b") {
				bTurn++;
				bRequestTexts.push(texts);
				if (bTurn === 1) {
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-b-ask",
								name: "agent_send",
								arguments: { to: "worker-a", content: "do-we-add-books-paused?", delivery: "followUp" },
							},
						],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					void aStarted.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "toolUse", message });
						stream.end();
					});
					return stream;
				}
				if (bTurn === 2) {
					resolveBAsked();
					return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "worker-b waiting" }]);
				}
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "worker-b got answer" }]);
			}

			return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "ok" }]);
		};

		let session: any;
		try {
			const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only" }, cacheWarming: "off" });
			const resourceLoader = new DefaultResourceLoader({
				cwd: repoDir,
				agentDir: getAgentDir(),
				settingsManager,
				noExtensions: true,
				noThemes: true,
				noPromptTemplates: true,
				noSkills: true,
				additionalExtensionPaths: [extEntry],
				extensionFactories: [createCodemodeExtension({ mode: "only" })],
			});
			await resourceLoader.reload();

			const created = await createAgentSession({
				cwd: repoDir,
				agentDir: getAgentDir(),
				model: mockModel,
				resourceLoader,
				settingsManager,
				sessionManager: SessionManager.create(repoDir, path.join(tmpRoot, "sessions")),
			});
			session = created.session;
			await session.bindExtensions({});

			const toolCtx = session.extensionRunner.createToolContext("e2e-p2p", undefined);
			const spawnTool = session.getToolDefinition("agent_spawn");
			const waitTool = session.getToolDefinition("agent_wait");

			await spawnTool.execute("sp-a", { id: "worker-a", role: "worker", task: "do task A" }, undefined, undefined, toolCtx);
			await spawnTool.execute("sp-b", { id: "worker-b", role: "worker", task: "ask worker-a" }, undefined, undefined, toolCtx);
			await waitTool.execute("w-ab", { agentIds: ["worker-a", "worker-b"], timeoutMs: 5_000 }, undefined, undefined, toolCtx);

			// worker-a sees worker-b's question immediately on Turn 2 and finishes in 3 turns (no ghost replay turn 4).
			assert.equal(aTurn, 3, "worker-a must not replay worker-b's question after finishing");
			assert.ok(aRequestTexts[1]!.some((t) => t.includes("do-we-add-books-paused?")));

			// worker-b receives worker-a's answer once (no duplicate zombie re-wake).
			assert.equal(bTurn, 3, "worker-b should only process the answer once");
			assert.ok(bRequestTexts[2]!.some((t) => t.includes("yes-use-books-paused")));

			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			session = undefined;
		} finally {
			ModelRuntime.prototype.streamSimple = originalStreamSimple;
			ModelRuntime.prototype.hasConfiguredAuth = originalHasConfiguredAuth;
			if (session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
				session.dispose();
			}
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("activates wake hops when mid-run buffered followUps reach context so the auto-hop storm guard still trips", async () => {
		const pi = await import(pathToFileURL(piReleasePaths!.codingAgentDist).href);
		const piAi = await import(pathToFileURL(piReleasePaths!.piAiDist).href);
		const {
			createAgentSession,
			createCodemodeExtension,
			DefaultResourceLoader,
			getAgentDir,
			ModelRuntime,
			SessionManager,
			SettingsManager,
		} = pi;

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-hop-midrun-"));
		const repoDir = path.join(tmpRoot, "repo");
		fs.mkdirSync(repoDir, { recursive: true });

		const extEntry = path.resolve(import.meta.dirname, "../src/index.ts");
		const mockModel = createMockModel();
		const originalStreamSimple = ModelRuntime.prototype.streamSimple;
		const originalHasConfiguredAuth = ModelRuntime.prototype.hasConfiguredAuth;
		ModelRuntime.prototype.hasConfiguredAuth = function (provider: string) {
			return provider === mockModel.provider || originalHasConfiguredAuth.call(this, provider);
		};

		let resolvePongStarted!: () => void;
		const pongStarted = new Promise<void>((resolve) => {
			resolvePongStarted = resolve;
		});
		let resolveFirstPingSent!: () => void;
		const firstPingSent = new Promise<void>((resolve) => {
			resolveFirstPingSent = resolve;
		});

		let pingSentCount = 0;
		let pongSentCount = 0;
		let pongFirstTurn = true;
		let downgradeObserved = false;

		ModelRuntime.prototype.streamSimple = function (model: any, context: any) {
			const sys = extractSystemPrompt(context);
			const agentMatch = sys.match(/Your agent id is "([^"]+)"/);
			const caller = agentMatch ? agentMatch[1] : "main";
			const nonSystem = (context?.messages ?? []).filter((m: any) => m?.role !== "system");
			const lastMsg = nonSystem.at(-1);
			const lastText = extractMessageText(lastMsg);

			if (lastText.includes("downgraded to inbox")) {
				downgradeObserved = true;
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "stopped by guard" }]);
			}

			if (caller === "pong" && pongFirstTurn) {
				pongFirstTurn = false;
				resolvePongStarted();
				const stream = piAi.createAssistantMessageEventStream();
				const message = {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-pong-init", name: "agent_list", arguments: {} }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
				// Wait for ping's hop-1 followUp to arrive while pong is actively streaming Turn 1.
				void firstPingSent.then(() => {
					stream.push({ type: "start", partial: { ...message, content: [] } });
					stream.push({ type: "done", reason: "toolUse", message });
					stream.end();
				});
				return stream;
			}

			if (caller === "ping") {
				if (lastMsg?.role === "toolResult") {
					if (pingSentCount === 1) resolveFirstPingSent();
					return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "ping sent" }]);
				}
				if (pingSentCount === 0) {
					pingSentCount++;
					const stream = piAi.createAssistantMessageEventStream();
					const message = {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-ping-1",
								name: "agent_send",
								arguments: { to: "pong", content: "ping-1", delivery: "followUp" },
							},
						],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					void pongStarted.then(() => {
						stream.push({ type: "start", partial: { ...message, content: [] } });
						stream.push({ type: "done", reason: "toolUse", message });
						stream.end();
					});
					return stream;
				}
				if (pingSentCount < 5) {
					pingSentCount++;
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: `tc-ping-${pingSentCount}`,
								name: "agent_send",
								arguments: { to: "pong", content: `ping-${pingSentCount}`, delivery: "followUp" },
							},
						],
						"toolUse",
					);
				}
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "ping cap" }]);
			}

			if (caller === "pong") {
				if (lastMsg?.role === "toolResult" && !lastText.includes("Active subagents:")) {
					return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "pong sent" }]);
				}
				if (pongSentCount < 5) {
					pongSentCount++;
					return createMockAssistantStream(
						piAi.createAssistantMessageEventStream,
						model,
						[
							{
								type: "toolCall",
								id: `tc-pong-${pongSentCount}`,
								name: "agent_send",
								arguments: { to: "ping", content: `pong-${pongSentCount}`, delivery: "followUp" },
							},
						],
						"toolUse",
					);
				}
				return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "pong cap" }]);
			}

			return createMockAssistantStream(piAi.createAssistantMessageEventStream, model, [{ type: "text", text: "ok" }]);
		};

		let session: any;
		try {
			const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only" }, cacheWarming: "off" });
			const resourceLoader = new DefaultResourceLoader({
				cwd: repoDir,
				agentDir: getAgentDir(),
				settingsManager,
				noExtensions: true,
				noThemes: true,
				noPromptTemplates: true,
				noSkills: true,
				additionalExtensionPaths: [extEntry],
				extensionFactories: [createCodemodeExtension({ mode: "only" })],
			});
			await resourceLoader.reload();

			const created = await createAgentSession({
				cwd: repoDir,
				agentDir: getAgentDir(),
				model: mockModel,
				resourceLoader,
				settingsManager,
				sessionManager: SessionManager.create(repoDir, path.join(tmpRoot, "sessions")),
			});
			session = created.session;
			await session.bindExtensions({});

			const toolCtx = session.extensionRunner.createToolContext("e2e-hop-midrun", undefined);
			const spawnTool = session.getToolDefinition("agent_spawn");
			const waitTool = session.getToolDefinition("agent_wait");

			await spawnTool.execute("sp-pong", { id: "pong", role: "worker", task: "stay busy first" }, undefined, undefined, toolCtx);
			await spawnTool.execute("sp-ping", { id: "ping", role: "worker", task: "start ping pong" }, undefined, undefined, toolCtx);
			await waitTool.execute("w-pp", { agentIds: ["ping", "pong"], timeoutMs: 5_000 }, undefined, undefined, toolCtx);

			assert.equal(downgradeObserved, true, "auto-hop limit must trip at hop 7 even when hop 1 arrived mid-run");
			assert.equal(pingSentCount + pongSentCount, 7, "exactly 6 auto-wakes + 1 downgraded send");

			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			session = undefined;
		} finally {
			ModelRuntime.prototype.streamSimple = originalStreamSimple;
			ModelRuntime.prototype.hasConfiguredAuth = originalHasConfiguredAuth;
			if (session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
				session.dispose();
			}
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
