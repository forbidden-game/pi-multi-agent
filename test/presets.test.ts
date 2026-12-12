import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { discoverPresets, parseSimpleFrontmatter, resolveSpawnProfile } from "../src/presets.ts";

describe("presets", () => {
	it("parses frontmatter with inline arrays, multiline arrays, booleans, and body", () => {
		const content = [
			"---",
			"name: reviewer",
			"description: Code reviewer",
			"tools: [read, grep, find]",
			"search: true",
			"worktree: false",
			"model: anthropic/claude-sonnet-4-5",
			"---",
			"",
			"Review diffs carefully.",
		].join("\n");

		const parsed = parseSimpleFrontmatter(content);
		assert.equal(parsed.frontmatter.name, "reviewer");
		assert.equal(parsed.frontmatter.description, "Code reviewer");
		assert.deepEqual(parsed.frontmatter.tools, ["read", "grep", "find"]);
		assert.equal(parsed.frontmatter.search, true);
		assert.equal(parsed.frontmatter.worktree, false);
		assert.equal(parsed.frontmatter.model, "anthropic/claude-sonnet-4-5");
		assert.equal(parsed.body, "Review diffs carefully.");
	});

	it("discovers builtin, user, and project presets with proper precedence", () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-presets-"));
		try {
			const agentDir = path.join(tmpRoot, "agent-dir");
			const projectDir = path.join(tmpRoot, "repo");
			fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
			fs.mkdirSync(path.join(projectDir, ".pi", "agents"), { recursive: true });

			fs.writeFileSync(
				path.join(agentDir, "agents", "reviewer.md"),
				"---\nname: reviewer\ndescription: User reviewer\ntools: read, grep\n---\nUser prompt\n",
			);
			fs.writeFileSync(
				path.join(projectDir, ".pi", "agents", "reviewer.md"),
				"---\nname: reviewer\ndescription: Project reviewer\ntools: read\nsearch: true\n---\nProject prompt\n",
			);

			const withoutProject = discoverPresets({ cwd: projectDir, agentDir, includeProject: false });
			assert.ok(withoutProject.has("worker"));
			assert.ok(withoutProject.has("scout"));
			assert.equal(withoutProject.get("scout")?.search, true);
			assert.equal(withoutProject.get("reviewer")?.source, "user");
			assert.deepEqual(withoutProject.get("reviewer")?.tools, ["read", "grep"]);

			const withProject = discoverPresets({ cwd: projectDir, agentDir, includeProject: true });
			assert.equal(withProject.get("reviewer")?.source, "project");
			assert.equal(withProject.get("reviewer")?.search, true);
			assert.equal(withProject.get("reviewer")?.systemPrompt, "Project prompt");
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("resolves inline overrides on top of presets cleanly", () => {
		const presets = discoverPresets({ cwd: os.tmpdir(), agentDir: path.join(os.tmpdir(), "nonexistent-dir") });

		const scout = resolveSpawnProfile({ id: "s1", role: "scout" }, presets);
		assert.equal(scout.search, true);
		assert.deepEqual(scout.tools, ["read", "grep", "find", "ls"]);
		assert.equal(scout.worktree, false);

		const customWorker = resolveSpawnProfile(
			{
				id: "w1",
				role: "worker",
				worktree: true,
				search: true,
				model: "openai/gpt-6.3-astra",
				systemPrompt: "Focus on auth tests.",
			},
			presets,
		);
		assert.equal(customWorker.worktree, true);
		assert.equal(customWorker.search, true);
		assert.equal(customWorker.model, "openai/gpt-6.3-astra");
		assert.match(customWorker.systemPrompt, /Focus on auth tests\./);
	});
});
