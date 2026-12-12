import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	type KeybindingsManager,
	matchesKey,
	Text,
	truncateToWidth,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { MultiAgentCoordinator } from "./runner.ts";
import { MAIL_CUSTOM_TYPE } from "./tools.ts";
import {
	type AgentId,
	type AgentSnapshot,
	type AgentStatus,
	type DirectReplyEntryData,
	isBusyStatus,
	MAIN_AGENT_ID,
	type MailMessageDetails,
	type WorktreeInfo,
} from "./types.ts";

export const DIRECT_REPLY_ENTRY_TYPE = "multiagent:direct-reply";

const STATUS_KEY = "multi-agent";
const WIDGET_KEY = "multi-agent";
const THROTTLE_MS = 100;

export function formatShortcutLabel(shortcut: string): string {
	return shortcut
		.split("+")
		.map((part) => (part.length <= 1 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1)))
		.join("+");
}

function formatModelTag(model?: string, thinkingLevel?: string): string {
	const shortModel = model ? (model.includes("/") ? model.slice(model.indexOf("/") + 1) : model) : "default";
	const thinking = thinkingLevel && thinkingLevel !== "off" ? `:${thinkingLevel}` : "";
	return `${shortModel}${thinking}`;
}

function formatCost(cost: number): string {
	if (cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(3)}`;
}

function statusGlyph(status: AgentStatus): { icon: string; color: "accent" | "success" | "warning" | "error" | "muted" | "dim" } {
	switch (status) {
		case "starting":
		case "running":
		case "tool":
			return { icon: "●", color: "accent" };
		case "waiting":
			return { icon: "◐", color: "warning" };
		case "compacting":
		case "retrying":
			return { icon: "↻", color: "warning" };
		case "idle":
			return { icon: "○", color: "success" };
		case "error":
		case "aborted":
			return { icon: "✗", color: "error" };
		case "released":
			return { icon: "·", color: "dim" };
	}
}

function formatAge(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m`;
	const hr = Math.floor(min / 60);
	return `${hr}h${min % 60}m`;
}

