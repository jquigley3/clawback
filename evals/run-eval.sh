#!/bin/bash
# Eval runner for clawback
# Usage: ./evals/run-eval.sh [eval-name] [--model MODEL] [--stack-down]
#   eval-name defaults to 01-setup
#   MODEL defaults to claude-haiku-4-5-20251001
#   --stack-down: bring the stack down before running (cold start)

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

EVAL_NAME="${1:-01-setup}"
MODEL="${MODEL:-claude-haiku-4-5-20251001}"
STACK_DOWN=false

EVAL_DIR="$SCRIPT_DIR/$EVAL_NAME"
PROMPT_FILE="$EVAL_DIR/prompt.md"
VERIFY_SCRIPT="$EVAL_DIR/expected.sh"
SETUP_SCRIPT="$EVAL_DIR/setup.sh"
LOG_FILE="$EVAL_DIR/last-run.jsonl"

if [[ ! -f "$PROMPT_FILE" ]]; then
  echo "Error: eval not found: $EVAL_DIR"
  exit 1
fi

# Parse remaining args
shift 2>/dev/null || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    --stack-down) STACK_DOWN=true; shift ;;
    *) shift ;;
  esac
done

# Export credentials so all subprocesses (agent + its bash calls) inherit them
if [[ -f "$HOME/.claude/.credentials.json" ]]; then
  export CLAUDE_CREDENTIALS_JSON="$(cat "$HOME/.claude/.credentials.json")"
  echo "Credentials exported from $HOME/.claude/.credentials.json"
else
  echo "Warning: no credentials file found at $HOME/.claude/.credentials.json"
fi

cd "$REPO_ROOT"

# Optional: bring stack down for cold start
if $STACK_DOWN; then
  echo "Bringing stack down for cold start..."
  docker compose down 2>/dev/null || true
fi

# Run eval-specific setup if it exists
if [[ -f "$SETUP_SCRIPT" ]]; then
  echo "Running eval setup: $SETUP_SCRIPT"
  bash "$SETUP_SCRIPT" || { echo "Setup failed"; exit 1; }
fi

PROMPT="$(cat "$PROMPT_FILE")"

echo ""
echo "=== Eval: $EVAL_NAME ==="
echo "Model:  $MODEL"
echo "Prompt: $PROMPT"
echo "Log:    $LOG_FILE"
echo "================================"
echo ""

# Run the agent (inherits CLAUDE_CREDENTIALS_JSON from this shell)
claude \
  --model "$MODEL" \
  --dangerously-skip-permissions \
  --verbose \
  -p "$PROMPT" \
  --output-format stream-json \
  2>&1 | tee "$LOG_FILE"

AGENT_EXIT=${PIPESTATUS[0]}

echo ""
echo "=== Agent exited: $AGENT_EXIT ==="
echo ""

# Run verification
echo "=== Verification ==="
bash "$VERIFY_SCRIPT"
VERIFY_EXIT=$?

echo ""
if [[ $VERIFY_EXIT -eq 0 ]]; then
  echo "RESULT: PASS"
else
  echo "RESULT: FAIL (agent=$AGENT_EXIT, verify=$VERIFY_EXIT)"
fi

exit $VERIFY_EXIT
