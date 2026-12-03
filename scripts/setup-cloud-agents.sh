#!/bin/sh
set -eu

source=https://raw.githubusercontent.com/langchain-ai/langsmith-cursor-plugins/main/docs/cloud-agents
merge='function merge(text, oursText) {
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const file = JSON.parse(text);
  const ours = JSON.parse(oursText).hooks;
  if (!isObject(file) || (file.hooks !== undefined && !isObject(file.hooks))) throw new Error("not a hooks file");
  file.hooks = file.hooks || {};
  let added = 0;
  for (const event of Object.keys(ours)) {
    const list = file.hooks[event] === undefined ? [] : file.hooks[event];
    for (const hook of ours[event]) {
      if (list.some((entry) => isObject(entry) && entry.command === hook.command)) continue;
      list.push(hook);
      added++;
    }
    file.hooks[event] = list;
  }
  return added ? JSON.stringify(file, null, 2) : "";
}'

setup() {
  cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
  hooks=$(curl -fsSL "$source/hooks.json")
  launcher=$(curl -fsSL "$source/langsmith-cloud.sh")

  if [ -f .cursor/hooks.json ]; then
    existing=$(cat .cursor/hooks.json)
    if command -v node >/dev/null 2>&1; then
      merge_hooks() { node -e "$merge; process.stdout.write(merge(process.argv[1], process.argv[2]))" -- "$existing" "$hooks"; }
    elif command -v osascript >/dev/null 2>&1; then
      merge_hooks() { osascript -l JavaScript -e "$merge; function run(argv) { return merge(argv[0], argv[1]) }" "$existing" "$hooks"; }
    else
      echo "Setup needs Node.js to update .cursor/hooks.json, so install it and run setup again." >&2
      exit 1
    fi
    if ! merged=$(merge_hooks 2>/dev/null); then
      echo "Setup couldn't read .cursor/hooks.json as a hooks file, so it changed nothing. Fix the file and run setup again." >&2
      exit 1
    fi
  else
    merged=$hooks
  fi

  mkdir -p .cursor
  printf '%s\n' "$launcher" >.cursor/langsmith-cloud.sh
  [ -n "$merged" ] && printf '%s\n' "$merged" >.cursor/hooks.json

  cat <<'EOF'
Added .cursor/hooks.json and .cursor/langsmith-cloud.sh, so commit both.

Add these secrets at https://cursor.com/dashboard/cloud-agents:
  LANGSMITH_CURSOR_CLOUD_AGENT=true  opts in to cloud agent tracing
  TRACE_TO_LANGSMITH=true            turns tracing on
  LANGSMITH_CURSOR_API_KEY           your LangSmith API key
  LANGSMITH_AGENT_ID                 where traces go, or LANGSMITH_CURSOR_PROJECT
  LANGSMITH_CURSOR_ENDPOINT          only if you don't use the default LangSmith
  LANGSMITH_CURSOR_CLOUD_API_KEY     optional Cursor API key for fuller traces

A team admin marks LangSmith Tracing as Required in the team marketplace and clicks Refresh.

Everything else: https://github.com/langchain-ai/langsmith-cursor-plugins/blob/main/docs/cloud-agents.md
EOF
}

setup
