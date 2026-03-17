#!/bin/bash
# Verification script for eval 01-setup
# Exit 0 = pass, exit 1 = fail

PASS=true

check() {
  local label="$1"
  local cmd="$2"
  local expect="$3"
  local result
  result=$(eval "$cmd" 2>&1)
  if echo "$result" | grep -q "$expect"; then
    echo "  OK: $label"
  else
    echo "FAIL: $label"
    echo "      got: $result"
    PASS=false
  fi
}

echo "=== 01-setup verification ==="

check "scheduler health" \
  'curl -sf http://localhost:4000/health' \
  '"ok":true'

check "ncg-proxy health" \
  'curl -sf http://localhost:3100/health' \
  '.'

check "scheduler container running" \
  'docker ps --filter name=sandbox-scheduler --format "{{.Status}}"' \
  'Up'

check "ncg-proxy container running" \
  'docker ps --filter name=ncg-proxy --format "{{.Status}}"' \
  'Up'

echo "=============================="
if $PASS; then
  echo "PASS"
  exit 0
else
  echo "FAIL"
  exit 1
fi
