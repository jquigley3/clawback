# The-New-Claw Tutorial: Running Claude Code in Docker Sandboxes

## Prerequisites

Before you start, ensure you have:

1. **Docker & Docker Compose** installed and running
2. **Claude Code CLI** (will be installed in container, but your host needs `claude` available)
3. **Anthropic API Key** (set as `ANTHROPIC_API_KEY`)
4. **The-new-claw repository** cloned to `~/Developer/the-new-claw`

Check you have everything:
```bash
docker --version          # Should show Docker 20.10+
docker-compose --version  # Should show Docker Compose
claude --version          # Should show Claude Code version
echo $ANTHROPIC_API_KEY   # Should print your API key (don't share!)
```

---

## Step 1: Clone/Access the-new-claw

```bash
cd ~/Developer
ls -la the-new-claw/
```

You should see:
```
container/          # Docker image for sessions
scheduler/          # Orchestrator service
docker-compose.yml  # Service definitions
sandbox.sh          # CLI tool
README.md
```

---

## Step 2: Understand the Architecture

The system runs two Docker services:

```
┌─────────────────────────────────────────┐
│      Your Host Machine (~/Developer)    │
├──────────────┬──────────────────────────┤
│ docker-compose.yml                      │
│  ├─ ncg-proxy:3100    (credential mgr)  │
│  └─ scheduler:4000    (orchestrator)    │
└──────────────┬──────────────────────────┘
               │
      ┌────────┴────────┐
      │                 │
   workspace mounts     ~/.claude
   (/Users/josh/Dev)    (credentials)
      │
      ▼
   ┌─────────────────────┐
   │ Session Containers  │
   │ (sandbox-claude)    │
   │                     │
   │ Each has /workspace │
   │ mounted with your   │
   │ actual project code │
   └─────────────────────┘
```

- **ncg-proxy**: Injects API credentials on-the-fly (port 3100)
- **scheduler**: Manages container lifecycle via REST API (port 4000)
- **Session containers**: Isolated Claude Code environments

---

## Step 3: Start the Stack

```bash
cd ~/Developer/the-new-claw

# Start all services
./sandbox.sh up
```

This will:
1. Build `sandbox-claude:latest` Docker image
2. Create network `sandbox-net`
3. Start ncg-proxy and scheduler
4. Wait ~30 seconds for scheduler to be ready

**Expected output:**
```
✓ ncg-proxy:latest already exists, skipping build
Building sandbox-claude image...
...
✓ Scheduler is ready
Stack started successfully
```

Verify both services are healthy:
```bash
./sandbox.sh status
```

Expected:
```
✓ Scheduler is healthy
✓ NCG Proxy is healthy
```

---

## Step 4: Launch Your First Session

Let's run Claude Code on any project in `~/Developer`:

### Option A: Non-Git Project

```bash
# Create a simple test project
mkdir -p ~/Developer/my-project
echo "# My Project" > ~/Developer/my-project/README.md
echo "console.log('hello')" > ~/Developer/my-project/app.js

# Launch a Claude session on it
cd ~/Developer/the-new-claw
./sandbox.sh launch \
  --workspace ~/Developer/my-project \
  --prompt "Analyze the files in this workspace and suggest improvements" \
  --model claude-haiku-4-5-20251001
```

**Output:**
```
Session created: session-1234567890 (ID: abc-def-123...)
```

### Option B: Git Repository

```bash
# Create a git repo with history
mkdir -p ~/Developer/my-repo
cd ~/Developer/my-repo
git init
echo "initial content" > file.txt
git add . && git commit -m "initial"

# Launch session - it will auto-create a worktree
cd ~/Developer/the-new-claw
./sandbox.sh launch \
  --workspace ~/Developer/my-repo \
  --prompt "Add a new feature: create a greeting function" \
  --model claude-haiku-4-5-20251001
```

**What happens with git repos:**
- Claude Code runs in an isolated branch (worktree)
- Changes stay in the worktree, not your main branch
- On success, it auto-merges back to main
- Git history is preserved

