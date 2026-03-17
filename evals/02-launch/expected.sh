#!/bin/bash
# Verification for eval 02-launch
# Checks that session "eval-02" completed with output

PASS=true
SESSION_NAME="eval-02"

check() {
  local label="$1"
  local result="$2"
  local expect="$3"
  if echo "$result" | grep -q "$expect"; then
    echo "  OK: $label"
  else
    echo "FAIL: $label"
    echo "      got: $(echo "$result" | head -3)"
    PASS=false
  fi
}

echo "=== 02-launch verification ==="

# Get session list
SESSIONS=$(curl -sf http://localhost:4000/sessions 2>/dev/null)
if [[ -z "$SESSIONS" ]]; then
  echo "FAIL: scheduler not responding"
  exit 1
fi

# Find session by name
SESSION_ID=$(echo "$SESSIONS" | python3 -c "
import sys, json
sessions = json.load(sys.stdin)
for s in sessions:
    if s['name'] == '$SESSION_NAME':
        print(s['id'])
        break
" 2>/dev/null)

if [[ -z "$SESSION_ID" ]]; then
  echo "FAIL: session '$SESSION_NAME' not found"
  echo "      sessions: $SESSIONS"
  PASS=false
else
  echo "  OK: session found ($SESSION_ID)"

  # Get full session details
  SESSION=$(curl -sf "http://localhost:4000/sessions/$SESSION_ID" 2>/dev/null)

  STATUS=$(echo "$SESSION" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status',''))" 2>/dev/null)
  OUTPUT=$(echo "$SESSION" | python3 -c "import sys,json; print(json.load(sys.stdin).get('output',''))" 2>/dev/null)

  check "status=completed" "$STATUS" "completed"
  check "output non-empty" "${OUTPUT:+has_output}" "has_output"
fi

echo "=============================="
if $PASS; then
  echo "PASS"
  exit 0
else
  echo "FAIL"
  exit 1
fi