function formatAgentRow(snap: AgentSnapshot, theme: Theme, width: number): string {
	const safeWidth = Math.max(24, width);
	const { icon, color } = statusGlyph(snap.status);
	const iconStr = theme.fg(color, icon);
	const idStr = theme.fg(snap.status === "released" ? "dim" : "accent", snap.id);
	const roleStr = theme.fg("dim", `(${snap.role})`);

	let wtStr: string;
	if (snap.worktree) {
		if (snap.worktree.removed) {
			wtStr = theme.fg("dim", "[wt:cleaned]");
		} else {
			const shortBranch = snap.worktree.branch.replace(/^pi-agent\/[^/]+\//, "");
			const dirty = snap.worktree.dirty ? "*" : "";
			const ahead = snap.worktree.aheadCommits ? ` +${snap.worktree.aheadCommits}` : "";
			const preserved = snap.worktree.preserved ? "!" : "";
			wtStr = theme.fg(snap.worktree.preserved ? "warning" : "muted", `[wt:${shortBranch}${dirty}${ahead}${preserved}]`);
		}
	} else {
		wtStr = theme.fg("dim", "[shared]");
	}

	const modelStr = theme.fg("muted", formatModelTag(snap.model, snap.thinkingLevel));

	let activityStr: string;
	if (snap.status === "released") {
		activityStr = theme.fg("dim", `released (${snap.releaseReason ?? "stopped"})`);
	} else if (snap.status === "idle") {
		const idleAge = snap.idleSince ? formatAge(Date.now() - snap.idleSince) : "0s";
		const ttlLeft =
			snap.ttlMs > 0 && snap.idleSince
				? ` ttl:${formatAge(Math.max(0, snap.ttlMs - (Date.now() - snap.idleSince)))}`
				: "";
		activityStr = theme.fg("success", `idle ${idleAge}`) + theme.fg("dim", ttlLeft);
	} else if (snap.status === "error") {
		activityStr = theme.fg("error", `err: ${(snap.lastError ?? "failed").replace(/\s+/g, " ").slice(0, 48)}`);
	} else if (snap.status === "aborted") {
		activityStr = theme.fg("error", "aborted");
	} else {
		const act = (snap.currentActivity ?? snap.status).replace(/\s+/g, " ");
		activityStr = theme.fg("text", act);
	}

	const tailParts: string[] = [];
	if (snap.unreadCount > 0) tailParts.push(theme.fg("warning", `✉${snap.unreadCount}`));
	if (snap.queuedCount > 0) tailParts.push(theme.fg("muted", `q:${snap.queuedCount}`));
	if (snap.usage.contextPercent !== undefined) tailParts.push(theme.fg("dim", `ctx:${Math.round(snap.usage.contextPercent)}%`));
	tailParts.push(theme.fg(snap.usage.cost > 0 ? "muted" : "dim", formatCost(snap.usage.cost)));

	const leftPrefix = `${iconStr} ${idStr}${roleStr} ${wtStr} ${modelStr}`;
	const rightMeta = tailParts.join(" ");
	const sep = ` ${theme.fg("dim", "·")} `;

	// Reserve space for leftPrefix (includes model:thinking) and rightMeta (includes $cost)
	// so long activity text never pushes model, thinking level, or cost off-screen.
	const activityBudget = safeWidth - visibleWidth(leftPrefix) - visibleWidth(rightMeta) - visibleWidth(sep) - 2;
	if (activityBudget >= 10) {
		const clippedActivity = truncateToWidth(activityStr, activityBudget);
		return truncateToWidth(`${leftPrefix}${sep}${clippedActivity}  ${rightMeta}`, safeWidth);
	}
	return truncateToWidth(`${leftPrefix}  ${rightMeta}`, safeWidth);
}

function formatPlainAgentRow(snap: AgentSnapshot): string {
	const { icon } = statusGlyph(snap.status);
	const wt = snap.worktree ? `[wt:${snap.worktree.branch}]` : "[shared]";
	const model = formatModelTag(snap.model, snap.thinkingLevel);
	const act = snap.currentActivity ?? snap.status;
	return `${icon} ${snap.id}(${snap.role}) ${wt} ${model} · ${act} ${formatCost(snap.usage.cost)}`;
}

export function registerDirectReplyRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(DIRECT_REPLY_ENTRY_TYPE, (entry, options, theme) => {
		const data = entry.data as DirectReplyEntryData | undefined;
		if (!data) return new Text("", 0, 0);

		const isOut = data.direction === "out";
		const arrow = isOut
			? theme.fg("muted", `[you → @${data.to}${data.delivery === "steer" ? " · steer" : ""}]`)
			: theme.fg("accent", `[@${data.from} → you]`);

		const lines = data.content.split("\n");
		const MAX_COLLAPSED_LINES = 10;
		let body = data.content;
		if (!options.expanded && lines.length > MAX_COLLAPSED_LINES) {
			const hidden = lines.length - MAX_COLLAPSED_LINES;
			body = `${lines.slice(0, MAX_COLLAPSED_LINES).join("\n")}\n${theme.fg(
				"dim",
				`… ${hidden} more line(s) (${options.keyHint("app.tools.expand", "to expand")})`,
			)}`;
		}

		const rendered = isOut ? `${arrow} ${body}` : `${arrow}\n${body}`;
		const box = new Box(options.outputPad, 0, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(rendered, 0, 0));
		return box;
	});
}

export function registerMailRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<MailMessageDetails>(MAIL_CUSTOM_TYPE, (message, options, theme) => {
		const details = message.details;
		const from = details?.from ?? "agent";
		const to = details?.broadcast ? "*" : (details?.to?.join(",") ?? MAIN_AGENT_ID);
		const delivery = details?.effectiveDelivery ?? "inbox";
		const color = delivery === "steer" ? "warning" : delivery === "followUp" ? "accent" : "muted";
		const badge = theme.fg(color, `[mail ${from} → ${to} · ${delivery}]`);

		const body = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
		// Strip the leading `[Agent Mail ...]\n\n` protocol header for cleaner human reading.
		const cleanBody = body.replace(/^\[Agent Mail[^\]]*\][^\n]*\n\n/, "");

		let rendered: string;
		if (options.expanded) {
			const meta: string[] = [];
			if (details?.envelopeId) meta.push(`id:${details.envelopeId}`);
			if (details?.replyTo) meta.push(`replyTo:${details.replyTo}`);
			if (details?.timestamp) meta.push(new Date(details.timestamp).toLocaleTimeString());
			if (details?.downgradedReason) meta.push(`note:${details.downgradedReason}`);
			const metaLine = meta.length > 0 ? `\n${theme.fg("dim", meta.join(" · "))}` : "";
			rendered = `${badge}${metaLine}\n${cleanBody}`;
		} else {
			const firstLine = cleanBody.split("\n").find((l) => l.trim().length > 0) ?? "(empty)";
			const preview = firstLine.length > 100 ? `${firstLine.slice(0, 99)}…` : firstLine;
			const hint = cleanBody.includes("\n") || firstLine.length > 100 ? ` (${options.keyHint("app.tools.expand", "to expand")})` : "";
			rendered = `${badge} ${preview}${theme.fg("dim", hint)}`;
		}

		const box = new Box(options.outputPad, 0, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(rendered, 0, 0));
		return box;
	});
}

