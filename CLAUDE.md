# clawback

Docker-based orchestrator for Claude Code sessions.

## Architecture

```
sandbox.sh (CLI) → scheduler (:4000) → Docker API (unix socket)
                                      → ncg-proxy (:3100)

session container → ncg-proxy:3100/anthropic → api.anthropic.com
```

- **scheduler**: Express server managing session lifecycle — creates NCG sessions, launches containers, streams logs, handles rate-limit retries
- **ncg-proxy**: Transparent HTTP reverse proxy with per-session credential injection, identified by container source IP
- **session containers** (`sandbox-claude:latest`): Run `claude --dangerously-skip-permissions` with `ANTHROPIC_BASE_URL=http://ncg-proxy:3100/anthropic`

## Credential Flow

Session containers authenticate using Claude Code's native OAuth flow:

1. Scheduler receives `CLAUDE_CREDENTIALS_JSON` env var (full JSON from `~/.claude/.credentials.json`)
2. Scheduler passes it to each session container as `CLAUDE_CREDENTIALS_JSON`
3. `container/entrypoint.sh` writes it to `~/.claude/.credentials.json` inside the container
4. Claude Code reads it and uses OAuth natively

**To start the stack:**
```bash
export CLAUDE_CREDENTIALS_JSON="$(cat ~/.claude/.credentials.json)" && ./sandbox.sh up
```

> **Important**: `CLAUDE_CREDENTIALS_JSON` must be exported in the **same shell command** as `./sandbox.sh up` (or `docker compose up`). Environment variables do not persist between separate bash invocations in Claude Code. If sessions fail with a 401 authentication error, the stack was likely started without credentials — fix with:
> ```bash
> docker compose down && export CLAUDE_CREDENTIALS_JSON="$(cat ~/.claude/.credentials.json)" && docker compose up -d
> ```

## CLI

```
./sandbox.sh up              # build images, start stack
./sandbox.sh down            # stop everything
./sandbox.sh launch [opts]   # create a session
./sandbox.sh sessions        # list sessions
./sandbox.sh logs <name>     # show/stream session output
./sandbox.sh status          # health check
```

Launch options: `--name`, `--workspace PATH`, `--prompt TEXT`, `--model MODEL`, `--mode auto|interactive`

## NCG Integration (per session)

1. `POST /api/sessions {name}` — create NCG session
2. Launch container, wait for IP
3. `PATCH /api/sessions/:id {container_id, container_name, container_ip}` — register IP for routing

NCG source: `../ncg` (sibling directory), built as `ncg-proxy:latest`.

## Docker Sandbox Constraints

No bind mounts (except docker.sock), no named volumes. Solutions applied:
- **NCG data**: `tmpfs /app/data`
- **Session workspace**: `tmpfs /workspace` (in-memory)
- **Credentials**: env var passthrough (no file mounts)
- **Outbound HTTPS**: `https-proxy-agent` + proxy CA cert (`ncg/docker-sandbox-ca.pem`)
- **Custom networks**: Docker API requires `NetworkingConfig.EndpointsConfig` (not just `HostConfig.NetworkMode`)

See `../AGENT.md` for full constraint details.

## Build

```bash
# Build all images and start
./sandbox.sh up

# Or manually:
docker build -t ncg-proxy:latest ../ncg
docker build -t sandbox-claude:latest ./container
docker-compose up -d
```
