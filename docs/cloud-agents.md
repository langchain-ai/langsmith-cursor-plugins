# Tracing Cursor Cloud Agents (Experimental)

Tracing [Cursor cloud agents](https://cursor.com/docs/cloud-agent) is experimental and off by default, so it may change or miss things that desktop tracing catches.

## What you need

- A Teams or Enterprise plan, since cloud agents only load plugins from a team marketplace
- An admin who can manage your team's marketplace
- A LangSmith API key, since you can't sign in with the LangSmith CLI on a cloud machine

## Set it up

### 1. Add the plugin to your team

An admin imports this repository as a team marketplace and marks LangSmith Tracing as **Required** so every cloud agent gets it. See [Cursor's plugin docs](https://cursor.com/docs/plugins) for how.

A team marketplace only reads this repository when it's imported, so cloud agents keep running that day's version until an admin clicks **Refresh** in the marketplace settings. Refresh after each plugin release, or turn on **Enable Auto Refresh** to have Cursor do it for you.

### 2. Add the hooks to your repository

Cursor doesn't run a plugin's own hooks in cloud agents, only the hooks a repository lists in `.cursor/hooks.json`. Copy [hooks.json](cloud-agents/hooks.json) and [langsmith-cloud.sh](cloud-agents/langsmith-cloud.sh) into the `.cursor` folder of each repository your cloud agents work in, so its hooks find the installed plugin and run it.

Or run this from the repository's root to add both, keeping any hooks you already have:

```sh
curl -fsSL https://raw.githubusercontent.com/langchain-ai/langsmith-cursor-plugins/main/scripts/setup-cloud-agents.sh | sh
```

To have a coding agent do it, give it [these steps](agent-setup.md).

The script only runs the plugin on a cloud agent's machine, so anyone who opens the repository in desktop Cursor isn't traced twice. If the plugin is missing it does nothing and never holds up a prompt.

### 3. Add your settings as secrets

Add these as personal or team secrets in Cursor's [cloud agent settings](https://cursor.com/dashboard/cloud-agents), which reach the cloud machine as environment variables:

| Secret                                             | What it does                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| `LANGSMITH_CURSOR_CLOUD_AGENT`                     | Set to `true` to turn on cloud agent tracing                           |
| `TRACE_TO_LANGSMITH`                               | Set to `true` to turn tracing on                                       |
| `LANGSMITH_CURSOR_API_KEY`                         | Your LangSmith API key                                                 |
| `LANGSMITH_AGENT_ID` or `LANGSMITH_CURSOR_PROJECT` | Where traces go, as in [Turn on tracing](../README.md#turn-on-tracing) |
| `LANGSMITH_CURSOR_ENDPOINT`                        | Which LangSmith to send to, only if it isn't the default server        |
| `LANGSMITH_CURSOR_CLOUD_API_KEY`                   | A Cursor API key that fills in what the hooks can't see (optional)     |

Every other environment variable in the [settings table](../README.md#settings) works here too.

### 4. Start an agent

Start cloud agents in Cursor with your team selected. Agents started through Cursor's API with a service account don't get team plugins, so they aren't traced.

## How it works

Cloud agents usually skip the hook that ends a turn on their first turn, so the plugin asks Cursor's [local metadata service](https://cursor.com/docs/cloud-agent/metadata) every 5 seconds which turn is running and closes a turn about 10 seconds after it ends.

## Without the Cursor API key

Traces still show every tool and model call, but they miss the first turn's prompt, reply and token counts and whether a turn failed or was cancelled.

## Known gaps

- A first turn that only reads or answers isn't traced, since Cursor only starts running hooks once the agent changes a file
- A running agent keeps the plugin version it started with, so start a new one to pick up a refresh
- The cloud agent runtime doesn't include Cursor's chat database which limits what the plugin can capture. Traces from Cursor cloud agents may not include the system prompt, prompt images, steps between tool calls or hook output.
