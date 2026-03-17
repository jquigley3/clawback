# clawback

Docker-based orchestrator for Claude Code sessions with per-session credential injection.

## What it does

clawback runs multiple isolated Claude Code sessions in Docker containers, each with its own workspace volume, credentials, and retry logic. A lightweight scheduler (Express/TypeScript) manages container lifecycle, routes each session's API traffic through a credential-injecting proxy (ncg), and automatically retries sessions that hit Anthropic rate limits.

## Architecture

```
sandbox.sh (CLI) → scheduler (:4000) → Docker API (unix socket)
                                      → ncg-proxy (:3100)

session container → ncg-proxy:3100/anthropic → api.anthropic.com
```

- **scheduler**: Express server on port 4000. Manages session lifecycle — creates NCG sessions, launches containers, streams logs, handles rate-limit retries, watches OAuth credentials.
- **ncg-proxy**: Transparent HTTP reverse proxy. Identifies each session container by source IP and injects the correct credentials per request.
- **session containers** (`sandbox-claude:latest`): Run `claude --dangerously-skip-permissions` with `ANTHROPIC_BASE_URL=http://ncg-proxy:3100/anthropic`.

## Features

- **Per-session credential injection** — each container's API traffic is routed through ncg-proxy, which injects OAuth tokens or API keys by source IP
- **Workspace persistence** — each session gets a dedicated Docker volume; files survive container exit and can be copied out with `./sandbox.sh workspace`
- **Rate-limit retry with exponential backoff** — sessions automatically requeue at 60s / 120s / 240s on `rate_limit_error` or `overloaded_error`
- **OAuth token hot-reload** — scheduler watches `~/.claude/.credentials.json` and updates the ncg injector on change
- **Git worktree isolation** — optionally run sessions in an isolated branch, auto-merged back on completion (pass `--worktree`)
- **REST API** — full session lifecycle via HTTP; `sandbox.sh` is a thin curl wrapper

## Requirements

- Docker + Docker Compose v2
- Claude Code CLI: `npm install -g @anthropic-ai/claude-code`
- [ncg proxy](https://github.com/[placeholder]/ncg) — sibling repo, built as `ncg-proxy:latest`
- Claude account with OAuth credentials at `~/.claude/.credentials.json`

## Quick Start

```bash
# 1. Export credentials
export CLAUDE_CREDENTIALS_JSON="$(cat ~/.claude/.credentials.json)"

# 2. Build images and start the stack
./sandbox.sh up

# 3. Verify health
./sandbox.sh status

# 4. Launch a session
./sandbox.sh launch \
  --workspace /tmp/test \
  --prompt "List all files in the workspace" \
  --model claude-haiku-4-5-20251001

# 5. Check output
./sandbox.sh sessions
./sandbox.sh logs <session-name>

# 6. Copy workspace files out (after completion)
./sandbox.sh workspace <session-name> ./output

# 7. Stop the stack
./sandbox.sh down
```

> **Important**: `CLAUDE_CREDENTIALS_JSON` must be exported in the same shell command as `./sandbox.sh up`. Environment variables do not persist between separate shell invocations in all environments. If sessions fail with 401, restart the stack with credentials set:
> ```bash
> docker compose down && export CLAUDE_CREDENTIALS_JSON="$(cat ~/.claude/.credentials.json)" && docker compose up -d
> ```

## CLI Reference

```
./sandbox.sh <command> [options]
```

| Command | Description |
|---------|-------------|
| `up` | Build all images, clean NCG data, start the stack |
| `down` | Stop session containers and docker-compose |
| `launch [opts]` | Create and start a new session |
| `sessions` | List all sessions with status |
| `logs <name>` | Show session output; stream live logs if still running |
| `workspace <name> [dest]` | Copy session workspace files to `dest` (default: `./workspace-<name>`) |
| `status` | Health check for scheduler and ncg-proxy |

### `launch` options

| Flag | Description |
|------|-------------|
| `--name NAME` | Session name (auto-generated if omitted) |
| `--workspace PATH` | Working directory for the session (required) |
| `--prompt TEXT` | Prompt to execute |
| `--model MODEL` | Claude model ID |
| `--mode auto\|interactive` | Execution mode (default: `auto`) |
| `--worktree` | Enable git worktree isolation |
| `-- EXTRA_ARGS` | Additional arguments passed to `claude` |

### Examples

```bash
# Simple run
./sandbox.sh launch --workspace /tmp/myproject --prompt "Describe the codebase"

# Specific model
./sandbox.sh launch --workspace /tmp/myproject --prompt "Add tests" --model claude-opus-4-5

# Interactive (attach via docker exec)
./sandbox.sh launch --workspace /tmp/myproject --mode interactive
docker exec -it sandbox-<name> /bin/sh

# Extra claude flags
./sandbox.sh launch --workspace /tmp/myproject --prompt "Run audit" -- --verbose
```

## Workspace Persistence

Each session writes to a Docker volume named `workspace-<session-name>`. Files created or modified during the session persist after the container exits.

To retrieve files after a session completes:

```bash
./sandbox.sh workspace my-session ./output
# Files are now in ./output/
```

## Rate Limiting

Sessions running in `auto` mode parse `--output-format stream-json` output. When a `rate_limit_error` or `overloaded_error` is detected, the session is automatically requeued:

| Retry attempt | Delay |
|---------------|-------|
| 1st | 60s |
| 2nd | 120s |
| 3rd+ | 240s (cap) |

## Development

```bash
# Build the scheduler TypeScript
cd scheduler
npm install
npm run build

# Build individual Docker images
docker build -t ncg-proxy:latest ../ncg
docker build -t sandbox-scheduler:latest ./scheduler
docker build -t sandbox-claude:latest ./container

# Or build everything and start
./sandbox.sh up
```

### Scheduler source layout

```
scheduler/src/
├── index.ts        # Express server, session lifecycle, routes
├── docker.ts       # Docker API client (unix socket, no library)
├── ncg.ts          # NCG REST API client
├── workspace.ts    # Path mapping, git worktree ops
├── credentials.ts  # OAuth token watcher
├── queue.ts        # Rate-limit retry queue
└── types.ts        # TypeScript interfaces
```

### Environment variables (docker-compose)

| Variable | Default | Description |
|----------|---------|-------------|
| `CLAUDE_CREDENTIALS_JSON` | — | Full JSON from `~/.claude/.credentials.json` |
| `ANTHROPIC_API_KEY` | — | API key fallback if no OAuth credentials |
| `WORKSPACES_HOST_PATH` | `/Users/josh/Developer` | Host path mapped into the scheduler |
| `NCG_URL` | `http://ncg-proxy:3100` | NCG proxy URL |

## License

MIT