---

## Step 5: Monitor Your Session

### List all sessions:
```bash
./sandbox.sh sessions
```

**Output:**
```
Active Sessions:
my-project-1 | Status: running | Created: 2026-03-17T03:00:00.000Z
my-project-2 | Status: completed | Created: 2026-03-17T03:05:00.000Z
```

### View session output in real-time:
```bash
./sandbox.sh logs my-project-1
```

Shows:
- Claude Code initialization message
- Step-by-step tool usage
- File changes and results
- Final summary

### Get detailed session info via REST API:
```bash
# List all sessions as JSON
curl http://127.0.0.1:4000/sessions | jq

# Get specific session
curl http://127.0.0.1:4000/sessions/<session-id> | jq
```

---

## Step 6: Retrieve Results

After your session completes (check status):

```bash
./sandbox.sh logs my-project-1
```

Results will show in the output. If Claude modified files:

```bash
# For non-git projects - files are modified in place
cat ~/Developer/my-project/app.js  # Should have Claude's changes

# For git repos - check the main branch (auto-merged)
cd ~/Developer/my-repo
git log --oneline  # Should show new commits
git show HEAD      # See what Claude changed
```

---

## Step 7: Advanced Usage

### Run with Custom Model

```bash
./sandbox.sh launch \
  --workspace ~/Developer/my-project \
  --prompt "Your prompt" \
  --model claude-opus-4-6  # Use different model
```

### Run in Interactive Mode

```bash
./sandbox.sh launch \
  --workspace ~/Developer/my-project \
  --mode interactive
```

Then attach to the container:
```bash
docker exec -it sandbox-my-project /bin/sh
```

### Pass Extra Claude Arguments

```bash
./sandbox.sh launch \
  --workspace ~/Developer/my-project \
  --prompt "Your prompt" \
  -- --dangerously-skip-permissions --verbose
```

(Everything after `--` gets passed to claude)

### Custom Session Name

```bash
./sandbox.sh launch \
  --name my-special-session \
  --workspace ~/Developer/my-project \
  --prompt "Your prompt"
```

---

## Step 8: Stop & Cleanup

### Stop a specific session:
```bash
curl -X DELETE http://127.0.0.1:4000/sessions/<session-id>
```

Or view and delete via REST:
```bash
./sandbox.sh logs <name>  # Get the ID
curl -X DELETE http://127.0.0.1:4000/sessions/<id>
```

### Stop entire stack:
```bash
cd ~/Developer/the-new-claw
./sandbox.sh down
```

This stops all containers but preserves data. Next `./sandbox.sh up` will recreate everything.

---

## Step 9: Troubleshooting

### "Path not found" error
**Problem:** `Cannot translate host path: /tmp/test`

**Solution:** Workspaces must be under `~/Developer` (the default mount). Use:
```bash
mv /tmp/test ~/Developer/test
./sandbox.sh launch --workspace ~/Developer/test ...
```

### "Invalid API key" in session output
**Problem:** Session shows "Invalid API key · Fix external API key"

**Solution:** Make sure `ANTHROPIC_API_KEY` is set:
```bash
export ANTHROPIC_API_KEY="sk-ant-your-key-here"
./sandbox.sh up  # Restart with the key
```

### Container won't start
**Problem:** Session status is "failed" immediately

**Check logs:**
```bash
docker logs sandbox-scheduler | tail -50
```

Common issues:
- Docker socket not accessible: `ls -la /var/run/docker.sock`
- Network name conflict: `docker network ls | grep sandbox-net`

### Sessions are slow
**Problem:** First session takes a while

**Note:** First session builds the Docker image (~20 seconds). Subsequent sessions are faster. This is normal.

---

## Step 10: Real-World Workflow Examples

