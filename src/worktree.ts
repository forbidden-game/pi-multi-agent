import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { WorktreeCleanupResult, WorktreeInfo } from "./types.ts";

const execFileAsync = promisify(execFile);

interface GitResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	code: number;
}

async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<GitResult> {
	try {
		const { stdout, stderr } = await execFileAsync("git", args, {
			cwd,
			timeout: timeoutMs,
			maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		return { ok: true, stdout: stdout.trimEnd(), stderr: stderr.trimEnd(), code: 0 };
	} catch (error: any) {
		return {
			ok: false,
			stdout: typeof error?.stdout === "string" ? error.stdout.trimEnd() : "",
			stderr: typeof error?.stderr === "string" ? error.stderr.trimEnd() : String(error?.message ?? error),
			code: typeof error?.code === "number" ? error.code : 1,
		};
	}
}

function sanitizeSegment(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned || "agent";
}

export interface WorktreeInspection {
	exists: boolean;
	dirty: boolean;
	aheadCommits: number;
	diffStat: string;
}

export interface StaleWorktreeEntry {
	path: string;
	branch?: string;
	dirty: boolean;
	sessionShort: string;
}

export interface StaleScanResult {
	pruned: string[];
	preserved: StaleWorktreeEntry[];
}

export interface MergeWorktreeResult {
	ok: boolean;
	message: string;
	conflicts?: string[];
}

export interface WorktreeManagerOptions {
	/** Root directory holding managed worktrees. Defaults to `~/.pi/agent/worktrees`. */
	baseDir?: string;
}

export class WorktreeManager {
	readonly baseDir: string;

	constructor(options: WorktreeManagerOptions = {}) {
		this.baseDir = options.baseDir ?? path.join(os.homedir(), ".pi", "agent", "worktrees");
	}

	async resolveRepoContext(cwd: string): Promise<{ repoRoot: string; repoSlug: string; baseRef: string; baseCommit: string }> {
		const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
		if (!top.ok || !top.stdout.trim()) {
			throw new Error(`Not inside a git repository: ${cwd}`);
		}
		const repoRoot = top.stdout.trim();

		const common = await runGit(cwd, ["rev-parse", "--git-common-dir"]);
		const commonRaw = common.ok && common.stdout.trim() ? common.stdout.trim() : path.join(repoRoot, ".git");
		const commonAbs = path.resolve(cwd, commonRaw);
		let canonicalCommon = commonAbs;
		try {
			canonicalCommon = fs.realpathSync(commonAbs);
		} catch {
			// keep resolved path
		}

		const hash = crypto.createHash("sha256").update(canonicalCommon).digest("hex").slice(0, 8);
		const repoSlug = `${sanitizeSegment(path.basename(repoRoot))}-${hash}`;

		const headCommit = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
		if (!headCommit.ok || !headCommit.stdout.trim()) {
			throw new Error("Cannot create worktree: repository has no commits (HEAD is unborn).");
		}
		const baseCommit = headCommit.stdout.trim();

		const headRef = await runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const baseRef = headRef.ok && headRef.stdout.trim() ? headRef.stdout.trim() : "HEAD";

		return { repoRoot, repoSlug, baseRef, baseCommit };
	}

	/**
	 * Create a new isolated git worktree strictly from the current HEAD commit.
	 * Stored externally under `<baseDir>/<repoSlug>/<sessionShort>/<agentId>`.
	 */
	async createWorktree(cwd: string, sessionShort: string, agentId: string): Promise<WorktreeInfo> {
		const { repoRoot, repoSlug, baseRef, baseCommit } = await this.resolveRepoContext(cwd);

		const safeSession = sanitizeSegment(sessionShort).slice(0, 24);
		const safeAgent = sanitizeSegment(agentId).slice(0, 48);

		let suffix = "";
		let branch = `pi-agent/${safeSession}/${safeAgent}`;
		let wtPath = path.join(this.baseDir, repoSlug, safeSession, safeAgent);

		// Ensure unique branch name and target path within the same session if agent ID is reused.
		for (let attempt = 0; attempt < 10; attempt++) {
			const branchCheck = await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
			if (!branchCheck.ok && !fs.existsSync(wtPath)) {
				break;
			}
			suffix = `-${crypto.randomBytes(2).toString("hex")}`;
			branch = `pi-agent/${safeSession}/${safeAgent}${suffix}`;
			wtPath = path.join(this.baseDir, repoSlug, safeSession, `${safeAgent}${suffix}`);
		}

		await fs.promises.mkdir(path.dirname(wtPath), { recursive: true });

		const added = await runGit(repoRoot, ["worktree", "add", "-b", branch, wtPath, baseCommit]);
		if (!added.ok) {
			throw new Error(`git worktree add failed: ${added.stderr || added.stdout}`);
		}

		return {
			path: wtPath,
			branch,
			baseRef,
			baseCommit,
			repoRoot,
			repoSlug,
			dirty: false,
			aheadCommits: 0,
			diffStat: "",
			preserved: false,
			removed: false,
		};
	}

	async inspectWorktree(info: WorktreeInfo): Promise<WorktreeInspection> {
		if (!fs.existsSync(info.path)) {
			return { exists: false, dirty: false, aheadCommits: 0, diffStat: "" };
		}

		const statusRes = await runGit(info.path, ["status", "--porcelain"]);
		const statusLines = statusRes.ok && statusRes.stdout ? statusRes.stdout.split("\n").filter(Boolean) : [];
		const dirty = statusLines.length > 0;

		const countRes = await runGit(info.path, ["rev-list", "--count", `${info.baseCommit}..HEAD`]);
		const aheadCommits = countRes.ok ? Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0) : 0;

		const diffRes = await runGit(info.path, ["diff", "--stat", info.baseCommit]);
		const untrackedCount = statusLines.filter((line) => line.startsWith("??")).length;
		const statParts: string[] = [];
		if (diffRes.ok && diffRes.stdout.trim()) statParts.push(diffRes.stdout.trim());
		if (untrackedCount > 0) statParts.push(`${untrackedCount} untracked file(s)`);

		return {
			exists: true,
			dirty,
			aheadCommits,
			diffStat: statParts.join("\n"),
		};
	}

	/**
	 * Safe cleanup:
	 * - Clean worktrees with 0 commits ahead are automatically removed together with their temp branch.
	 * - Dirty or ahead worktrees are PRESERVED unless `force: true` is explicitly passed.
	 */
	async cleanupWorktree(info: WorktreeInfo, options: { force?: boolean } = {}): Promise<WorktreeCleanupResult> {
		const force = options.force === true;
		const inspection = await this.inspectWorktree(info);

		if (!inspection.exists) {
			await runGit(info.repoRoot, ["worktree", "prune"]);
			await runGit(info.repoRoot, ["branch", force ? "-D" : "-d", info.branch]);
			info.removed = true;
			info.preserved = false;
			return {
				removed: true,
				preserved: false,
				dirty: false,
				aheadCommits: 0,
				reason: "already-missing",
			};
		}

		info.dirty = inspection.dirty;
		info.aheadCommits = inspection.aheadCommits;
		info.diffStat = inspection.diffStat;

		if (!force && (inspection.dirty || inspection.aheadCommits > 0)) {
			info.preserved = true;
			info.removed = false;
			const reasons: string[] = [];
			if (inspection.aheadCommits > 0) reasons.push(`+${inspection.aheadCommits} commit(s)`);
			if (inspection.dirty) reasons.push("uncommitted changes");
			return {
				removed: false,
				preserved: true,
				dirty: inspection.dirty,
				aheadCommits: inspection.aheadCommits,
				diffStat: inspection.diffStat,
				reason: `preserved (${reasons.join(", ")})`,
			};
		}

		const removeArgs = force ? ["worktree", "remove", "--force", info.path] : ["worktree", "remove", info.path];
		const removed = await runGit(info.repoRoot, removeArgs);
		if (!removed.ok) {
			// Fallback: if git complains about ignored/untracked when forced, remove directory then prune.
			if (force) {
				await fs.promises.rm(info.path, { recursive: true, force: true });
				await runGit(info.repoRoot, ["worktree", "prune"]);
			} else {
				info.preserved = true;
				return {
					removed: false,
					preserved: true,
					dirty: inspection.dirty,
					aheadCommits: inspection.aheadCommits,
					diffStat: inspection.diffStat,
					reason: `failed to remove: ${removed.stderr || removed.stdout}`,
				};
			}
		}

		await runGit(info.repoRoot, ["branch", force ? "-D" : "-d", info.branch]);
		this.removeEmptyParentDirs(path.dirname(info.path), path.join(this.baseDir, info.repoSlug));

		info.removed = true;
		info.preserved = false;
		return {
			removed: true,
			preserved: false,
			dirty: inspection.dirty,
			aheadCommits: inspection.aheadCommits,
			reason: force ? "force-removed" : "clean-auto-removed",
		};
	}

	/**
	 * Merge a worktree branch back into `targetCwd` (usually the host repo working tree).
	 * Refuses cleanly when the worktree has uncommitted edits so work is never silently dropped.
	 */
	async mergeWorktree(
		info: WorktreeInfo,
		targetCwd: string,
		strategy: "merge" | "squash" = "merge",
	): Promise<MergeWorktreeResult> {
		const inspection = await this.inspectWorktree(info);
		if (!inspection.exists) {
			return { ok: false, message: `Worktree path does not exist: ${info.path}` };
		}
		if (inspection.dirty) {
			return {
				ok: false,
				message: `Worktree ${info.branch} has uncommitted changes. Commit or stash them in ${info.path} before merging.`,
			};
		}
		if (inspection.aheadCommits === 0) {
			return {
				ok: false,
				message: `Worktree ${info.branch} has no new commits ahead of ${info.baseCommit.slice(0, 8)}.`,
			};
		}

		const mergeArgs =
			strategy === "squash"
				? ["merge", "--squash", info.branch]
				: ["merge", "--no-ff", "--no-edit", info.branch];
		const res = await runGit(targetCwd, mergeArgs);
		if (!res.ok) {
			const conflictRes = await runGit(targetCwd, ["diff", "--name-only", "--diff-filter=U"]);
			const conflicts = conflictRes.ok && conflictRes.stdout ? conflictRes.stdout.split("\n").filter(Boolean) : [];
			return {
				ok: false,
				message: res.stderr || res.stdout || "git merge failed",
				conflicts: conflicts.length > 0 ? conflicts : undefined,
			};
		}

		return {
			ok: true,
			message:
				strategy === "squash"
					? `Squash-merged ${info.branch} into ${targetCwd} (staged; ready to commit).`
					: `Merged ${info.branch} into ${targetCwd}.`,
		};
	}

	/**
	 * Scan managed worktrees for the current repository belonging to older sessions.
	 * Clean worktrees whose HEAD is already an ancestor of current HEAD are pruned automatically;
	 * anything with unmerged commits or dirty files is preserved and reported.
	 */
	async scanAndPruneStaleWorktrees(cwd: string, currentSessionShort: string): Promise<StaleScanResult> {
		const result: StaleScanResult = { pruned: [], preserved: [] };
		let repo: { repoRoot: string; repoSlug: string; baseRef: string; baseCommit: string };
		try {
			repo = await this.resolveRepoContext(cwd);
		} catch {
			return result;
		}

		const repoWorktreesDir = path.join(this.baseDir, repo.repoSlug);
		if (!fs.existsSync(repoWorktreesDir)) return result;

		const safeCurrent = sanitizeSegment(currentSessionShort).slice(0, 24);
		let sessionDirs: fs.Dirent[];
		try {
			sessionDirs = fs.readdirSync(repoWorktreesDir, { withFileTypes: true });
		} catch {
			return result;
		}

		for (const sessionEntry of sessionDirs) {
			if (!sessionEntry.isDirectory()) continue;
			if (sessionEntry.name === safeCurrent) continue;

			const sessionPath = path.join(repoWorktreesDir, sessionEntry.name);
			let agentDirs: fs.Dirent[];
			try {
				agentDirs = fs.readdirSync(sessionPath, { withFileTypes: true });
			} catch {
				continue;
			}

			for (const agentEntry of agentDirs) {
				if (!agentEntry.isDirectory()) continue;
				const wtPath = path.join(sessionPath, agentEntry.name);

				const gitCheck = await runGit(wtPath, ["rev-parse", "--is-inside-work-tree"]);
				if (!gitCheck.ok || gitCheck.stdout.trim() !== "true") {
					await fs.promises.rm(wtPath, { recursive: true, force: true });
					result.pruned.push(wtPath);
					continue;
				}

				const statusRes = await runGit(wtPath, ["status", "--porcelain"]);
				const dirty = statusRes.ok && statusRes.stdout.trim().length > 0;

				const branchRes = await runGit(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
				const branch = branchRes.ok && branchRes.stdout.trim() !== "HEAD" ? branchRes.stdout.trim() : undefined;

				const wtHeadRes = await runGit(wtPath, ["rev-parse", "--verify", "HEAD"]);
				const wtHead = wtHeadRes.ok ? wtHeadRes.stdout.trim() : "";

				let alreadyMerged = false;
				if (wtHead) {
					const anc = await runGit(repo.repoRoot, ["merge-base", "--is-ancestor", wtHead, repo.baseCommit]);
					alreadyMerged = anc.ok;
				}

				if (!dirty && alreadyMerged) {
					const removed = await runGit(repo.repoRoot, ["worktree", "remove", wtPath]);
					if (removed.ok) {
						if (branch && branch.startsWith("pi-agent/")) {
							await runGit(repo.repoRoot, ["branch", "-d", branch]);
						}
						result.pruned.push(wtPath);
						continue;
					}
				}

				result.preserved.push({
					path: wtPath,
					branch,
					dirty,
					sessionShort: sessionEntry.name,
				});
			}

			this.removeEmptyParentDirs(sessionPath, repoWorktreesDir);
		}

		if (result.pruned.length > 0) {
			await runGit(repo.repoRoot, ["worktree", "prune"]);
		}

		return result;
	}

	private removeEmptyParentDirs(startDir: string, stopAt: string): void {
		let current = path.resolve(startDir);
		const stop = path.resolve(stopAt);
		while (current.startsWith(stop)) {
			try {
				const items = fs.readdirSync(current);
				if (items.length > 0) break;
				fs.rmdirSync(current);
			} catch {
				break;
			}
			if (current === stop) break;
			current = path.dirname(current);
		}
	}
}
