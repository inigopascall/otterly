---
verified: 2026-12-13
verified_by: workdonkey
---

<p align="center">
  <h1 align="center">otterly</h1>
  <p align="center"><strong>Ollama for Claude and Antigravity.</strong> Use your Claude Code subscription, or your signed-in Antigravity CLI, as a local AI API.</p>
</p>

<p align="center">
  Upstream: <a href="https://www.reallyartificial.org">A Really Artificial project</a> · <a href="https://otterly.josharsh.com">Website</a> · <a href="https://www.npmjs.com/package/otterly">npm</a> · <a href="https://github.com/ReallyArtificial/otterly">GitHub</a> · This fork: <a href="https://github.com/inigopascall/otterly">github.com/inigopascall/otterly</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/otterly"><img src="https://img.shields.io/npm/v/otterly.svg" alt="upstream npm version"></a>
  <a href="https://www.npmjs.com/package/otterly"><img src="https://img.shields.io/npm/dm/otterly.svg" alt="upstream npm downloads"></a>
  <a href="https://github.com/ReallyArtificial/otterly/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/otterly.svg" alt="license"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/otterly.svg" alt="node version"></a>
</p>

<p align="center">
  <img src="docs/playground-light.png" alt="otterly playground — interactive API explorer with JSON syntax highlighting, line numbers, and indent guides" width="900">
</p>
<p align="center"><sub><code>otterly serve --host 127.0.0.1</code> → <a href="http://127.0.0.1:11435/playground"><code>127.0.0.1:11435/playground</code></a> to poke the API, or <a href="http://127.0.0.1:11435/dashboard"><code>/dashboard</code></a> for recorded usage, tokens, latency, and tool usage.</sub></p>

---

## About this fork

