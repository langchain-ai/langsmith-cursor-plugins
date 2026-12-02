#!/bin/sh
if [ -S "${CURSOR_AGENT_SOCKET:-/run/cursor/api.sock}" ]; then
  launcher=$(find "$HOME/.cursor/plugins/cache" -path '*/binary/langsmith-tracing.cmd' -exec ls -t {} + 2>/dev/null | head -n 1)
  [ -n "$launcher" ] && exec sh "$launcher" "$1"
fi
cat >/dev/null
[ "$1" = before-submit-prompt ] && echo '{"continue":true}'
exit 0
