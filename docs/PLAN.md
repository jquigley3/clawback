# macro-claw: Docker Sandbox for Claude Code Sessions

## Context

Build a new project (`~/Developer/the-new-claw`) that orchestrates Docker-based Claude Code sessions with per-session credential injection via the existing NCG proxy. Similar to nanoclaw but without WhatsApp: sessions are launched via a scheduler REST API and a CLI tool. The scheduler manages workspace mounts, git worktrees, NCG session registration, OAuth token watching, and rate-limit retry queuing.

**Key NCG finding**: session containers must use `ANTHROPIC_BASE_URL=http://ncg-proxy:3100/anthropic` (NOT port 3001) for per-session injection. Port 3100 is the session-aware reverse proxy (uses source IP to look up sessions and inject credentials). Port 3001 is a simple passthrough that just injects the env API key.

---

## Directory Structure

```
~/Developer/the-new-claw/
├── container/
│   └── Dockerfile              # Claude Code session image
├── scheduler/
│   ├── Dockerfile
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── types.ts            # TypeScript interfaces
│       ├── docker.ts           # Docker API via /var/run/docker.sock
│       ├── ncg.ts              # NCG REST API client
│       ├── workspace.ts        # Path mapping + git worktree ops
│       ├── credentials.ts      # ~/.claude/.credentials.json watcher
│       ├── queue.ts            # Rate-limit retry queue
│       └── index.ts            # Express server + startup orchestration
├── sandbox.sh                  # CLI tool
└── docker-compose.yml
```

---

## Components

### `container/Dockerfile`

- Base: `node:22-slim`
- Installs: `git`, `ca-certificates`, `@anthropic-ai/claude-code` (global npm)
- **Entrypoint: `/bin/sh`** (not `claude` — allows `docker exec` for debugging)
- Non-root user `node`, `WORKDIR /workspace`
- Build tag: `sandbox-claude:latest`

### `scheduler/src/types.ts`

```typescript
type SessionStatus = 'starting' | 'running' | 'completed' | 'failed' | 'rate_limited' | 'queued' | 'stopped';

interface Session {
  id: string;                     // UUID
  name: string;                   // user-provided or auto-generated slug
  ncgSessionId: string | null;
  containerId: string | null;
  containerName: string;          // "sandbox-<name>"
  status: SessionStatus;
  mode: 'auto' | 'interactive';
  prompt: string | null;
  args: string[];
  workspaceHostPath: string | null;
  worktreeHostPath: string | null;
  worktreeCreated: boolean;
  output: string;
  exitCode: number | null;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
  retryCount: number;
}

interface CreateSessionRequest {
  name?: string;
  workspace?: string;
  prompt?: string;
  args?: string[];
  mode?: 'auto' | 'interactive';
}
```

### `scheduler/src/docker.ts`

Communicates with Docker via Unix socket `/var/run/docker.sock` using Node's built-in `http` module with `socketPath` option. No external Docker library.

**Key functions:**

- `getSelfContainerId(): string` — parse `/proc/self/cgroup` for 64-char hex container ID; fallback to `process.env.HOSTNAME` (Docker sets this)
- `getSelfMounts(): Promise<Mount[]>` — `GET /containers/{id}/json` → `.Mounts[]`
- `launchContainer(opts): Promise<string>` — `POST /containers/create` then `/start`; returns container ID. Container config includes:
  - `Image: 'sandbox-claude:latest'`
  - `Cmd` for auto mode: `['/bin/sh', '-c', 'claude --dangerously-skip-permissions -p "..." --output-format stream-json EXTRA_ARGS']`
  - `Cmd` for interactive mode: `['sleep', 'infinity']`
  - `Env: ['ANTHROPIC_BASE_URL=http://ncg-proxy:3100/anthropic', 'ANTHROPIC_API_KEY=placeholder']`
  - `HostConfig.Binds: ['<hostPath>:/workspace']`
  - `HostConfig.NetworkMode: 'sandbox-net'`
  - `Labels: {'sandbox.managed': 'true'}`
  - `WorkingDir: '/workspace'`
- `getContainerIp(id): Promise<string>` — `.NetworkSettings.Networks['sandbox-net'].IPAddress`
- `streamLogs(id, onData, onEnd): void` — `GET /containers/{id}/logs?follow=1&stdout=1&stderr=1`; parse Docker's 8-byte multiplexed log framing (1 byte type + 3 zero bytes + 4-byte big-endian size)
- `waitForContainer(id): Promise<number>` — `POST /containers/{id}/wait`; returns exit code
- `stopContainer(id): Promise<void>`, `removeContainer(id): Promise<void>`
- `listManagedContainers(): Promise<ContainerSummary[]>` — `GET /containers/json?filters={"label":["sandbox.managed=true"]}`

### `scheduler/src/ncg.ts`

HTTP client for `http://ncg-proxy:3100` (env: `NCG_URL`).

