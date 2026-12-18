# Set Up LangSmith Tracing for Cursor

These steps are written for a coding agent setting up [LangSmith tracing](https://github.com/langchain-ai/langsmith-cursor-plugins) for someone. Follow the part that matches what they asked for.

Never ask for, read, print or commit an API key or any other secret. Tell the person which secrets to add and let them add the values themselves.

## Cursor desktop

There's no command line install for Cursor desktop, so tell the person to run `/add-plugin langsmith-tracing` in the Cursor agent chat and then fully restart Cursor. After that, point them to [Turn on tracing](https://github.com/langchain-ai/langsmith-cursor-plugins#turn-on-tracing) to choose where traces go.

## Cursor cloud agents

1. From the root of the repository the cloud agents work in, run:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/langchain-ai/langsmith-cursor-plugins/main/scripts/setup-cloud-agents.sh | sh
   ```

   It adds `.cursor/langsmith-cloud.sh` and adds the LangSmith hooks to `.cursor/hooks.json`, keeping any hooks already there. If it stops with an error, tell the person what it said, since it changed nothing.

2. Commit `.cursor/hooks.json` and `.cursor/langsmith-cloud.sh` and push them, since cloud agents only run hooks from the repository.

3. Tell the person to add the secrets the script printed in [Cursor's cloud agent settings](https://cursor.com/dashboard/cloud-agents). Cloud agent tracing is opt-in through `LANGSMITH_CURSOR_CLOUD_AGENT=true`, and asking for this setup is that choice, so list it with the others since turns never close without it.

4. Tell the person a team admin has to mark LangSmith Tracing as **Required** in the team marketplace and click **Refresh**, since cloud agents only get team marketplace plugins and the marketplace doesn't update on its own. You can't do this step for them.

The full guide is in [Tracing Cursor Cloud Agents](https://github.com/langchain-ai/langsmith-cursor-plugins/blob/main/docs/cloud-agents.md).