export class AgentUiController {
	private readonly coordinator: MultiAgentCoordinator;
	private readonly shortcutLabel: string;
	private ctx?: ExtensionContext;
	private unsubscribe?: () => void;
	private throttleTimer?: ReturnType<typeof setTimeout>;
	private widgetMounted = false;
	private widgetTui?: TUI;
	private widgetComponent?: Component;
	private collapsed = false;

	constructor(coordinator: MultiAgentCoordinator, shortcut = "alt+a") {
		this.coordinator = coordinator;
		this.shortcutLabel = formatShortcutLabel(shortcut);
	}

	attach(ctx: ExtensionContext): void {
		this.detach();
		this.ctx = ctx;
		this.unsubscribe = this.coordinator.hub.subscribe(() => this.scheduleRefresh());
		this.refreshNow();
	}

	detach(): void {
		if (this.throttleTimer) {
			clearTimeout(this.throttleTimer);
			this.throttleTimer = undefined;
		}
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (this.ctx?.hasUI) {
			this.ctx.ui.setStatus(STATUS_KEY, undefined);
			this.ctx.ui.setWidget(WIDGET_KEY, undefined);
		}
		this.widgetMounted = false;
		this.widgetTui = undefined;
		this.widgetComponent = undefined;
		this.ctx = undefined;
	}

	toggleCollapsed(): boolean {
		this.collapsed = !this.collapsed;
		this.refreshNow();
		return this.collapsed;
	}

	private scheduleRefresh(): void {
		if (this.throttleTimer) return;
		this.throttleTimer = setTimeout(() => {
			this.throttleTimer = undefined;
			this.refreshNow();
		}, THROTTLE_MS);
		if (typeof this.throttleTimer.unref === "function") {
			this.throttleTimer.unref();
		}
	}

