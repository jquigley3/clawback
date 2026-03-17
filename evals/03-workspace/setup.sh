#!/bin/bash
# Pre-flight for 03-workspace: stack up, clean prior session state
set -e

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

echo "Ensuring stack is running with valid credentials..."
docker compose down 2>/dev/null || true
./sandbox.sh up

# Clean up any leftover eval-03 session + volume
SESSION_ID=$(curl -sf http://localhost:4000/sessions 2>/dev/null | \
  python3 -c "import sys,json; s=[x for x in json.load(sys.stdin) if x['name']=='eval-03']; print(s[0]['id'] if s else '')" 2>/dev/null || true)
if [ -n "$SESSION_ID" ]; then
  curl -sf -X DELETE "http://localhost:4000/sessions/$SESSION_ID" > /dev/null 2>&1 || true
  echo "Cleaned up existing eval-03 session"
fi
docker volume rm workspace-eval-03 2>/dev/null || true

echo "Stack ready."
