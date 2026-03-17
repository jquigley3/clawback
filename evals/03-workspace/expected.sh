#!/bin/bash
# Verification for eval 03-workspace
# Checks that session "eval-03" completed and output.txt persisted in workspace

PASS=true
SESSION_NAME="eval-03"
EXPECTED_CONTENT="hello from eval-03"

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

echo "=== 03-workspace verification ==="

# Find session
SESSION_ID=$(curl -sf http://localhost:4000/sessions 2>/dev/null | \
  python3 -c "import sys,json; s=[x for x in json.load(sys.stdin) if x['name']=='$SESSION_NAME']; print(s[0]['id'] if s else '')" 2>/dev/null)

if [ -z "$SESSION_ID" ]; then
  echo "FAIL: session '$SESSION_NAME' not found"
  exit 1
fi
echo "  OK: session found ($SESSION_ID)"

# Check status
SESSION=$(curl -sf "http://localhost:4000/sessions/$SESSION_ID" 2>/dev/null)
STATUS=$(echo "$SESSION" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status',''))" 2>/dev/null)
VOL_NAME=$(echo "$SESSION" | python3 -c "import sys,json; print(json.load(sys.stdin).get('volumeName',''))" 2>/dev/null)

check "status=completed" "$STATUS" "completed"

if [ -z "$VOL_NAME" ] || [ "$VOL_NAME" = "None" ]; then
  echo "FAIL: no volumeName on session"
  PASS=false
else
  echo "  OK: volume=$VOL_NAME"

  # Copy workspace via reader container and check file
  TMP_DIR=$(mktemp -d)
  TMP_CTR="ws-verify-$$"
  docker create --name "$TMP_CTR" \
    --mount "type=volume,source=${VOL_NAME},target=/workspace,readonly" \
    sandbox-claude:latest /bin/true > /dev/null 2>&1
  docker cp "${TMP_CTR}:/workspace/." "$TMP_DIR/" 2>/dev/null
  docker rm "$TMP_CTR" > /dev/null 2>&1

  if [ -f "$TMP_DIR/output.txt" ]; then
    echo "  OK: output.txt exists"
    CONTENT=$(cat "$TMP_DIR/output.txt")
    check "output.txt content" "$CONTENT" "$EXPECTED_CONTENT"
  else
    echo "FAIL: output.txt not found in workspace"
    echo "      workspace contents: $(ls "$TMP_DIR" 2>/dev/null || echo '(empty)')"
    PASS=false
  fi

  rm -rf "$TMP_DIR"
fi

echo "================================="
if $PASS; then
  echo "PASS"
  exit 0
else
  echo "FAIL"
  exit 1
fi