	refreshNow(): void {
		const ctx = this.ctx;
		if (!ctx?.hasUI) return;

		const hub = this.coordinator.hub;
		const active = hub.listSnapshots({ includeMain: false, includeReleased: false });
		const mainSnap = hub.getSnapshot(MAIN_AGENT_ID);
		const preservedWts = hub.getWorktrees().filter((entry) => entry.status === "released" && entry.worktree.preserved);

		// 1) Footer Status
		if (active.length === 0 && preservedWts.length === 0 && (mainSnap?.unreadCount ?? 0) === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} else {
			let running = 0;
			let waiting = 0;
			let idle = 0;
			let errored = 0;
			for (const a of active) {
				if (a.status === "waiting") waiting++;
				else if (isBusyStatus(a.status)) running++;
				else if (a.status === "idle") idle++;
				else if (a.status === "error" || a.status === "aborted") errored++;
			}
			const parts: string[] = [];
			if (running > 0) parts.push(`${running} run`);
			if (waiting > 0) parts.push(`${waiting} wait`);
			if (idle > 0) parts.push(`${idle} idle`);
			if (errored > 0) parts.push(`${errored} err`);
			if (preservedWts.length > 0) parts.push(`${preservedWts.length} wt`);
			const unread = mainSnap?.unreadCount ?? 0;
			const mailBadge = unread > 0 ? ` ✉${unread}` : "";
			ctx.ui.setStatus(STATUS_KEY, `Agents: ${parts.join(" · ") || "0"}${mailBadge}`);
		}

		// 2) Above-editor persistent widget
		const shouldShowWidget = active.length > 0 || preservedWts.length > 0;
		if (!shouldShowWidget) {
			if (this.widgetMounted) {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
				this.widgetMounted = false;
				this.widgetTui = undefined;
				this.widgetComponent = undefined;
			}
			return;
		}

		if (ctx.mode !== "tui") {
			const lines = active.map(formatPlainAgentRow);
			ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "aboveEditor" });
			this.widgetMounted = true;
			return;
		}

		if (!this.widgetMounted) {
			ctx.ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					this.widgetTui = tui;
					const comp: Component = {
						render: (width: number) => this.renderWidgetLines(theme, width),
						invalidate: () => {},
					};
					this.widgetComponent = comp;
					return comp;
				},
				{ placement: "aboveEditor" },
			);
			this.widgetMounted = true;
		} else {
			this.widgetComponent?.invalidate();
			this.widgetTui?.requestRender();
		}
	}

	private renderWidgetLines(theme: Theme, width: number): string[] {
		const hub = this.coordinator.hub;
		const active = hub.listSnapshots({ includeMain: false, includeReleased: false });
		const allSubs = hub.listSnapshots({ includeMain: false, includeReleased: true });
		const totalCost = allSubs.reduce((sum, s) => sum + s.usage.cost, 0);
		const preservedWts = hub.getWorktrees().filter((entry) => entry.status === "released" && entry.worktree.preserved);
		const mainUnread = hub.getSnapshot(MAIN_AGENT_ID)?.unreadCount ?? 0;

		if (this.collapsed) {
			const summary = `${theme.fg("accent", "Agents")} (${active.length}/${hub.config.maxActiveAgents}) ${theme.fg("muted", formatCost(totalCost))}${
				mainUnread > 0 ? theme.fg("warning", ` ✉${mainUnread}`) : ""
			}${preservedWts.length > 0 ? theme.fg("warning", ` · ${preservedWts.length} preserved wt`) : ""} ${theme.fg("dim", `— /agents or ${this.shortcutLabel}`)}`;
			return [truncateToWidth(summary, Math.max(10, width))];
		}

		const header = `${theme.fg("dim", "──")} ${theme.fg("accent", `Agents (${active.length}/${hub.config.maxActiveAgents})`)} ${theme.fg("muted", formatCost(totalCost))}${
			mainUnread > 0 ? ` ${theme.fg("warning", `✉${mainUnread} unread`)}` : ""
		} ${theme.fg("dim", `· @id <msg> · ${this.shortcutLabel} dashboard ──`)}`;

		const lines: string[] = [truncateToWidth(header, Math.max(10, width))];
		for (const snap of active) {
			lines.push(formatAgentRow(snap, theme, width));
		}
		if (preservedWts.length > 0) {
			const branches = preservedWts.map((e) => e.worktree.branch.replace(/^pi-agent\/[^/]+\//, "")).join(", ");
			lines.push(
				truncateToWidth(
					theme.fg("warning", `⚑ Preserved worktrees (${preservedWts.length}): ${branches} — /agents to merge/clean`),
					Math.max(10, width),
				),
			);
		}
		return lines;
	}
}

type DashboardTab = "live" | "mail" | "worktrees";

type DashboardAction =
	| { type: "close" }
	| { type: "send"; agentId: AgentId; steer?: boolean }
	| { type: "abort"; agentId: AgentId }
	| { type: "stop"; agentId: AgentId }
	| { type: "merge"; agentId: AgentId; worktree: WorktreeInfo }
	| { type: "clean"; agentId: AgentId; worktree: WorktreeInfo }
	| { type: "refresh" };

class AgentsDashboardOverlay implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly coordinator: MultiAgentCoordinator;
	private readonly done: (action: DashboardAction) => void;
	private readonly unsubscribe: () => void;

	private tab: DashboardTab;
	private selectedIndex: number;
	private closed = false;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		coordinator: MultiAgentCoordinator,
		initialState: { tab: DashboardTab; selectedIndex: number },
		done: (action: DashboardAction) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.coordinator = coordinator;
		this.tab = initialState.tab;
		this.selectedIndex = initialState.selectedIndex;
		this.done = done;

		this.unsubscribe = coordinator.hub.subscribe(() => {
			if (!this.closed) {
				this.tui.requestRender();
			}
		});
	}

	get state(): { tab: DashboardTab; selectedIndex: number } {
		return { tab: this.tab, selectedIndex: this.selectedIndex };
	}

	private closeWith(action: DashboardAction): void {
		if (this.closed) return;
		this.closed = true;
		this.unsubscribe();
		this.done(action);
	}

	private getAgentList(): AgentSnapshot[] {
		return this.coordinator.hub.listSnapshots({ includeMain: false, includeReleased: true });
	}

	private getSelectedAgent(): AgentSnapshot | undefined {
		const list = this.getAgentList();
		if (list.length === 0) return undefined;
		const clamped = Math.max(0, Math.min(this.selectedIndex, list.length - 1));
		this.selectedIndex = clamped;
		return list[clamped];
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || this.keybindings.matches(data, "tui.select.cancel") || data === "q") {
			this.closeWith({ type: "close" });
			return;
		}

		if (data === "1") {
			this.tab = "live";
			this.tui.requestRender();
			return;
		}
		if (data === "2") {
			this.tab = "mail";
			this.tui.requestRender();
			return;
		}
		if (data === "3") {
			this.tab = "worktrees";
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "tab")) {
			const order: DashboardTab[] = ["live", "mail", "worktrees"];
			this.tab = order[(order.indexOf(this.tab) + 1) % order.length]!;
			this.tui.requestRender();
			return;
		}

		const list = this.tab === "worktrees" ? this.coordinator.hub.getWorktrees() : this.getAgentList();
		if (matchesKey(data, "up") || data === "k" || this.keybindings.matches(data, "tui.select.up")) {
			if (list.length > 0) this.selectedIndex = (this.selectedIndex - 1 + list.length) % list.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j" || this.keybindings.matches(data, "tui.select.down")) {
			if (list.length > 0) this.selectedIndex = (this.selectedIndex + 1) % list.length;
			this.tui.requestRender();
			return;
		}

		if (data === "r") {
			this.closeWith({ type: "refresh" });
			return;
		}

		if (this.tab === "worktrees") {
			const wts = this.coordinator.hub.getWorktrees();
			const entry = wts[Math.max(0, Math.min(this.selectedIndex, wts.length - 1))];
			if (!entry) return;
			const cleanId = entry.agentId.replace(/ \(prev\)$/, "");
			if (data === "m") {
				this.closeWith({ type: "merge", agentId: cleanId, worktree: entry.worktree });
			} else if (data === "c") {
				this.closeWith({ type: "clean", agentId: cleanId, worktree: entry.worktree });
			}
			return;
		}

		const selected = this.getSelectedAgent();
		if (!selected) return;

		if (data === "s" && selected.status !== "released") {
			this.closeWith({ type: "send", agentId: selected.id });
		} else if (data === "S" && selected.status !== "released") {
			this.closeWith({ type: "send", agentId: selected.id, steer: true });
		} else if (data === "x" && selected.status !== "released") {
			this.closeWith({ type: "abort", agentId: selected.id });
		} else if (data === "d" && selected.status !== "released") {
			this.closeWith({ type: "stop", agentId: selected.id });
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const boxWidth = Math.max(40, width);
		const innerW = boxWidth - 2;

		const padLine = (content: string): string => {
			const truncated = truncateToWidth(content, innerW);
			const vis = visibleWidth(truncated);
			return th.fg("border", "│") + truncated + " ".repeat(Math.max(0, innerW - vis)) + th.fg("border", "│");
		};

		const tabLabel = (id: DashboardTab, label: string) =>
			this.tab === id ? th.style(` ${label} `, { fg: "accent", bold: true }) : th.fg("muted", ` ${label} `);

		const lines: string[] = [];
		lines.push(th.fg("border", `╭${"─".repeat(innerW)}╮`));
		lines.push(
			padLine(
				` ${th.bold(th.fg("accent", "Multi-Agent Dashboard"))}   ${tabLabel("live", "[1] Live")} ${tabLabel("mail", "[2] Mail")} ${tabLabel("worktrees", "[3] Worktrees")}`,
			),
		);
		lines.push(th.fg("border", `├${"─".repeat(innerW)}┤`));

		if (this.tab === "live") {
			this.renderLiveTab(lines, padLine, innerW);
		} else if (this.tab === "mail") {
			this.renderMailTab(lines, padLine, innerW);
		} else {
			this.renderWorktreesTab(lines, padLine, innerW);
		}

		lines.push(th.fg("border", `├${"─".repeat(innerW)}┤`));
		const footerHint =
			this.tab === "worktrees"
				? " ↑↓ select · Tab/1-3 tabs · m merge · c force-clean · r refresh · Esc/q close"
				: " ↑↓ select · Tab/1-3 tabs · s send · S steer · x abort · d stop · r refresh · Esc/q close";
		lines.push(padLine(th.fg("dim", footerHint)));
		lines.push(th.fg("border", `╰${"─".repeat(innerW)}╯`));

		return lines;
	}

	private renderLiveTab(lines: string[], padLine: (s: string) => string, innerW: number): void {
		const th = this.theme;
		const agents = this.getAgentList();
		if (agents.length === 0) {
			lines.push(padLine(` ${th.fg("dim", "No subagents spawned in this session yet.")}`));
			lines.push(padLine(` ${th.fg("dim", 'Ask main to call agent_spawn, or run "/agents" after spawning.')}`));
			return;
		}

		const clampedIdx = Math.max(0, Math.min(this.selectedIndex, agents.length - 1));
		this.selectedIndex = clampedIdx;

		for (let i = 0; i < agents.length; i++) {
			const snap = agents[i]!;
			const cursor = i === clampedIdx ? th.fg("accent", "▶ ") : "  ";
			lines.push(padLine(` ${cursor}${formatAgentRow(snap, th, innerW - 4)}`));
		}

		const selected = agents[clampedIdx]!;
		lines.push(th.fg("border", `├${"─".repeat(innerW)}┤`));
		lines.push(
			padLine(
				` ${th.bold(selected.id)} ${th.fg("dim", `role:${selected.role}  model:${selected.model ?? "default"}  turns:${selected.usage.turns}  cost:$${selected.usage.cost.toFixed(4)}`)}`,
			),
		);
		lines.push(padLine(` ${th.fg("dim", `cwd: ${selected.cwd}`)}`));
		if (selected.sessionFile) {
			lines.push(padLine(` ${th.fg("dim", `log: ${selected.sessionFile}`)}`));
		}

		const activity = this.coordinator.hub.getActivity(selected.id, 10);
		lines.push(padLine(""));
		lines.push(padLine(` ${th.fg("muted", "Recent activity:")}`));
		if (activity.length === 0) {
			lines.push(padLine(`   ${th.fg("dim", "(none)")}`));
		} else {
			for (const item of activity) {
				const ts = new Date(item.timestamp).toLocaleTimeString();
				const kindColor = item.kind === "error" ? "error" : item.kind.startsWith("mail") ? "accent" : "dim";
				lines.push(padLine(`   ${th.fg("dim", ts)} ${th.fg(kindColor, `[${item.kind}]`)} ${item.summary}`));
			}
		}

		if (selected.lastOutput) {
			lines.push(padLine(""));
			lines.push(padLine(` ${th.fg("muted", "Last output preview:")}`));
			for (const rawLine of selected.lastOutput.split("\n").slice(0, 6)) {
				lines.push(padLine(`   ${rawLine}`));
			}
		}
	}

	private renderMailTab(lines: string[], padLine: (s: string) => string, _innerW: number): void {
		const th = this.theme;
		const history = this.coordinator.hub.getMailHistory(18);
		if (history.length === 0) {
			lines.push(padLine(` ${th.fg("dim", "No agent messages exchanged yet.")}`));
			return;
		}
		for (const env of history) {
			const ts = new Date(env.timestamp).toLocaleTimeString();
			const target = env.broadcast ? "*" : env.to.join(",");
			const color = env.effectiveDelivery === "steer" ? "warning" : env.effectiveDelivery === "followUp" ? "accent" : "muted";
			const body = env.content.replace(/\s+/g, " ").trim();
			lines.push(
				padLine(
					` ${th.fg("dim", ts)} ${th.fg("accent", env.from)}→${th.fg("accent", target)} ${th.fg(color, `[${env.effectiveDelivery}]`)} ${body}`,
				),
			);
		}
	}

	private renderWorktreesTab(lines: string[], padLine: (s: string) => string, _innerW: number): void {
		const th = this.theme;
		const wts = this.coordinator.hub.getWorktrees();
		if (wts.length === 0) {
			lines.push(padLine(` ${th.fg("dim", "No active or preserved worktrees in this session.")}`));
			return;
		}
		const clampedIdx = Math.max(0, Math.min(this.selectedIndex, wts.length - 1));
		this.selectedIndex = clampedIdx;

		for (let i = 0; i < wts.length; i++) {
			const entry = wts[i]!;
			const cursor = i === clampedIdx ? th.fg("accent", "▶ ") : "  ";
			const dirty = entry.worktree.dirty ? th.fg("warning", "dirty") : th.fg("success", "clean");
			const ahead = `+${entry.worktree.aheadCommits ?? 0} commits`;
			lines.push(
				padLine(
					` ${cursor}${th.fg("accent", entry.agentId)} (${entry.status})  ${entry.worktree.branch}  ${dirty}  ${th.fg("muted", ahead)}`,
				),
			);
		}

		const chosen = wts[clampedIdx]!;
		lines.push(padLine(""));
		lines.push(padLine(` ${th.fg("dim", `path: ${chosen.worktree.path}`)}`));
		lines.push(padLine(` ${th.fg("dim", `base: ${chosen.worktree.baseRef} (${chosen.worktree.baseCommit.slice(0, 8)})`)}`));
		if (chosen.worktree.diffStat) {
			for (const statLine of chosen.worktree.diffStat.split("\n").slice(0, 8)) {
				lines.push(padLine(`   ${statLine}`));
			}
		}
	}

	invalidate(): void {}

	dispose(): void {
		this.closed = true;
		this.unsubscribe();
	}
}

