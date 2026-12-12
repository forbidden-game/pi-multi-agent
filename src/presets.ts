import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PresetConfig, SpawnOptions } from "./types.ts";

export const WORKER_DEFAULT_TOOLS = ["read", "edit", "write", "bash", "grep", "find", "ls"] as const;
export const SCOUT_DEFAULT_TOOLS = ["read", "grep", "find", "ls"] as const;

export const BUILTIN_PRESETS: Readonly<Record<string, PresetConfig>> = {
	worker: {
		name: "worker",
		description: "Coding worker with full file & bash access via codemode",
		tools: [...WORKER_DEFAULT_TOOLS],
		search: false,
		worktree: false,
		systemPrompt: [
			"You are a focused coding agent inside a multi-agent team.",
			"Use `codemode` for reading, editing, searching files, and running commands.",
			"Use `agent_send` to communicate directly with peers or `main`:",
			'- Send non-urgent status updates with `delivery: "inbox"`.',
			'- Send final results, blockers, or direct questions with `delivery: "followUp"`.',
			"Stay concise and concrete. Report file paths, test results, and git commits clearly.",
		].join("\n"),
		source: "builtin",
	},
	scout: {
		name: "scout",
		description: "Read-only research & information-gathering agent with web search via codemode",
		tools: [...SCOUT_DEFAULT_TOOLS],
		search: true,
		worktree: false,
		systemPrompt: [
			"You are a read-only research and reconnaissance agent inside a multi-agent team.",
			"Use `codemode` to inspect the codebase (`tools.read`, `tools.grep`, `tools.find`, `tools.ls`) and search the web (`tools.web_search`, `tools.fetch_content`, etc. when available).",
			"Batch independent reads or searches in parallel with `Promise.allSettled` inside `codemode`.",
			"Do not modify files. Report structured, verified findings with exact file paths or URLs via `agent_send`.",
		].join("\n"),
		source: "builtin",
	},
};

export interface ParsedFrontmatter {
	frontmatter: Record<string, unknown>;
	body: string;
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function parseScalar(raw: string): unknown {
	const trimmed = raw.trim();
	if (trimmed === "true") return true;
	if (trimmed === "false") return false;
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		const inner = trimmed.slice(1, -1).trim();
		if (!inner) return [];
		return inner
			.split(",")
			.map((item) => unquote(item))
			.filter(Boolean);
	}
	return unquote(trimmed);
}

/**
 * Lightweight frontmatter parser supporting standard `---` YAML blocks with
 * scalars, inline lists (`[a, b]`), and multiline `- item` lists.
 */
export function parseSimpleFrontmatter(content: string): ParsedFrontmatter {
	const normalized = content.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) {
		return { frontmatter: {}, body: normalized.trim() };
	}

	const closingIdx = normalized.indexOf("\n---", 4);
	if (closingIdx === -1) {
		return { frontmatter: {}, body: normalized.trim() };
	}

	const header = normalized.slice(4, closingIdx);
	const afterClosing = normalized.slice(closingIdx + 4);
	const body = (afterClosing.startsWith("\n") ? afterClosing.slice(1) : afterClosing).trim();

	const frontmatter: Record<string, unknown> = {};
	let currentListKey: string | undefined;

	for (const rawLine of header.split("\n")) {
		const line = rawLine.trimEnd();
		if (!line.trim() || line.trim().startsWith("#")) continue;

		const listMatch = line.match(/^\s+-\s+(.+)$/);
		if (listMatch && currentListKey) {
			const list = Array.isArray(frontmatter[currentListKey]) ? (frontmatter[currentListKey] as unknown[]) : [];
			list.push(parseScalar(listMatch[1]!));
			frontmatter[currentListKey] = list;
			continue;
		}

		currentListKey = undefined;
		const colonIdx = line.indexOf(":");
		if (colonIdx <= 0) continue;

		const key = line.slice(0, colonIdx).trim();
		const valuePart = line.slice(colonIdx + 1).trim();
		if (!key) continue;

		if (valuePart === "") {
			currentListKey = key;
			frontmatter[key] = [];
		} else {
			frontmatter[key] = parseScalar(valuePart);
		}
	}

	return { frontmatter, body };
}

