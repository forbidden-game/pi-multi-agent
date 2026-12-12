import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

function resolvePiCodingAgentDist(): string | undefined {
	const installDir = path.join(os.homedir(), ".pi", "agent", "install");
	const versionFile = path.join(installDir, "current-version");
	if (!fs.existsSync(versionFile)) return undefined;
	const version = fs.readFileSync(versionFile, "utf8").trim();
	const dist = path.join(installDir, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
	return fs.existsSync(dist) ? dist : undefined;
}

const piDistPath = resolvePiCodingAgentDist();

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
});