- `createNcgSession(name): Promise<{id, name}>`
- `updateNcgSession(id, {container_id, container_name, container_ip})`
- `stopNcgSession(id)`
- `ensureOauthInjector(token: string)` — GET `/api/injectors/oauth-global`; if 404 POST; if exists PATCH
- `assignOauthInjector(ncgSessionId: string)` — `POST /api/injectors/oauth-global/assignments {session_id}`
- `listNcgSessions(): Promise<NcgSession[]>`

NCG auto-assigns `anthropic-default` injector (API key) when creating a session. For OAuth mode, additionally assign `oauth-global` which overrides injection for the same route via upsert.

### `scheduler/src/workspace.ts`

- `buildPathMap(mounts: Mount[]): PathMap` — builds `{hostToInternal, internalToHost}` maps from scheduler's Docker mount array + `WORKSPACES_HOST_PATH` env var
- `translateToInternal(hostPath, map): string` — convert user-provided host path to scheduler-internal path for filesystem ops
- `translateToHost(internalPath, map): string` — inverse; used when constructing Docker volume args
- `isGitRepo(internalPath): boolean` — `git -C <path> rev-parse --git-dir` via `spawnSync`
- `createWorktree(opts): Promise<{worktreeInternalPath, worktreeHostPath}>` — `git -C <workspace> worktree add <workspace>/.worktrees/<name> -b <name>`; worktree stays inside the already-mounted workspace tree so no extra mount translation needed
- `removeWorktree(workspacePath, worktreePath)` — `git worktree remove --force`
- `mergeWorktree(opts): Promise<{status: 'fast-forward'|'merge'|'conflict', message: string}>` — try `merge --ff-only`, fall back to `merge`, if conflict leave in conflict state and warn; then cleanup worktree + branch

### `scheduler/src/credentials.ts`

- Credentials file: `/mnt/claude-credentials/.credentials.json` (mounted from `~/.claude`)
- Parse `claudeAiOAuthToken` field (or `oauthToken` / `access_token` as fallbacks)
- `readCurrentToken(): string | null`
- `startCredentialWatcher(onChange): FSWatcher` — `fs.watch()` on file; re-read and call onChange if token changed

### `scheduler/src/queue.ts`

In-memory retry queue for rate-limited sessions.

- Single global `retryAfter: Date` applies to all queued sessions (shared API key)
- `enqueue(sessionId, retryAfterMs, request)` — add to queue; update global retryAfter if this would retry later
- `scheduleCheck()` — setTimeout to globalRetryAfter; fire callback to re-launch
- Backoff when no retry-after: start 60s, multiply 2x per retry, cap at 240s

Rate limit detection (in session output):
```typescript
function detectRateLimit(output: string): {isRateLimited: boolean, retryAfterMs: number}
// Parse each line as JSON (--output-format stream-json)
// Look for obj.type === 'error' && obj.error.type in ['rate_limit_error', 'overloaded_error']
// Extract obj.error.retry_after_ms or use backoff
```

### `scheduler/src/index.ts`

Express server on port 4000.

**Startup sequence:**
1. Build host path map from own Docker mounts
2. Read OAuth token; call `ensureOauthInjector()` if present
3. Start credential watcher → update NCG injector on changes
4. Scan existing `sandbox-` containers and rebuild partial session state
5. Start Express

**Routes:**
- `GET /health` → `{ok: true}`
- `POST /sessions` → validate, translate workspace, optionally create worktree, create NCG session, launch container, register with NCG (async), return 202 `{id, name, status: 'starting'}`
- `GET /sessions` → array of all sessions
- `GET /sessions/:id` → single session with full output
- `DELETE /sessions/:id` → stop container, update NCG, remove worktree

**Background session lifecycle (after launch):**
1. Wait 200ms, get container IP, update NCG session registration
2. Assign OAuth injector if in OAuth mode
3. Stream docker logs → accumulate in session.output (cap at 256KB)
4. On container exit: check exit code + detect rate limit
5. If rate limited → enqueue for retry
6. If other failure → mark failed, no retry
7. If success → if worktree: call mergeWorktree, update session with merge result
8. Update NCG session status

**Periodic scan (every 60s):** reconcile running `sandbox-` containers with NCG.

### `docker-compose.yml`

```yaml
services:
  ncg-proxy:
    image: ncg-proxy:latest
    container_name: ncg-proxy
    networks: [sandbox-net]
    ports: ["3100:3100"]
    environment:
      - ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY:-}
    volumes:
      - ncg-data:/app/data

  scheduler:
    build: ./scheduler
    image: sandbox-scheduler:latest
    container_name: sandbox-scheduler
    networks: [sandbox-net]
    ports: ["4000:4000"]
    environment:
      - NCG_URL=http://ncg-proxy:3100
      - ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY:-}
      - WORKSPACES_HOST_PATH=${WORKSPACES_HOST_PATH:-/Users/josh/Developer}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ${WORKSPACES_HOST_PATH:-/Users/josh/Developer}:/mnt/workspaces
      - ${HOME}/.claude:/mnt/claude-credentials:ro
    depends_on: [ncg-proxy]

networks:
  sandbox-net:
    name: sandbox-net

volumes:
  ncg-data:
```

