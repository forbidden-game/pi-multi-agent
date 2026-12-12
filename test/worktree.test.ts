import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { WorktreeManager } from "../src/worktree.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

function createTempRepo(): { root: string; repoDir: string; worktreesDir: string } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-wt-test-"));
	const repoDir = path.join(root, "repo");
	const worktreesDir = path.join(root, "managed-worktrees");
	fs.mkdirSync(repoDir, { recursive: true });
	git(repoDir, ["init", "-b", "main"]);
	fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
	git(repoDir, ["add", "README.md"]);
	git(repoDir, ["commit", "-m", "initial commit"]);
	return { root, repoDir, worktreesDir };
}

describe("WorktreeManager", () => {
	it("creates an external worktree strictly from HEAD even when main repo is dirty, and auto-cleans if untouched", async () => {
		const { root, repoDir, worktreesDir } = createTempRepo();
		try {
			// Dirty the main working tree to confirm worktree is strictly from HEAD.
			fs.writeFileSync(path.join(repoDir, "README.md"), "dirty uncommitted change\n");
			fs.writeFileSync(path.join(repoDir, "untracked.txt"), "untracked\n");

			const mgr = new WorktreeManager({ baseDir: worktreesDir });
			const info = await mgr.createWorktree(repoDir, "sess1234", "worker-a");

			assert.ok(info.path.startsWith(worktreesDir), "worktree should live outside repo");
			assert.equal(info.branch, "pi-agent/sess1234/worker-a");
			assert.equal(fs.readFileSync(path.join(info.path, "README.md"), "utf8"), "hello\n");
			assert.equal(fs.existsSync(path.join(info.path, "untracked.txt")), false);

			const cleanup = await mgr.cleanupWorktree(info);
			assert.equal(cleanup.removed, true);
			assert.equal(cleanup.preserved, false);
			assert.equal(cleanup.reason, "clean-auto-removed");
			assert.equal(fs.existsSync(info.path), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves dirty or committed worktrees on normal cleanup, merges cleanly, and removes on force", async () => {
		const { root, repoDir, worktreesDir } = createTempRepo();
		try {
			const mgr = new WorktreeManager({ baseDir: worktreesDir });
			const info = await mgr.createWorktree(repoDir, "sess5678", "feature-auth");

			// Make uncommitted change first -> preserved & merge refuses
			fs.writeFileSync(path.join(info.path, "auth.ts"), "export const ok = true;\n");
			const dirtyCleanup = await mgr.cleanupWorktree(info);
			assert.equal(dirtyCleanup.removed, false);
			assert.equal(dirtyCleanup.preserved, true);
			assert.equal(dirtyCleanup.dirty, true);

			const dirtyMerge = await mgr.mergeWorktree(info, repoDir);
			assert.equal(dirtyMerge.ok, false);
			assert.match(dirtyMerge.message, /uncommitted changes/);

			// Commit inside worktree -> still preserved on non-force cleanup
			git(info.path, ["add", "auth.ts"]);
			git(info.path, ["commit", "-m", "feat: add auth"]);

			const aheadCleanup = await mgr.cleanupWorktree(info);
			assert.equal(aheadCleanup.removed, false);
			assert.equal(aheadCleanup.preserved, true);
			assert.equal(aheadCleanup.aheadCommits, 1);

			// Merge back into main repo
			const merged = await mgr.mergeWorktree(info, repoDir);
			assert.equal(merged.ok, true);
			assert.equal(fs.readFileSync(path.join(repoDir, "auth.ts"), "utf8"), "export const ok = true;\n");

			// Force cleanup removes worktree and branch
			const forced = await mgr.cleanupWorktree(info, { force: true });
			assert.equal(forced.removed, true);
			assert.equal(fs.existsSync(info.path), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("prunes clean stale worktrees from prior sessions while preserving dirty ones", async () => {
		const { root, repoDir, worktreesDir } = createTempRepo();
		try {
			const mgr = new WorktreeManager({ baseDir: worktreesDir });
			const cleanOld = await mgr.createWorktree(repoDir, "old-sess", "clean-agent");
			const dirtyOld = await mgr.createWorktree(repoDir, "old-sess", "dirty-agent");
			fs.writeFileSync(path.join(dirtyOld.path, "wip.txt"), "important work\n");

			const scan = await mgr.scanAndPruneStaleWorktrees(repoDir, "new-sess");
			assert.deepEqual(scan.pruned, [cleanOld.path]);
			assert.equal(scan.preserved.length, 1);
			assert.equal(scan.preserved[0]!.path, dirtyOld.path);
			assert.equal(scan.preserved[0]!.dirty, true);
			assert.equal(fs.existsSync(cleanOld.path), false);
			assert.equal(fs.existsSync(dirtyOld.path), true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
