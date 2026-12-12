# pi-multi-agent

Lightweight in-process multi-agent mesh extension for [pi](https://pi.dev) built on the pi SDK (`createAgentSession`).

## Features

- **In-process SDK execution**: Sub-second startup, shared `ModelRuntime`, zero IPC overhead, automatic `PI_CODEMODE_MAX_WORKERS` bump (`maxActiveAgents + 2`).
- **Codemode-only by default**: Subagents run with `codemode` (`mode: "only"`) and strict tool allowlists; mesh tools use `exposure: "model-only"` so orchestration never deadlocks QuickJS codemode workers.
- **Minimal built-in roles + Markdown presets**:
  - `worker` (default): coding agent (`read`, `edit`, `write`, `bash`, `grep`, `find`, `ls` via `codemode`).
  - `scout`: read-only research agent (`read`, `grep`, `find`, `ls` + host's web search extension discovered dynamically, e.g. `pi-web-access`, via `codemode`).
  - Optional presets auto-loaded from `~/.pi/agent/agents/*.md` and trusted `.pi/agents/*.md`, with inline overrides on `agent_spawn`.
- **Direct P2P messaging & broadcast**: Any agent can message any other agent, `main`, or broadcast `*` with `followUp`, `steer`, or silent `inbox` delivery, protected by DFS wait-cycle deadlock detection and an auto-hop storm guard (`maxAutoHops = 6`).
- **Optional git worktree isolation**: `worktree: true` creates an isolated branch strictly from `HEAD` under `~/.pi/agent/worktrees/<repo-slug>/<session>/<agent-id>`. Clean untouched worktrees auto-remove on release; dirty or committed worktrees are preserved for merge/inspection.
- **Live observability & direct routing**:
  - Footer status summary + real-time widget above editor (throttled at 100ms), showing each agent's status, worktree branch, `model:thinkingLevel`, activity, context %, and cost.
  - `/agents` or `Alt+A` (override with `PI_MULTIAGENT_SHORTCUT`) interactive Dashboard Overlay (`Live`, `Mail`, `Worktrees` tabs).
  - Direct human routing in the main editor: `@agent-id <message>` (`followUp`), `!@agent-id <message>` (`steer`), `@* <message>` (broadcast). Replies to direct human messages render as instant TUI cards without waking `main` or polluting `main`'s LLM context. Non-matching `@file` mentions pass through to pi normally.
- **Lifecycle & auto-release**:
  - Resident idle TTL: **15m** (override with `ttlMinutes`, `0` disables timeout; protected while unread mail or active waiters exist).
  - Error/aborted TTL: **5m**.
  - Capacity cap: **6** active subagents with LRU eviction of oldest idle/errored agent.
  - Independent `.jsonl` logs saved under `<sessionDir>/subagents/<parentSessionId>/`; no automatic background respawn on `/resume`.

## Message delivery

- `inbox` (broadcast default) is silent. Progress reports, direct replies to a human and messages downgraded to inbox never advance or replace a wake chain.
- `followUp` (direct default) and `steer` wake an idle recipient, or buffer and flush together at the next turn boundary for a busy one so parallel agents see updates immediately without run-end replay storms. The chain follows the message Pi actually processes, not the last one queued. Use `replyTo` to follow a specific processed wake when several tasks overlap.
- After six automatic hops, further wake requests on that chain still arrive in the inbox, with one warning per chain. Human input resets the guard. Inspect mail with `/agents` or `Alt+A`.

## Tools

| Tool | Available On | Purpose |
|---|---|---|
| `agent_spawn` | `main` only | Spawn a resident subagent (`role`, `worktree`, `search`, `model`, `tools`, `task`, `ttlMinutes`) |
| `agent_stop` | `main` only | Release a subagent (`forceCleanupWorktree` optional) |
| `agent_send` | All agents | Direct or `*` broadcast messaging (`followUp` / `steer` / `inbox`) |
| `agent_wait` | All agents | Wait for agents to settle or reply (`replyTo`, `timeoutMs`, deadlock detection) |
| `agent_list` | All agents | List team snapshots or inspect one agent (`id`) with activity, mail, and worktree diff |

## Commands & Shortcuts

- `Alt+A` (customizable via `PI_MULTIAGENT_SHORTCUT`) / `/agents` — Open interactive Multi-Agent Dashboard
- `/agents toggle` — Collapse/expand the live widget above the editor
- `/agents stop <id> [--force]` / `/agents stop-all` — Release agent(s)
- `/agents send <id|*> <message>` — Send message directly from CLI command
- `/agents wt <merge|squash|clean> <id>` — Merge or force-remove an agent's worktree
- `@<id> <message>` / `!@<id> <message>` — Send directly to an agent from the main editor

## Installation

Install directly via pi:

```bash
pi install git:github.com/forbidden-game/pi-multi-agent
```

Or clone and symlink locally for development:

```bash
git clone https://github.com/forbidden-game/pi-multi-agent.git
ln -s "$(pwd)/pi-multi-agent" ~/.pi/agent/extensions/multi-agent
```

Then run `/reload` inside pi.

## Testing

```bash
npm test
```