Session containers are launched dynamically by the scheduler via Docker API, connected to `sandbox-net`.

### `sandbox.sh`

```
./sandbox.sh up              # build all images, delete ncg-data volume, start stack
./sandbox.sh down            # stop session containers, docker-compose down
./sandbox.sh launch [opts]   # POST /sessions, print session name
./sandbox.sh sessions        # GET /sessions, print table
./sandbox.sh logs <name>     # GET /sessions/<name> output; if running: docker logs -f
./sandbox.sh status          # check /health on both services
```

`up` steps:
1. `docker build -t ncg-proxy:latest ~/Developer/skiplevel-projects/ncg/`
2. `docker build -t sandbox-claude:latest ./container/`
3. `docker volume rm sandbox_ncg-data 2>/dev/null || true` (fresh database each time)
4. `docker-compose up -d`
5. Poll `http://127.0.0.1:4000/health` for up to 30s

`launch` options: `--name NAME`, `--workspace PATH`, `--prompt TEXT`, `--model MODEL` (appended to args), `--mode auto|interactive`, `-- EXTRA_ARGS...`

---

## Critical Implementation Notes

### Docker Volume Mount Translation

The scheduler runs with `-v /Users/josh/Developer:/mnt/workspaces`. When a user says `workspace=/Users/josh/Developer/my-project`:
- Scheduler reads/writes files at `/mnt/workspaces/my-project` (internal path)
- Docker `docker run -v X:/workspace` needs **host path**: `/Users/josh/Developer/my-project`
- `WORKSPACES_HOST_PATH` env var (set in docker-compose) is the key for the reverse translation

Worktrees go at `<workspace>/.worktrees/<session-name>` — inside the already-mounted workspace tree so no extra mount translation needed.

### NCG Integration Flow (per session)
1. `POST /api/sessions {name}` → NCG auto-grants `anthropic-default` (API key injection)
2. Launch container; get container IP
3. `PATCH /api/sessions/:id {container_id, container_name, container_ip}` → now NCG can identify requests by source IP
4. If OAuth mode: `POST /api/injectors/oauth-global/assignments {session_id}` → overrides `anthropic-default` with OAuth token for this session (upsert on route conflict)

### OAuth Token Field

Parse `~/.claude/.credentials.json` checking these fields in order: `claudeAiOAuthToken`, `oauthToken`, `access_token`. The exact field name is uncertain; parse all candidates.

### Rate Limiting Backoff Values

| Attempt | Delay |
|---------|-------|
| 1st retry | 60s |
| 2nd retry | 120s |
| 3rd+ retry | 240s (cap) |

---

## Testing Sequence

### Step 1: Basic stack launch
```bash
cd ~/Developer/the-new-claw
./sandbox.sh up
./sandbox.sh status  # both services healthy
```

### Step 2: Simple auto session (non-git workspace)
```bash
mkdir -p /tmp/test-workspace
echo "# Hello" > /tmp/test-workspace/README.md
./sandbox.sh launch \
  --workspace /tmp/test-workspace \
  --prompt "Describe all files in your current workspace" \
  --model claude-haiku-4-5-20251001
./sandbox.sh sessions
./sandbox.sh logs <session-name>
```
Expected: session completes, output describes README.md

### Step 3: Workspace modification test
```bash
./sandbox.sh launch \
  --workspace /tmp/test-workspace \
  --prompt "Create a file called hello.txt with the content 'hello from claude'" \
  --model claude-haiku-4-5-20251001
# Verify file was created: ls /tmp/test-workspace
```

### Step 4: Git repo worktree test
```bash
cd /tmp && git init test-repo && cd test-repo
echo "initial" > file.txt && git add . && git commit -m "init"
./sandbox.sh launch \
  --workspace /tmp/test-repo \
  --prompt "Add a file called notes.txt with content 'added by claude'" \
  --model claude-haiku-4-5-20251001
# After completion: check git log, file.txt + notes.txt in main branch
git -C /tmp/test-repo log --oneline
```

### Step 5: Workspace isolation confirmation
```bash
# Launch two sessions with different workspaces; verify each sees its own content
```

---

## Implementation Order

1. `container/Dockerfile` + build + smoke test (`docker run --rm sandbox-claude /bin/sh -c "claude --version"`)
2. `scheduler/src/types.ts`
3. `scheduler/src/docker.ts` (self-ID + mounts + launch + logs + wait)
4. `scheduler/src/ncg.ts`
5. `scheduler/src/workspace.ts`
6. `scheduler/src/credentials.ts`
7. `scheduler/src/queue.ts`
8. `scheduler/src/index.ts` (wire everything together)
9. `scheduler/Dockerfile` + `scheduler/package.json` + `scheduler/tsconfig.json`
10. `docker-compose.yml`
11. `sandbox.sh`
12. End-to-end test → iterate until all 5 test steps pass