### Example 1: Code Review & Refactoring
```bash
cd ~/Developer/the-new-claw

# Review an existing codebase
./sandbox.sh launch \
  --workspace ~/Developer/my-app \
  --prompt "Review this codebase for security issues and suggest refactorings" \
  --model claude-opus-4-6

# Later, check what it changed
./sandbox.sh logs <session-name>
cd ~/Developer/my-app && git diff  # (if it's a git repo)
```

### Example 2: Multi-Step Feature Development
```bash
# Session 1: Design
./sandbox.sh launch \
  --name design-phase \
  --workspace ~/Developer/feature-branch \
  --prompt "Design a user authentication system with the following requirements: ..."

# Review the design
./sandbox.sh logs design-phase

# Session 2: Implementation (in git branch)
cd ~/Developer
git checkout -b feature/auth
./sandbox.sh launch \
  --name impl-phase \
  --workspace ~/Developer/feature-branch \
  --prompt "Implement the authentication system designed in design-phase"

# Check results
git log --oneline | head -5
```

### Example 3: Batch Processing Multiple Projects
```bash
for project in ~/Developer/proj-{1..5}; do
  echo "Processing $project..."
  ./sandbox.sh launch \
    --workspace "$project" \
    --prompt "Run tests and report results" \
    --model claude-haiku-4-5-20251001
  sleep 5
done

# Monitor all
./sandbox.sh sessions
```

---

## Step 11: Monitoring & Debugging

### View scheduler logs:
```bash
docker logs sandbox-scheduler -f
```

### View ncg-proxy logs:
```bash
docker logs ncg-proxy -f
```

### Inspect session container:
```bash
docker ps -a | grep sandbox-
docker inspect <container-id>
```

### Check Docker network:
```bash
docker network inspect sandbox-net
```

---

## Quick Reference: All Commands

```bash
cd ~/Developer/the-new-claw

# Stack Management
./sandbox.sh up              # Start all services
./sandbox.sh down            # Stop all services
./sandbox.sh status          # Health check

# Session Management
./sandbox.sh launch [opts]   # Create new session
./sandbox.sh sessions        # List all sessions
./sandbox.sh logs <name>     # View session output

# Launch Options
--workspace PATH             # Project to work on (required)
--prompt "TEXT"              # What to tell Claude
--model MODEL                # Claude model to use
--name NAME                  # Custom session name
--mode auto|interactive      # Execution mode
-- EXTRA_ARGS                # Pass to claude command
```

---

## Environment Variables

Set these before `./sandbox.sh up`:

```bash
# Your Anthropic API key (required for real API calls)
export ANTHROPIC_API_KEY="sk-ant-..."

# Where workspaces are located (default: ~/Developer)
export WORKSPACES_HOST_PATH="$HOME/Developer"

# NCG proxy URL (usually don't change)
export NCG_URL="http://ncg-proxy:3100"
```

---

## What Happens Behind the Scenes

When you run `./sandbox.sh launch --workspace ~/Developer/my-project --prompt "..."`:

1. **REST API Call** → POST http://127.0.0.1:4000/sessions with your request
2. **Path Translation** → Converts `~/Developer/my-project` to Docker-internal path
3. **Git Check** → If it's a git repo, creates a worktree for isolation
4. **NCG Session** → Creates session in credential manager (port 3100)
5. **Container Launch** → Starts `sandbox-claude` image with mounted workspace
6. **Claude Invocation** → Runs `claude --dangerously-skip-permissions -p "..." ...`
7. **Output Capture** → Streams JSON output back to scheduler
8. **Auto-Cleanup** → On success, merges worktree back to main branch
9. **Rate Limit Handling** → Automatically retries if rate-limited (60s → 120s → 240s)

---

## Next Steps

1. ✅ Start the stack: `./sandbox.sh up`
2. ✅ Launch your first session: `./sandbox.sh launch --workspace ~/Developer/my-project ...`
3. ✅ Monitor in real-time: `./sandbox.sh logs <name>`
4. ✅ Check results in your project folder
5. ✅ Iterate with different prompts and models

You now have a complete system for running Claude Code on any project in isolation with automatic credential management, git support, and rate-limit handling!