export async function openAgentsDashboard(
	ctx: ExtensionCommandContext | ExtensionContext,
	coordinator: MultiAgentCoordinator,
): Promise<void> {
	if (ctx.mode !== "tui") {
		const snaps = coordinator.hub.listSnapshots({ includeMain: false, includeReleased: true });
		const summary =
			snaps.length === 0
				? "No subagents."
				: snaps.map((s) => `${s.id}(${s.role}) [${s.status}] ${s.worktree ? s.worktree.branch : "shared"}`).join("\n");
		ctx.ui.notify(summary, "info");
		return;
	}

	let state: { tab: DashboardTab; selectedIndex: number } = { tab: "live", selectedIndex: 0 };

	while (true) {
		let overlayRef: AgentsDashboardOverlay | undefined;
		const action = await ctx.ui.custom<DashboardAction>(
			(tui, theme, keybindings, done) => {
				overlayRef = new AgentsDashboardOverlay(tui, theme, keybindings, coordinator, state, done);
				return overlayRef;
			},
			{
				overlay: true,
				overlayOptions: {
					anchor: "center",
					width: "90%",
					maxHeight: "85%",
					margin: 1,
				},
			},
		);

		if (overlayRef) {
			state = overlayRef.state;
		}
		if (!action || action.type === "close") return;

		if (action.type === "refresh") {
			const all = coordinator.hub.listSnapshots({ includeMain: false, includeReleased: true });
			await Promise.allSettled(all.map((a) => coordinator.refreshWorktreeStatus(a.id)));
			continue;
		}

		if (action.type === "send") {
			const msg = await ctx.ui.input(
				`${action.steer ? "Steer" : "Message"} @${action.agentId}:`,
				"Type instruction...",
			);
			if (msg?.trim()) {
				try {
					await coordinator.sendMail(MAIN_AGENT_ID, action.agentId, msg.trim(), {
						delivery: action.steer ? "steer" : "followUp",
						fromHuman: true,
					});
					ctx.ui.notify(`Sent to @${action.agentId}`, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
			}
			continue;
		}

		if (action.type === "abort") {
			await coordinator.hub.abortAgent(action.agentId);
			ctx.ui.notify(`Aborted @${action.agentId}`, "warning");
			continue;
		}

		if (action.type === "stop") {
			try {
				const res = await coordinator.stopAgent(action.agentId);
				const wtNote = res.worktreeResult ? ` (${res.worktreeResult.reason})` : "";
				ctx.ui.notify(`Released @${action.agentId}${wtNote}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
			continue;
		}

		if (action.type === "merge") {
			const mergeRes = await coordinator.worktreeManager.mergeWorktree(action.worktree, ctx.cwd);
			ctx.ui.notify(mergeRes.message, mergeRes.ok ? "info" : "error");
			await coordinator.refreshWorktreeStatus(action.agentId);
			continue;
		}

		if (action.type === "clean") {
			const ok = await ctx.ui.confirm(
				`Force remove worktree ${action.worktree.branch}?`,
				`This deletes ${action.worktree.path} and branch ${action.worktree.branch} even if dirty or unmerged.`,
			);
			if (ok) {
				const cleanRes = await coordinator.worktreeManager.cleanupWorktree(action.worktree, { force: true });
				action.worktree.removed = cleanRes.removed;
				action.worktree.preserved = cleanRes.preserved;
				coordinator.hub.updateWorktree(action.agentId, { removed: cleanRes.removed, preserved: cleanRes.preserved });
				ctx.ui.notify(`Worktree ${action.worktree.branch}: ${cleanRes.reason}`, "info");
			}
			continue;
		}
	}
}