This is a fork of [Otterly](https://github.com/ReallyArtificial/otterly) by Harsh Joshi, maintained at **[github.com/inigopascall/otterly](https://github.com/inigopascall/otterly)**. Its purpose is to run Claude, or optionally Antigravity, behind an OpenAI-compatible API for clients such as [AiderDesk](https://github.com/hotovo/aider-desk). The original project is at [github.com/ReallyArtificial/otterly](https://github.com/ReallyArtificial/otterly); everything else on this page describes the fork.

### How this fork works

The notes below describe the default Claude engine. The optional Antigravity engine is covered under [Setup](#alternative-use-the-antigravity-engine).

**Tools and the `claude` program**

- For ordinary Claude runs, the server disables Claude's built-in tools and starts `claude` in safe mode, with empty settings sources and a strict empty MCP configuration. These are flags of the `claude` program, not a sandbox. On the text bridge, Claude gets no MCP servers. The native tool path uses separate controls: Otterly passes a placeholder MCP server whose tools do not execute, so that tool calls can be returned to your client rather than run. These controls do not apply to the agy engine.
- Otterly uses the `claude` program installed on your machine. It looks for `claude`, then `claude-code`, on your PATH.
- At ordinary startup, `verifyClaudeCLI()` checks that the installed CLI accepts the flags Otterly passes and that the tool and MCP server inventories it reports at init are empty. It uses no inference and does not check that you are signed in. When native tools are enabled, startup runs a separate additional probe.
- The library is different: when you `import` Otterly, built-in tools stay off unless you opt in explicitly, e.g. `{ tools: ["Read", "Grep"] }` or `{ tools: ["default"] }`. Permission callbacks only see the prompts that actually occur.
- Multi-turn WebSocket sessions (`/ws`) are a separate feature from the one-shot HTTP routes.
- A CLI test suite checks the installed `claude` against what Otterly relies on. Run it after upgrading Claude Code (see [After upgrading Claude Code](#5-after-upgrading-claude-code)).

**Tool calls for apps like AiderDesk**

- On the text bridge, tool calls may be streamed to the client as provisional calls while Claude writes them. The native path buffers them instead.
- Otterly attempts a bounded repair of slightly malformed tool-call text and rejects output it recognizes as a failed tool-call intent. It does not catch every malformed text.
- On Claude’s tool-enabled text bridge, Otterly rejects the reply if Claude reports tools at init or emits a tool-use event. Native client-tool runs have separate isolation checks. Rejecting the reply does not prove nothing executed.
- For eligible failures on a streamed reply, Otterly drops the connection so that a client such as AiderDesk can retry; the retry can start with a short notice saying what happened. For unexpected built-ins, parse failures or idle-timeout failures on this drop path, reaching the retry cap sends an in-stream error instead. Whether the request is sent again is up to the client. On the last Claude native-tool attempt stopped by a classifier refusal, Otterly instead ends with `stop` and an explanatory note.

**Reasoning and keepalives**

- One-shot OpenAI SSE paths send summarised reasoning as `reasoning_content` when the engine emits it, and send keepalive comments while idle. Whether and how a client displays them is up to the client.
- Session SSE is not handled by the same `SseStream` and is not covered by the two points above.

**Queues, deadlines and cleanup**

- A request is queued (`--queue-timeout`) only if no slot is free. After admission, the execution deadline (`--request-timeout` for non-streamed requests, `--stream-timeout` for streamed ones) signals cancellation only for one-shot OpenAI, native and Ollama requests; reused session paths do not receive it. Queue wait, execution and child idle time are separate limits. Separately, an active CLI run whose child has no stdout (or streamed stdin) activity for the idle limit (`--idle-timeout`) is stopped; a session waiting for its next input, or a Claude permission wait, is exempt.
- Ctrl+C on the CLI server sends SIGTERM to the child processes it tracks, then SIGKILL after a wait. For embedded shutdown, see [Embed the server](#embed-the-server-in-a-node-app).

**Tracing**

- Tracing is off unless configured, with `OTTERLY_TRACE=1` or `OTTERLY_TRACE_DIR`. The trace root is `~/.otterly/traces` unless `OTTERLY_TRACE_DIR` is set. Trace directories older than 7 days are pruned by the modification time of child directories whose names match the generated timestamp-plus-ID shape; the name shape does not guarantee Otterly created them. `OTTERLY_TRACE_RETENTION_DAYS` overrides the age. Traces contain request input, output and timings, which can be sensitive, so use a dedicated directory for them. The artifacts written depend on the path a request took. If the verbose logger is enabled, it may expose excerpts of prompts or output.

**Quota**

- `GET /api/quota` is built from CLI outputs and is protected by the configured key when `OTTERLY_API_KEY` is set. For Claude, the account comes from the CLI's auth status, and the 5-hour and weekly usage windows are optional, included when available. For agy, it reports the CLI's quota groups. When a hold is active, inference requests wait for any shared quota refresh before the model check. Otterly answers HTTP 429 with a `Retry-After` time only when the hold still applies to the request after that check. A Fable-only hold rejects only requests that name a Fable model, before they are queued. WebSocket sessions are outside holds.

**Models and reasoning effort**

- The catalog at `GET /v1/models` lists the models Otterly advertises; advertising a model does not mean it is available to your account.
- `reasoning_effort` accepts `low`, `medium`, `high`, `xhigh` and `max`. On the one-shot OpenAI route the default is `medium`; `none` and `minimal` map to `low`.

**9router**

- [The fork of 9router](https://github.com/inigopascall/9router) names two providers: **Otterly (Claude)** (`otterly`) and **Otterly (Antigravity)** (`otterly-agy`). Point either at an Otterly server's `/v1` address, using the provider that matches the server's engine.

**Other**

- `--host` (`-H`) chooses the network address the server listens on, e.g. `--host 127.0.0.1` to keep it to this machine.

---

## The pitch in one breath

Otterly turns a CLI you are already signed in to into a local, OpenAI-compatible API, much as Ollama does for open-source models. Prefer Google's Antigravity? The same server can run on your signed-in `agy` CLI instead (see [Setup](#alternative-use-the-antigravity-engine)).

```bash
otterly serve --host 127.0.0.1
```

Then point a client that supports the needed subset of the OpenAI API, and allows a custom base URL, at `http://127.0.0.1:11435/v1`. See [Install](#install) for building the fork from source.

---

## Setup

The selected CLI handles sign-in to the provider. `OTTERLY_API_KEY` is separate:
When `OTTERLY_API_KEY` is set, send `Authorization: Bearer <key>` on inference POSTs and `GET /api/quota`. The `/ws` upgrade takes either `Authorization: Bearer <key>` or an encoded `api_key` query parameter; the browser playground uses the key you type into it. The query form puts the credential in the URL, so do not log those URLs; prefer the header where the client supports it. Discovery, status and metrics routes are public.
The numbered steps below set up the default engine, Claude Code.

### Alternative: use the Antigravity engine

Otterly can instead run on Google's Antigravity CLI, `agy`.

```bash
agy                                                  # sign in once
OTTERLY_ENGINE=agy otterly serve --host 127.0.0.1    # start the server on Antigravity
```

The engine is chosen once for the whole server process, not per request. If
`OTTERLY_ENGINE` is unset or set to `claude`, Claude is used.
To embed it, pass `startApiServer({ engine: "agy" })`. Use one server engine per
process when embedding Otterly, too: `startApiServer` rejects concurrent
mixed-engine servers and more than one agy server in the same process.

If `OTTERLY_AGY_BIN` is set to a non-blank value, Otterly uses it as the `agy`
binary, either a path or a name on your PATH; a bad override does not fall back.
Otherwise it looks on your PATH, then falls back to `~/.local/bin/agy`.

What differs from Claude, and how it affects your choices:

- **Startup uses your allowance.** Verified startup checks the `agy` binary,
  models, and quota, then makes one real model probe. When native client tools
  are enabled, it makes one additional probe. These real calls use your
  Antigravity allowance. `verifyCli: false` skips these inference probes;
  binary discovery is still attempted, and models are queried only if the
  binary is found.
- **Models come from the CLI.** Models are loaded from `agy models` at startup
  and refreshed hourly. The first parsed model is the default.
- **Effort.** An effort suffix on the model name wins over `reasoning_effort`.
- **No thinking text.** Otterly does not expose Antigravity reasoning text, so a
  long `xhigh` turn can be quiet for a while.
- **Working directory.** Inference runs in a temporary inference workspace, not an OS
  sandbox, so `-d` is ignored for inference; `agy` uses it for usage only.
- **System prompt.** Each run uses its own agent. Otterly writes the effective
  system text to the agent file: caller-provided system text and any added
  JSON-mode instruction, or the default system text if neither is provided.
  Because `agy` can silently truncate a long stdin message, Otterly puts earlier
  OpenAI chat messages in `agent.md` after the system text and any Tool reference,
  and sends only the latest message or consecutive trailing tool results on stdin,
  with text-bridge instructions where applicable. This history placement applies
  when starting a child for OpenAI chat, not on later reuse.
- **Input size.** Otterly caps each `agy` stdin message at 150,000 UTF-8 bytes.
  An oversized opening turn goes at the end of the agent-file history and stdin
  carries a short instruction to answer it; an oversized later session turn is
  rejected before it reaches the child, without rewriting the file or restarting
  the session. Later turns on a reused session do not reload earlier messages
  from the request.
- **Tools stay off.** Initialization can still report built-in tool names as
  present, even with strict permissions; it is not always a full inventory.
  Otterly's agy settings deny ordinary tool calls, and its checks reject a run
  when an unexpected tool step is reported. Internal bookkeeping steps, where
  present, are distinguished from tool steps. This is not a sandbox.
- **Client tools.** Native client tools are separate from the default mode, in
  which the agent is asked to expose no tools. With native mode enabled,
  eligible streamed requests use native client tools under the same
  eligibility rules as Claude, provided there is no top-level `toolSummary`
  parameter and the tools fit Otterly's budget after cleaning and budget fitting.
  `agy` builds the toolbox before inference, so a rejected schema aborts setup.
  Otterly cleans recognized unsupported Go RE2 patterns in `pattern` and
  `patternProperties`, by an equivalent rewrite or by omitting the keyword or
  entry; it records the original rule in the Tool reference as guidance, not
  enforcement. Other schemas go to the CLI's own validator. Budget fitting
  shortens descriptions and moves schema description annotations when needed.
  This also addresses oversized tool sets that agy reportedly drops silently.
  If tools do not fit, the request follows ordinary routing: a text bridge is
  used when tools are non-empty and `tool_choice` is not `none`; otherwise it
  follows the remaining ordinary routes. A recognizable toolbox rejection names
  the offered tool in an in-stream SSE error; Otterly does not drop the response
  for retry or fall back to text after a rejection.
- **Conversation cleanup.** When `agy` reports the ID of a conversation that a
  run or Session created, Otterly requests deletion of that conversation
  afterwards. Resumed conversations are skipped. Otterly does not confirm that
  a deletion happened.
- **Quota.** `GET /api/quota` returns a cached, normalized snapshot derived
  from `agy usage --json`; refreshes are shared, and an API read does not
  always run the CLI. It reports the CLI's
  quota groups and includes the usual window aliases only where available.
  A run reporting exhaustion or an exhausted active bucket in the primary group
  can put HTTP inference on hold. The hold ends at the reset, a short fallback
  deadline, or early when a newer, affirmative, non-empty primary-group report
  shows room in every bucket. An active hold makes a request wait for a shared
  quota refresh when needed, and it gets HTTP 429 with `Retry-After` if the
  hold still applies afterwards.
  See [the architecture guide](AGENTS.md#12-subscription-quota).

To check the engine against a live CLI, first run `pnpm install`, then
`pnpm run test:agy`. It makes real calls using your allowance, requires a
signed-in `agy` CLI, and the model named in the tests must be available.

### 1. Install and sign in to Claude Code (once)

Install Claude Code, then sign in with the vendor CLI:

```bash
npm install -g @anthropic-ai/claude-code
claude          # sign in with the vendor CLI
```

`claude --version` checks that the binary runs, not that you are signed in.

Otterly needs the `claude` CLI on your PATH (`claude-code` is also accepted).
By default, the ordinary startup probe refuses to start if the CLI is missing,
rejects one of Otterly's flags, or still offers tools or MCP servers with them.
It does not validate sign-in. When native tools are enabled, a separate probe
also runs. The startup output shows the CLI version and path observed at startup.

### 2. The working directory

The server runs Claude inside a working directory, set with `-d`:

```bash
otterly serve --host 127.0.0.1 -d /path/to/project   # Claude works in this dir
otterly serve --host 127.0.0.1                       # uses the default scratch dir
```

With no `-d`, otterly uses a scratch directory named `otterly-scratch` under your
system temp folder, creating it if it is absent. It is the default Claude working
directory. A new WebSocket session, or a new native HTTP `/api/run` or
`/api/stream` request, can override it with `options.cwd`; reused sessions keep
their existing settings. Otterly never empties it. The Antigravity engine is
separate (see its section above).

### 3. Start the server

```bash
otterly serve -H 127.0.0.1 -p 11435
```

Pass `-H 127.0.0.1` to bind the loopback interface. Without `--host`, the server
listens on all interfaces. Public discovery routes do not test authentication.

### 4. Add it as a provider in your client

In an OpenAI-compatible client (e.g. AiderDesk, Cherry Studio), add an
OpenAI-Compatible provider:

| Provider | Base URL | API key |
|---|---|---|
| Otterly | `http://127.0.0.1:11435/v1` | the configured `OTTERLY_API_KEY` if set; otherwise a placeholder such as `unused` if your client requires one |

Start the server before configuring the client so it can use model discovery
(`GET /v1/models`).

### 5. After upgrading Claude Code

Otterly depends on the vendor CLI's command-line flags and its stream-json
protocol. After upgrading Claude Code, run the CLI suite from a clone of this
repository:

```bash
pnpm install
pnpm run test:cli
```

It checks representative flags Otterly passes, then makes live calls on your
account. It includes a native client-tool round trip through the HTTP API.
`TESTED_CLAUDE_CLI_VERSION` in `src/engine.ts` is the declared version
baseline; startup compares the parsed installed version with it and warns when
they differ. Maintainers update the declaration only after the relevant live
suite passes; the constant alone is not proof. If the suite fails, go back to the previous
Claude Code version and open an issue with the failing output, with any secrets
removed.


---

## Three ways to use it

| | **Library** | **CLI server** | **Embedded server** |
|---|---|---|---|
| How | `import { claude } from "otterly"` | `otterly serve` | `await startApiServer({ port })` |
| Best for | Node.js scripts & agents | HTTP clients | Bundling the server into your app |
| Network | None to Otterly; still spawns the vendor CLI | HTTP/WS | HTTP/WS |
| Analogy | Direct function call | `ollama serve` | `ollama` as a library |

All three modes can be used together. In-process library use still spawns the
vendor CLI, and usage counts against the account that CLI is signed in to.

---

## The without / with comparison

```typescript
// Without otterly: the Anthropic API directly
import Anthropic from "@anthropic-ai/sdk";
const client = new Anthropic({ apiKey: "sk-ant-..." });
const res = await client.messages.create({
  model: "<anthropic-model-id>",   // placeholder: use a model from Anthropic's docs
  max_tokens: 1024,
  messages: [{ role: "user", content: "Explain what a mutex is" }],
});
```

```typescript
// With otterly (library): direct, in-process
import { claude } from "otterly";
const result = await claude.run("Explain what a mutex is");
console.log(result.text, result.cost);   // cost is as reported by the CLI
```

```typescript
// With Otterly: OpenAI SDK over HTTP
import OpenAI from "openai";
const ai = new OpenAI({ baseURL: "http://127.0.0.1:11435/v1", apiKey: "unused" });
const res = await ai.chat.completions.create({
  model: "claude-sonnet-5-5",   // or another ID from GET /v1/models
  messages: [{ role: "user", content: "Explain what a mutex is" }],
});
console.log(res.choices[0].message.content);
```

(`apiKey: "unused"` is only a client placeholder for when `OTTERLY_API_KEY` is unset; otherwise use the configured key.)

---

## Install

This fork is installed from source. The `otterly` package on npm is the upstream project, not this fork.

```bash
git clone https://github.com/inigopascall/otterly
cd otterly
pnpm install --frozen-lockfile
pnpm run build
```

Run it from the clone:

```bash
node dist/cli.js serve --host 127.0.0.1
```

The examples in this README write `otterly` as shorthand for this build's
command (`node dist/cli.js`), or for an `otterly` command installed from this
build only.

To use the library from your own project, install this build with
`npm install /absolute/path/to/otterly`. To get an `otterly` command, run
`npm install -g .` from the built clone. Reinstall the global copy after each
rebuild; if you run `node dist/cli.js` instead, just restart the server.

For Claude, make a compatible `claude` or `claude-code` available on `PATH`. Checking the binary’s version does not verify sign-in. The source build requires Node.js and pnpm.

Upstream package: [npmjs.com/package/otterly](https://www.npmjs.com/package/otterly).

---

## Using it with OpenClaw

Add Otterly to OpenClaw as a custom OpenAI Chat Completions provider.

| Setting | Value |
|---|---|
| Chat Completions base URL | `http://127.0.0.1:11435/v1` |
| Key | the configured `OTTERLY_API_KEY`; when auth is off, a non-empty placeholder such as `unused` |
| Model ID | an ID from `GET /v1/models` |

Test the server first with the HTTP example under Mode 2 below, then add this JSON5 provider (`apiKey` is a placeholder that works only when auth is off):

```json5
{
  models: {
    providers: {
      otterly: {
        baseUrl: "http://127.0.0.1:11435/v1",
        apiKey: "unused",
        api: "openai-completions",
        models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5 (via Otterly)" }],
      },
    },
  },
}
```

Use `openai-completions`, not `openai-responses`: Otterly exposes `/v1/chat/completions`.

Then select the model:

```bash
openclaw models set otterly/claude-sonnet-5-5
```

```bash
# 1. install Claude Code on the same machine, sign in once
claude

# 2. build (see Install) and run otterly on loopback
otterly serve --host 127.0.0.1   # listens on 127.0.0.1:11435
```

> **Running headless?** Sign in to the vendor CLI on that machine first, then run `otterly serve --host 127.0.0.1` as a service you manage yourself.

### Suggested configuration

**Match concurrency to your resources.** Each engine process uses real CPU and memory while it runs. Lower `--max-concurrent` if needed; going higher than your real parallelism mostly creates contention.

**Queue timeout.** `--queue-timeout` applies while a request waits for a slot, before admission. It does not cover time spent on a cold spawn once the request is admitted. Raise it if bursts of concurrent jobs time out (408) while waiting.

**Run otterly as a service.** A systemd user unit is one option. Save this sample as `~/.config/systemd/user/otterly.service`. Replace the placeholders (`/absolute/path/to/node`, `/absolute/path/to/otterly`, `youruser`); the unit's `PATH` must include the directory containing the `claude` CLI.

```ini
[Unit]
Description=otterly local inference server
After=network-online.target

[Service]
ExecStart=/absolute/path/to/node /absolute/path/to/otterly/dist/cli.js serve --host 127.0.0.1 --port 11435 --max-concurrent 2 --queue-timeout 300
Restart=always
RestartSec=5
Environment=HOME=/home/youruser
Environment=PATH=/usr/bin:/home/youruser/.local/bin

[Install]
WantedBy=default.target
```

Then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now otterly.service
```

Optionally, `loginctl enable-linger youruser` keeps user services running without a login.

If requests hang, `curl http://127.0.0.1:11435/api/status` shows aggregate queue and circuit-breaker metrics. It does not identify an exact stalled slot.

---

## Plug otterly into your coding tool

To use otterly from a coding tool, add it as a custom OpenAI Chat Completions provider. The `127.0.0.1` URLs assume the client runs on the same machine as Otterly. Run `otterly serve --host 127.0.0.1` first, then give the client the same connection triple:

| Setting | Value |
|---|---|
| Base URL | `http://127.0.0.1:11435/v1` |
| API key | the configured `OTTERLY_API_KEY`; when auth is off, a non-empty placeholder such as `unused` |
| Model ID | an ID from `GET /v1/models` |

**Protected requests:** when `OTTERLY_API_KEY` is set, use it as the client's API key; the client then sends `Authorization: Bearer <key>`. Only the protocol subset Otterly implements is available.

The examples below use a Claude model ID. With the agy engine, substitute a server ID from `GET /v1/models`.

**Aider**

```bash
export OPENAI_API_BASE=http://127.0.0.1:11435/v1
export OPENAI_API_KEY=unused   # placeholder; works only when OTTERLY_API_KEY is unset
aider --model openai/claude-sonnet-5-5
```

**Continue** (`config.yaml`)

```yaml
models:
  - name: Claude Sonnet 5.5 (Otterly)
    provider: openai
    model: claude-sonnet-5-5
    apiBase: http://127.0.0.1:11435/v1
    apiKey: unused   # placeholder; works only when OTTERLY_API_KEY is unset
```

**Cline:** choose the *OpenAI Compatible* provider, set Base URL to `http://127.0.0.1:11435/v1`, set the API key, and set Model ID to one found in `GET /v1/models`, for example `claude-sonnet-5-5`.

---

## Mode 1: Library, in-process, no server

Import and call it from Node scripts, custom agents, cron jobs and build tools. It still spawns the vendor CLI.

```typescript
import { claude } from "otterly";

// One-shot, text only (no tools)
const result = await claude.run("Summarize the plot of Hamlet in two sentences");
console.log(result.text);   // assistant reply
console.log(result.cost);   // cost for this turn, as reported by the CLI
console.log(result.tools);  // tool calls observed in the result (empty with no tools)

// Stream tokens
for await (const event of claude.stream("Explain what a mutex is")) {
  if (event.type === "text_delta") process.stdout.write(event.delta);
}

// Multi-turn session with no tools, to show conversation memory
const session = claude.session();
try {
  await session.send("My favourite colour is teal. Remember it.");
  const reply = await session.send("What is my favourite colour?");
  console.log(reply.text);
} finally {
  session.close();
}
```

A session is one long-lived `claude` process: each `send()` is another turn of the same conversation. Otterly makes no promise about persistence to disk.

By default Claude gets **no** built-in tools. You can enable them explicitly, with `tools: ["default"]` or a list such as `["Read", "Grep"]`. Use `onPermission` to handle permission requests; it is called for prompts that actually occur, not for every tool invocation. The `tools` field in a result logs the tool uses observed in the output, not every attempt.

Use `cwd` to set the directory the `claude` process runs in. A streaming example with a built-in tool enabled:

```typescript
for await (const event of claude.stream("Find TODO comments in this project", {
  cwd: process.cwd(),
  tools: ["Grep"],
})) {
  if (event.type === "tool_use") console.log(event.tool);   // appears only if the model uses the tool
}
```

More samples are in [examples/](examples/).

---

## Mode 2: CLI server, the Ollama experience

One running daemon that clients in any language can talk to.

```bash
otterly serve --host 127.0.0.1
```

This gives you an OpenAI-compatible API on `127.0.0.1:11435`:

```typescript
// TypeScript with the OpenAI SDK
import OpenAI from "openai";
const ai = new OpenAI({ baseURL: "http://127.0.0.1:11435/v1", apiKey: "unused" });
const res = await ai.chat.completions.create({
  model: "claude-sonnet-5-5",   // or another ID from GET /v1/models
  messages: [{ role: "user", content: "Write a haiku about otters" }],
});
console.log(res.choices[0].message.content);
```

```python
# Python with the OpenAI SDK
from openai import OpenAI
ai = OpenAI(base_url="http://127.0.0.1:11435/v1", api_key="unused")
res = ai.chat.completions.create(
  model="claude-sonnet-5-5",   # or another ID from GET /v1/models
  messages=[{"role": "user", "content": "Write a haiku about otters"}],
)
print(res.choices[0].message.content)
```

```bash
# Plain HTTP with curl (the default model is used when "model" is omitted)
curl -X POST http://127.0.0.1:11435/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

**These SDK and curl examples assume `OTTERLY_API_KEY` is unset. When it is set, use the configured key in the SDK or send `Authorization: Bearer <key>` with curl.**

Clients that allow a custom OpenAI Chat Completions base URL can be pointed at it.

Open the **playground** at [http://127.0.0.1:11435/playground](http://127.0.0.1:11435/playground) to poke the API from your browser, or the **dashboard** at [http://127.0.0.1:11435/dashboard](http://127.0.0.1:11435/dashboard) to see recorded usage, latency, and tool usage. Dashboard figures are metrics, not a bill.

<p align="center">
  <img src="docs/dashboard-light.png" alt="otterly dashboard — recorded usage, tokens, average latency, recent runs, top tools, and queue stats" width="900">
</p>

---

## Ollama-style endpoints

otterly also answers a subset of Ollama's API, so tools that discover a local Ollama by polling `GET /api/tags` can find it and list models. To match Ollama's default port, start otterly with `--port 11434`. Support varies by tool.

```bash
# Discovery
curl http://127.0.0.1:11435/api/tags

# Ollama-style chat (NDJSON stream by default)
curl http://127.0.0.1:11435/api/chat -d '{
  "model": "claude-sonnet-5-5",
  "messages": [{ "role": "user", "content": "Write a haiku about otters" }]
}'
```

`claude-sonnet-5-5` is an ID from the Claude catalogue. With the agy engine, choose an ID from that server's `/api/tags` instead, so the model does not depend on route or engine defaults.

Both NDJSON streaming and non-streaming responses are supported. Tools that read `OLLAMA_HOST` can be pointed at `http://127.0.0.1:11435`. Which discovery calls are made depends on the client. The model metadata Otterly returns is advertised for compatibility; it is not a promise of any tool feature. The Ollama-style POST example requires `OTTERLY_API_KEY` as a Bearer token when configured.

## Function calling (OpenAI tools)

Send OpenAI-format `tools` and, if Otterly accepts the model’s tool request, it returns `tool_calls` with `finish_reason: "tool_calls"`. **Your** client owns execution: it runs the function and sends the result back as a `role: "tool"` message, as with the OpenAI API.

OpenAI requests that offer tools and whose `tool_choice` is not `none` are served either by the native client-tool path or by the text bridge. The text bridge writes the tools into the request as text and converts the model's textual tool-call output into `tool_calls`; on it, the server streams provisional calls as it recognises them. The non-streamed example below uses the text bridge.

The native path buffers tool calls (not the whole reply) until complete. It validates that resolved tool names were offered in the request and that arguments are JSON objects; it does not validate them against the full schema. It requires a streamed one-shot chat request, a nonempty set of uniquely named compatible functions, and `tool_choice` unset or `auto`; native tools must be enabled (`OTTERLY_NATIVE_TOOLS=1` for the CLI server). It is never used for Sessions or WebSockets. The agy engine has additional eligibility rules, described in its [section](#alternative-use-the-antigravity-engine).

The example below reuses the `ai` client from the OpenAI SDK example above. Print the returned tool calls, or the assistant text when the model answers without a call.

```typescript
const res = await ai.chat.completions.create({
  model: "claude-sonnet-5-5",
  messages: [{ role: "user", content: "What's the weather in Paris?" }],
  tools: [{
    type: "function",
    function: {
      name: "get_weather",
      description: "Get current weather for a city",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    },
  }],
});
console.log(res.choices[0].message.tool_calls ?? res.choices[0].message.content);
// if Otterly accepts the model’s tool request, the function field of a tool call is representatively:
// { name: "get_weather", arguments: '{"city":"Paris"}' }
```

To instruct the model to call a specific offered function, add `tool_choice: { type: "function", function: { name: "get_weather" } }` to the request. The text bridge names that function in the prompt; it does not enforce a call.

## Embed the server in a Node app

Run the HTTP + WebSocket server **inside your own Node app**: the same endpoints, playground and WebSocket sessions, without a separate Otterly launcher. It still spawns the vendor CLI and needs a Node runtime.

```typescript
import { startApiServer } from "otterly";

const handle = await startApiServer({
  host: "127.0.0.1",
  port: 11435,
  workingDir: "./my-project",
  maxConcurrent: 5,
});

// handle.server   → Node http.Server
// handle.wss      → WebSocketServer
// handle.port     → the actual bound port, including when port: 0 lets the OS pick one
// handle.shutdown → bounded graceful shutdown

// later, on app exit
await handle.shutdown(10_000);
```

`otterly serve` uses this same server. `shutdown` closes the HTTP and WebSocket listeners, waits up to the given number of milliseconds for admitted HTTP work, then cleans up server state. Queued HTTP requests and WebSocket sessions are not counted, and it does not force all connections closed.

---

## What you get with the server

| Endpoint | Format | What it's for |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI | Chat Completions (incl. function calling) |
| `GET /v1/models` | OpenAI | Model catalogue for discovery |
| `POST /api/chat` | Ollama | Ollama-style chat (NDJSON stream) |
| `POST /api/generate` | Ollama | Ollama-style completion (NDJSON stream) |
| `GET /api/tags` | Ollama | Model discovery for Ollama-style tools |
| `POST /api/show` | Ollama | Model metadata advertised for Ollama compatibility (not a tool feature promise) |
| `POST /api/run` | JSON | Native run or session turn; returns observed tools and cost. Claude cost is CLI-reported when available; Antigravity returns 0, not a billing figure. |
| `POST /api/stream` | NDJSON | Streaming with rich events |
| `WS /ws` | WebSocket | Multi-turn sessions; not durable across restarts |
| `GET /dashboard` | HTML | Recorded usage, latency, recent runs, tool usage |
| `GET /playground` | HTML | Interactive API explorer in your browser |
| `GET /api/status` | JSON | Health plus aggregate queue and circuit-breaker metrics |
| `GET /api/metrics` | JSON | Process-local usage, recent runs, top tools |
| `GET /api/quota` | JSON | Optional Claude usage windows, or agy quota groups, from CLI outputs. Requires the configured API key when set. |
| `GET /swagger.json` | OpenAPI 3.0 | Partial OpenAPI description |

For an oversized later Antigravity session turn, `/v1/chat/completions` and `/api/run` return HTTP 413; `/api/stream` sends an NDJSON error under HTTP 200. The error names the stdin cap.

Other behavior:

- **Concurrency control.** A request queue limits admitted HTTP concurrency and bounds how many requests wait; it does not apply to WebSocket sessions.
- **Rate limiting.** A token bucket (`--rate-limit`) applies to inference POSTs, though not exclusively: unmatched POST paths go through the same pipeline. It is keyed on the peer address by default. `X-Forwarded-For` is used only when you opt in with `OTTERLY_TRUST_PROXY=1` (or `trustProxy: true` on `startApiServer()`), and then only behind a proxy that controls the first header address.
- **Circuit breaker.** After repeated qualifying failures (network, rate-limit or uncoded), it stops HTTP admission, then allows a probe after the cooldown. It is not a blanket engine stop.
- **Auth.** See [Setup](#setup) for the key and the `/ws` upgrade. Discovery, status and metrics routes do not require it; there is no blanket authentication.
- **Turn limit.** When supplied to `/api/run` or `/api/stream`, `options.maxTurns` must be a positive safe integer; an invalid value gets HTTP 400 before the engine runs. WebSocket chat creation forwards the validated `maxTurns`, and reused sessions keep their options. The `agy` adapter has no `maxTurns` flag of its own, so this is not vendor-enforced there.
- **Graceful shutdown.** See [Embed the server](#embed-the-server-in-a-node-app).
- **CORS.** CORS headers are sent; CORS is not authentication.

---

## Server config

```bash
otterly serve --host 127.0.0.1 --port 11435 --dir ./project --max-concurrent 3
```

| Flag | Default | |
|---|---|---|
| `-p, --port` | `11435` | Port to listen on |
| `-H, --host` | unspecified (all interfaces) | Interface to listen on, e.g. `127.0.0.1` |
| `-d, --dir` | a shared scratch directory, `otterly-scratch` in the system temp folder | Working directory Claude runs in (ignored for Antigravity inference) |
| `--max-concurrent` | `5` | Concurrent HTTP jobs |
| `--max-queue` | `50` | Max queued requests |
| `--queue-timeout` | `120` | Seconds a request may wait in the queue before 408 |
| `--rate-limit` | `60` | Requests per minute per client |
| `--request-timeout` | `2700` | Seconds of execution allowed to a non-streamed request (a deadline hit is not always a 504) |
| `--stream-timeout` | `2700` | Seconds of execution allowed to a streamed request |
| `--idle-timeout` | `300` | Seconds an active CLI run's child may go without stdout (or streamed stdin) activity before it is stopped; a session waiting for its next input, or a Claude permission wait, is exempt |

`OTTERLY_REQUEST_TIMEOUT`, `OTTERLY_STREAM_TIMEOUT`, and `OTTERLY_IDLE_TIMEOUT` set the timeout defaults; the corresponding flags take precedence. These variables, and `OTTERLY_TRUST_PROXY`, are read by the CLI; when embedding, pass the corresponding options explicitly. For an admitted one-shot OpenAI, native or Ollama request, the deadline signals cancellation; reused session paths do not receive it. A deadline hit on a one-shot buffered native or Ollama request returns HTTP 504; a one-shot streamed NDJSON response ends with an error and no success final. The queue timeout applies while no slot is free, before execution.

Programmatic options on `startApiServer()` are defined in `src/server/index.ts` and mirror the flags. Timeouts there are in **milliseconds** (`requestTimeoutMs`, `streamTimeoutMs`, `queueTimeoutMs`, `idleTimeoutMs`). Other options include `engine` (`"claude"` by default, or `"agy"`), `nativeTools`, and `verifyCli` (default `true`; `false` skips verification of the selected CLI and, for agy, its startup inference probes; see [Setup](#alternative-use-the-antigravity-engine)).

Environment controls: `OTTERLY_ENGINE=agy` selects Antigravity for the CLI server, `OTTERLY_AGY_BIN` overrides the `agy` binary, `OTTERLY_NATIVE_TOOLS=1` enables native tools for the CLI server, `OTTERLY_NATIVE_TOOLS=0` disables them, and `OTTERLY_API_KEY` requires the key on protected routes; send it as `Authorization: Bearer <key>`.

## Rebuild & restart

For a personal installation, from your clone:

```bash
pnpm install --frozen-lockfile
pnpm run build
```

Then stop the server (Ctrl+C) and start it again on loopback:

```bash
node dist/cli.js serve --host 127.0.0.1 -p 11435
```

For managed Z-Book deployments, see [Deploying to the Z-Book](AGENTS.md#6-deploying-to-the-z-book).

---

## Library API at a glance

```typescript
import { claude, ClaudeEngine, READONLY, AUTOPILOT, verifyClaudeCLI } from "otterly";

// One-shot
const result = await claude.run(prompt, options);
// → { text, cost, duration, sessionId, usage, tools }

// Streaming
for await (const event of claude.stream(prompt, options)) {
  // events include text_delta, tool_use, tool_result, system, result, error;
  // see AgentEvent in the source for the full set
}

// Multi-turn session (in-process)
const session = claude.session(options);
await session.send(message);   // → AgentResult
session.close();

// Custom engine with defaults
const engine = new ClaudeEngine({ maxTurns: 10 });

// Built-in tools are off unless you name them. READONLY and AUTOPILOT are
// permission-request handlers, not OS-level authorization gates.
await claude.run(prompt, { tools: ["Read", "Grep"], onPermission: READONLY });
await claude.run(prompt, { tools: ["default"], onPermission: AUTOPILOT });

// Ordinary Claude isolation probe (does not check sign-in or the native tool path)
const check = await verifyClaudeCLI();   // → { ok, cli: { path, version } | null, problem? }

// Embedded server
import { startApiServer } from "otterly";
const handle = await startApiServer({ host: "127.0.0.1", port: 11435 });
```

---

## Transport, usage and privacy

Otterly is a **transport layer**. Inference uses your own authenticated CLI
and remains subject to that account's terms and usage limits. Otterly does not write
prompt traces by default; enabling tracing records them. Antigravity itself
saves conversations (see [Setup](#alternative-use-the-antigravity-engine)).

---

## Requirements

- **Node.js 18+** (as declared by the package)
- For the default Claude engine: the **Claude Code CLI** (`claude`) on your PATH, and signed in with the vendor CLI for inference (`claude --version` checks the binary, not sign-in). Otterly checks the binary at startup. Which account types the vendor allows is the vendor's decision.
- For the Antigravity engine instead: the `agy` CLI, signed in (see [Setup](#alternative-use-the-antigravity-engine)).

---

## Contributing

Upstream contributions go to [github.com/ReallyArtificial/otterly](https://github.com/ReallyArtificial/otterly); issues and changes for this fork go to [github.com/inigopascall/otterly](https://github.com/inigopascall/otterly). Areas of interest:

- More language SDK examples (Go, Rust, Elixir)
- Integration recipes for Cursor / Continue / Aider / Open WebUI
- Bug reports from real deployments

---

## License

MIT. See the license file in the repository for the terms.
