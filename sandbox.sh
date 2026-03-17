#!/bin/bash

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCHEDULER_URL="http://127.0.0.1:4000"
NCG_PROJECT_DIR="${NCG_PROJECT_DIR:-$SCRIPT_DIR/../ncg}"

# Colors for output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

usage() {
  cat << 'EOF'
Usage: ./sandbox.sh <command> [options]

Commands:
  up              Build images, clean NCG data, start stack
  down            Stop session containers, docker-compose down
  launch [opts]   Launch a new session; files created in /workspace persist after completion
  sessions        List all sessions
  logs <name>     Stream logs for a session
  status          Check health of both services
  workspace <name> [dest]   Copy session workspace files to dest (default: ./workspace-<name>)

Launch options:
  --name NAME          Session name (auto-generated if not provided)
  --workspace PATH     Working directory for the session (files persist after completion)
  --prompt TEXT        Prompt to execute
  --model MODEL        Claude model (appended to args)
  --mode auto|interactive  Execution mode (default: auto)
  --worktree           Enable worktree mode (flag only, no-op for now)
  -- EXTRA_ARGS        Additional arguments for claude command

Examples:
  ./sandbox.sh launch --workspace /tmp/test --prompt "List files"
  ./sandbox.sh launch --workspace /tmp/test --mode interactive
  ./sandbox.sh logs session-1
  ./sandbox.sh workspace session-1
EOF
  exit 1
}

cmd_up() {
  echo -e "${GREEN}Building Docker images...${NC}"

  # Build ncg-proxy if not already built
  if docker image inspect ncg-proxy:latest > /dev/null 2>&1; then
    echo -e "${GREEN}✓ ncg-proxy:latest already exists, skipping build${NC}"
  elif [ -d "$NCG_PROJECT_DIR" ]; then
    echo "Building ncg-proxy from $NCG_PROJECT_DIR..."
    if ! docker build -t ncg-proxy:latest "$NCG_PROJECT_DIR"; then
      echo -e "${YELLOW}Warning: Failed to build ncg-proxy${NC}"
      echo "Make sure the ncg project is ready at $NCG_PROJECT_DIR"
      exit 1
    fi
  else
    echo -e "${RED}Error: NCG project not found at $NCG_PROJECT_DIR${NC}"
    echo "Pull it from the sibling 'ncg' directory or set NCG_PROJECT_DIR"
    exit 1
  fi

  # Build scheduler image
  echo "Building sandbox-scheduler image..."
  docker build -t sandbox-scheduler:latest "$SCRIPT_DIR/scheduler"

  # Build container image
  echo "Building sandbox-claude image..."
  docker build -t sandbox-claude:latest "$SCRIPT_DIR/container"

  # Clean NCG data volume
  echo "Removing old NCG data volume..."
  docker volume rm clawback_ncg-data 2>/dev/null || true

  # Start stack
  echo "Starting docker-compose stack..."
  cd "$SCRIPT_DIR"
  docker compose up -d

  # Wait for scheduler to be healthy
  echo "Waiting for scheduler to be ready..."
  for i in {1..30}; do
    if curl -s "$SCHEDULER_URL/health" > /dev/null 2>&1; then
      echo -e "${GREEN}✓ Scheduler is ready${NC}"
      break
    fi
    if [ $i -eq 30 ]; then
      echo -e "${RED}✗ Scheduler failed to start${NC}"
      exit 1
    fi
    sleep 1
  done

  echo -e "${GREEN}Stack started successfully${NC}"
}

cmd_down() {
  echo "Stopping scheduler and containers..."
  cd "$SCRIPT_DIR"
  docker compose down
  echo -e "${GREEN}Stack stopped${NC}"
}

