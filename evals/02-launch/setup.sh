#!/bin/bash
# Pre-flight for 02-launch: ensure stack is up with credentials
set -e

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

echo "Ensuring stack is running with valid credentials..."

# Bring down any stale stack
docker compose down 2>/dev/null || true

# Bring up with credentials (CLAUDE_CREDENTIALS_JSON inherited from run-eval.sh)
./sandbox.sh up

# Clean up any leftover eval-02 session state
curl -sf http://localhost:4000/sessions 2>/dev/null | python3 -c "
import sys, json, urllib.request
sessions = json.load(sys.stdin)
for s in sessions:
    if s['name'] == 'eval-02':
        req = urllib.request.Request(
            f'http://localhost:4000/sessions/{s[\"id\"]}',
            method='DELETE'
        )
        try:
            urllib.request.urlopen(req)
            print(f'Cleaned up existing eval-02 session {s[\"id\"]}')
        except: pass
" 2>/dev/null || true

echo "Stack ready."