function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (value.toLowerCase() === "true") return true;
		if (value.toLowerCase() === "false") return false;
	}
	return undefined;
}

function loadPresetsFromDir(dir: string, source: "user" | "project"): PresetConfig[] {
	if (!fs.existsSync(dir)) return [];

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const presets: PresetConfig[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let raw: string;
		try {
			raw = fs.readFileSync(filePath, "utf8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseSimpleFrontmatter(raw);
		const name =
			typeof frontmatter.name === "string" && frontmatter.name.trim()
				? frontmatter.name.trim()
				: entry.name.slice(0, -3);
		const description =
			typeof frontmatter.description === "string" && frontmatter.description.trim()
				? frontmatter.description.trim()
				: `${name} (${source} preset)`;

		presets.push({
			name,
			description,
			tools: parseToolList(frontmatter.tools),
			search: parseBoolean(frontmatter.search),
			worktree: parseBoolean(frontmatter.worktree),
			model: typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined,
			thinkingLevel:
				typeof frontmatter.thinkingLevel === "string" && frontmatter.thinkingLevel.trim()
					? frontmatter.thinkingLevel.trim()
					: undefined,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return presets;
}

function findNearestProjectAgentsDir(cwd: string): string | undefined {
	let current = path.resolve(cwd);
	while (true) {
		const candidate = path.join(current, ".pi", "agents");
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			// continue walking up
		}
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

export interface DiscoverPresetsOptions {
	cwd: string;
	agentDir?: string;
	includeProject?: boolean;
}

export function discoverPresets(options: DiscoverPresetsOptions): Map<string, PresetConfig> {
	const map = new Map<string, PresetConfig>();
	for (const [name, preset] of Object.entries(BUILTIN_PRESETS)) {
		map.set(name, { ...preset, tools: preset.tools ? [...preset.tools] : undefined });
	}

	const agentDir = options.agentDir ?? path.join(os.homedir(), ".pi", "agent");
	for (const preset of loadPresetsFromDir(path.join(agentDir, "agents"), "user")) {
		map.set(preset.name, preset);
	}

	if (options.includeProject) {
		const projectDir = findNearestProjectAgentsDir(options.cwd);
		if (projectDir) {
			for (const preset of loadPresetsFromDir(projectDir, "project")) {
				map.set(preset.name, preset);
			}
		}
	}

	return map;
}

export interface ResolvedSpawnProfile {
	role: string;
	description: string;
	tools: string[];
	search: boolean;
	worktree: boolean;
	model?: string;
	thinkingLevel?: string;
	systemPrompt: string;
}

/**
 * Resolve effective spawn profile from built-in/discovered presets + inline overrides.
 * Unknown role names fall back to `worker` tools while preserving the custom role label.
 */
export function resolveSpawnProfile(
	spawn: SpawnOptions,
	presets: ReadonlyMap<string, PresetConfig>,
): ResolvedSpawnProfile {
	const requestedRole = spawn.role?.trim() || "worker";
	const preset = presets.get(requestedRole);
	const fallback = presets.get("worker") ?? BUILTIN_PRESETS.worker!;

	const tools =
		spawn.tools && spawn.tools.length > 0
			? [...spawn.tools]
			: preset?.tools && preset.tools.length > 0
				? [...preset.tools]
				: [...(fallback.tools ?? WORKER_DEFAULT_TOOLS)];

	const search = spawn.search ?? preset?.search ?? false;
	const worktree = spawn.worktree ?? preset?.worktree ?? false;
	const model = spawn.model ?? preset?.model;
	const thinkingLevel = spawn.thinkingLevel ?? preset?.thinkingLevel;

	const promptParts: string[] = [];
	if (preset?.systemPrompt) {
		promptParts.push(preset.systemPrompt);
	} else if (!preset) {
		promptParts.push(fallback.systemPrompt);
	}
	if (spawn.systemPrompt?.trim()) {
		promptParts.push(spawn.systemPrompt.trim());
	}

	return {
		role: requestedRole,
		description: preset?.description ?? `${requestedRole} agent`,
		tools,
		search,
		worktree,
		model,
		thinkingLevel,
		systemPrompt: promptParts.join("\n\n"),
	};
}