cmd_launch() {
  local name=""
  local workspace=""
  local prompt=""
  local model=""
  local mode="auto"
  local extra_args=""
  local use_worktree=""

  while [[ $# -gt 0 ]]; do
    case $1 in
      --name) name="$2"; shift 2 ;;
      --workspace) workspace="$2"; shift 2 ;;
      --prompt) prompt="$2"; shift 2 ;;
      --model) model="$2"; shift 2 ;;
      --mode) mode="$2"; shift 2 ;;
      --worktree) use_worktree="true"; shift ;;
      --) shift; extra_args="$@"; break ;;
      *) echo "Unknown option: $1"; usage ;;
    esac
  done

  if [ -z "$workspace" ]; then
    echo -e "${RED}Error: --workspace is required${NC}"
    exit 1
  fi

  # Build args array
  local args=()
  if [ -n "$model" ]; then
    args+=("--model" "$model")
  fi
  if [ -n "$extra_args" ]; then
    args+=("$extra_args")
  fi

  # Build request body
  local body="{\"workspace\":\"$workspace\",\"mode\":\"$mode\""
  if [ -n "$name" ]; then
    body+=",\"name\":\"$name\""
  fi
  if [ -n "$prompt" ]; then
    # Escape quotes in prompt
    prompt="${prompt//\"/\\\"}"
    body+=",\"prompt\":\"$prompt\""
  fi
  if [ ${#args[@]} -gt 0 ]; then
    body+=",\"args\":[$(printf '"%s",' "${args[@]}" | sed 's/,$//' )]"
  fi
  if [ -n "$use_worktree" ]; then
    body+=",\"useWorktree\":true"
  fi
  body+="}"

  # Create session
  response=$(curl -s -X POST "$SCHEDULER_URL/sessions" \
    -H "Content-Type: application/json" \
    -d "$body")

  session_id=$(echo "$response" | grep -o '"id":"[^"]*"' | cut -d'"' -f4)
  session_name=$(echo "$response" | grep -o '"name":"[^"]*"' | cut -d'"' -f4)

  if [ -z "$session_id" ]; then
    echo -e "${RED}Failed to create session:${NC}"
    echo "$response"
    exit 1
  fi

  echo -e "${GREEN}Session created:${NC} $session_name (ID: $session_id)"
}

cmd_sessions() {
  response=$(curl -s "$SCHEDULER_URL/sessions")

  if [ -z "$response" ] || [ "$response" = "[]" ]; then
    echo "No sessions found"
    return
  fi

  echo -e "${GREEN}Active Sessions:${NC}"
  echo "$response" | jq -r '.[] | "\(.name) | Status: \(.status) | Created: \(.createdAt)"'
}

cmd_logs() {
  local name="$1"

  if [ -z "$name" ]; then
    echo -e "${RED}Error: session name required${NC}"
    exit 1
  fi

  # Try to find session by name
  sessions=$(curl -s "$SCHEDULER_URL/sessions")
  session_id=$(echo "$sessions" | jq -r ".[] | select(.name==\"$name\") | .id" | head -1)

  if [ -z "$session_id" ]; then
    echo -e "${RED}Session not found: $name${NC}"
    exit 1
  fi

  # Get session details
  response=$(curl -s "$SCHEDULER_URL/sessions/$session_id")
  status=$(echo "$response" | jq -r '.status')
  container_id=$(echo "$response" | jq -r '.containerId')

  # Show output
  echo -e "${GREEN}Session: $name (Status: $status)${NC}"
  echo "---"
  echo "$response" | jq -r '.output'
  echo "---"

  # If running, stream docker logs
  if [ "$status" = "running" ] && [ -n "$container_id" ] && [ "$container_id" != "null" ]; then
    echo -e "${YELLOW}Streaming live logs (Ctrl+C to stop):${NC}"
    docker logs -f "$container_id" || true
  fi

  # Hint for completed/failed sessions
  if [ "$status" = "completed" ] || [ "$status" = "failed" ]; then
    echo -e "${YELLOW}Workspace files: ./sandbox.sh workspace $name${NC}"
  fi
}

cmd_workspace() {
  local name="$1"
  local dest="${2:-./workspace-${name}}"

  if [ -z "$name" ]; then
    echo -e "${RED}Error: session name required${NC}"
    exit 1
  fi

  # Get volume name from full session details
  local sessions session_id session vol_name
  sessions=$(curl -s "$SCHEDULER_URL/sessions")
  session_id=$(echo "$sessions" | jq -r ".[] | select(.name==\"$name\") | .id" | head -1)
  if [ -z "$session_id" ]; then
    echo -e "${RED}Error: session not found: $name${NC}"
    exit 1
  fi
  session=$(curl -s "$SCHEDULER_URL/sessions/$session_id")
  vol_name=$(echo "$session" | jq -r '.volumeName' 2>/dev/null)

  if [ -z "$vol_name" ] || [ "$vol_name" = "null" ]; then
    echo -e "${RED}Error: no workspace volume found for session: $name${NC}"
    exit 1
  fi

  mkdir -p "$dest"

  # Read from volume via a temporary reader container (docker cp doesn't read volumes directly)
  local tmp_ctr="workspace-reader-$$"
  docker create --name "$tmp_ctr" \
    --mount "type=volume,source=${vol_name},target=/workspace,readonly" \
    sandbox-claude:latest /bin/true > /dev/null 2>&1
  docker cp "${tmp_ctr}:/workspace/." "${dest}/"
  docker rm "$tmp_ctr" > /dev/null 2>&1

  echo -e "${GREEN}Workspace files copied to: $dest${NC}"
}

cmd_status() {
  echo "Checking scheduler..."
  if curl -s "$SCHEDULER_URL/health" > /dev/null 2>&1; then
    echo -e "${GREEN}✓ Scheduler is healthy${NC}"
  else
    echo -e "${RED}✗ Scheduler is not responding${NC}"
  fi

  echo "Checking ncg-proxy..."
  if curl -s "http://127.0.0.1:3100/health" > /dev/null 2>&1; then
    echo -e "${GREEN}✓ NCG Proxy is healthy${NC}"
  else
    echo -e "${YELLOW}⚠ NCG Proxy is not responding${NC}"
  fi
}

# Main
if [ $# -eq 0 ]; then
  usage
fi

cmd="$1"
shift || true

case "$cmd" in
  up) cmd_up ;;
  down) cmd_down ;;
  launch) cmd_launch "$@" ;;
  sessions) cmd_sessions ;;
  logs) cmd_logs "$@" ;;
  status) cmd_status ;;
  workspace) cmd_workspace "$@" ;;
  *) usage ;;
esac
