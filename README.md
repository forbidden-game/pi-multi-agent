# pi-multi-agent

Lightweight in-process multi-agent mesh extension for [pi](https://pi.dev) built on the pi SDK (`createAgentSession`).

## Features

- **In-process SDK execution**: Sub-second startup, low memory footprint, shared `ModelRuntime`, zero IPC overhead.
- **Codemode-only by default**: Every subagent runs with `codemode` (`mode: "only"`) and a minimal tool allowlist; built-in `scout` role adds the host's web search extension on demand.
- **Direct agent-to-agent messaging**: Full mesh P2P messaging and broadcast (`*`) with `followUp`, `steer`, and silent `inbox` delivery, plus cycle deadlock detection and auto-hop storm guards.
- **Optional git worktree isolation**: Create external worktrees strictly from `HEAD` under `~/.pi/agent/worktrees/<repo>/<session>/<agent>` for safe parallel edits; auto-removes clean worktrees and preserves dirty/unmerged work.
- **Live observability**: Footer summary, compact real-time widget above the editor, interactive `/agents` overlay (`Ctrl+Shift+A`) with Live / Mail / Worktree tabs, and direct `@agent-id <message>` input routing.
- **Lifecycle & auto-release**: Resident agents stay idle until idle TTL (default 15m), error TTL (default 5m), LRU capacity eviction (default 6 active), manual stop, or host session shutdown. Independent `.jsonl` session logs are preserved without auto-respawning on `/resume`.

## Installation

Symlink this repository into `~/.pi/agent/extensions/multi-agent`:

```bash
ln -s /home/eipi10/Work/pi-multi-agent ~/.pi/agent/extensions/multi-agent
```

Then run `/reload` inside pi.

## Testing

```bash
npm test
```
