#!/bin/sh
# Write credentials from env var if provided
if [ -n "$CLAUDE_CREDENTIALS_JSON" ]; then
  mkdir -p ~/.claude
  printf '%s' "$CLAUDE_CREDENTIALS_JSON" > ~/.claude/.credentials.json
fi
# Ensure workspace is writable (Docker volumes mount as root:root by default)
sudo chmod 777 /workspace 2>/dev/null || true
exec "$@"
