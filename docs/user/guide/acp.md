# Use ACP mode

English | [中文](acp.zh.md)

ACP mode hands every turn of a session to an external coding agent that speaks the Agent Client Protocol (ACP): Claude Code, Codex, Gemini CLI, or Google Antigravity. Harniverse stays the front end — the session, the transcript, the approval prompts, the images — while the external agent brings its own model, prompt, tools, and skills and signs in under your own account with its vendor.

## Before you start

The agent must be installed for the operating-system account that runs Harniverse, on the machine Harniverse runs on.

| Agent | What it needs |
|---|---|
| Claude Code | Started through `npx`, which downloads `@agentclientprotocol/claude-agent-acp` at the first start; a Claude subscription or an Anthropic API key |
| Codex | Started through `npx`, which downloads `@agentclientprotocol/codex-acp` at the first start; a ChatGPT login or an OpenAI API key |
| Gemini CLI | Started through `npx`, which downloads `@google/gemini-cli` at the first start; a Google account or a Gemini API key |
| Google Antigravity | `agy` on the `PATH` of the Harniverse process; a Google account or a Gemini API key |

The picker marks an agent unavailable when Harniverse cannot resolve its launcher on its own host. For the three that start through `npx` this is `npx` itself; the download and the sign-in happen at the first turn.

## Start a session on an external agent

1. On the new-session screen, click the agent-preset chip beside the workspace picker, then **ACP mode**.
1. The chip asks which external agent to connect. Pick one; an agent Harniverse cannot start stays visible but greyed out, with the reason.
1. The session opens, and its header reads `ACP mode · <agent>`. Send your first message.

The first turn is also where the agent signs in, in its own way: one that signs in through the browser shows its address in the transcript, and one that needs a terminal login names the program to run and waits until you say it is done. A tool call the agent wants to make reaches the approval prompt with the agent's own options, such as *allow once* or *always allow*; the answer you pick is the one sent back.

## While the session runs

`/acp` shows the agent in effect, its session, its modes, and its options. `/acp-agent <name>` moves the next messages to another agent; the session keeps that choice when it is reopened. `/acp-mode <mode>` and `/acp-option <option> <value>` switch what the agent offers. Images you attach reach the agent when it accepts image prompts, and the images it sends are stored with the session.

ACP mode cannot be the default preset, because the plain new-session buttons have nowhere to ask which agent to connect; choose it from the chip each time.

## Connect another agent

In **Settings → Agent presets**, duplicate **ACP mode** and open the copy's `agent.cordis.yml`. Under `agents`, add an entry with a name of your choosing and the agent's `command` and `args`; an API key goes through the credentials service with `credentialEnv`, never into the file. Every key is documented in the [`agent-acp` README](../../../packages/acp/agent-acp/README.md#configuration).
