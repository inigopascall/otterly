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

Otterly delegates inference to the signed-in vendor CLI. The Claude server uses CLI controls to isolate ordinary chat; native client-tool mode uses a separate placeholder that executes nothing. These controls are not an OS sandbox. A library caller explicitly enables Claude built-in tools. Permission callbacks see actual permission prompts, not every tool invocation.

The text bridge streams provisional tool calls and checks the completed reply. Native mode holds the calls until the turn is accepted. Otterly drops certain failed streams to let the HTTP client retry; Otterly never replays that request. On the ordinary retry-drop path, the failure that spends the remaining retry budget ends with an SSE error instead of another drop. A later request matching the capped ledger entry is refused before inference. A Claude native classifier refusal is different: once no retry remains, Otterly discards the calls and finishes with `stop` and an explanatory note. See [the architecture guide](AGENTS.md#11-streamed-responses).

The [9router fork](https://github.com/inigopascall/9router) has separate Otterly providers for Claude and Antigravity. Choose the provider matching the server's engine and point it at the server's `/v1` address.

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

- Verified startup uses your allowance. It requires model discovery and a quota check before a real inference probe; native mode adds a separate tool probe. `verifyCli: false` skips the quota check and both inference probes at startup, but still discovers the binary and queries its models if found.
- Discovery is not account entitlement. The engine refreshes its catalogue from `agy models` and keeps the last good result if refresh fails. An effort suffix on the model ID takes precedence over `reasoning_effort`. The adapter doesn't stream agy's thinking, so quiet output is not evidence of a stall.
- `agy` uses a fresh temporary workspace for inference, not the server's working directory and not an OS sandbox. For a new OpenAI chat child, earlier turns go in the agent file and only the latest turn (or consecutive trailing tool results) goes on stdin. An oversized opening turn goes in the agent file; an oversized later Session turn is rejected without restarting the child or rewriting its file.
- Strict settings deny ordinary `agy` tools, and an unexpected reported tool step rejects the run. Internal bookkeeping is allowed by the adapter and is not forwarded as a client call.
- Native client tools: a schema that declares `toolSummary` directly in `parameters.properties` takes the text bridge instead, as does a tool set that cannot fit. Otterly rewrites or removes recognized regexes `agy`'s validator cannot compile and notes the changes in the Tool reference as model guidance, not enforcement. Description fitting is a separate step. A recognized toolbox setup error names the tool in an SSE error, without a retry drop or text fallback.
- For native runs, the agent file asks for a one-line `toolSummary` on each call. Otterly strips that field from returned arguments and pairs the full hook record to a same-name denied step by index. A whole batch rejected by `agy`'s argument validator is ignored, so a corrected batch from the same run can be returned. A mixed or unexplained batch rejects the attempt rather than sending a subset. No offered function executes in Otterly's placeholder.
- When `agy` reports a new conversation ID, Otterly requests cleanup at the end; it skips resumed conversations and does not wait for deletion to finish.
- Quota holds and rate limiting are different. Before inference, an active agy hold joins an in-flight quota probe or starts one when its interval and failure backoff allow. If the hold still applies, Otterly sends a quota 429 with `Retry-After`. To clear the hold early, a probe must start after the hold begins and show positive remaining allowance in every bucket of a nonempty primary group. See [Subscription Quota](AGENTS.md#12-subscription-quota).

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

Put `claude` or `claude-code` on `PATH`. With verification enabled, startup requires the ordinary probe to start with its own flags and report no tools or MCP servers; native mode adds a separate probe. Neither uses inference or tests sign-in. An embedded server can skip both checks with `verifyCli: false`.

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

Add Otterly to OpenClaw as a custom OpenAI Chat Completions provider. The loopback URL below assumes the OpenClaw gateway and Otterly run on the same host.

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
curl http://127.0.0.1:11435/api/chat -H 'Content-Type: application/json' -d '{
  "model": "claude-sonnet-5-5",
  "messages": [{ "role": "user", "content": "Write a haiku about otters" }]
}'
```

`claude-sonnet-5-5` is an ID from the Claude catalogue. With the agy engine, choose an ID from that server's `/api/tags` instead, so the model does not depend on route or engine defaults.

Both NDJSON streaming and non-streaming responses are supported. Tools that read `OLLAMA_HOST` can be pointed at `http://127.0.0.1:11435`. Which discovery calls are made depends on the client. The model metadata Otterly returns is advertised for compatibility; it is not a promise of any tool feature. The Ollama-style POST example requires `OTTERLY_API_KEY` as a Bearer token when configured.

## Function calling (OpenAI tools)

Send OpenAI-format `tools` and, if Otterly accepts the model’s tool request, it returns `tool_calls` with `finish_reason: "tool_calls"`. **Your** client owns execution: it runs the function and sends the result back as a `role: "tool"` message, as with the OpenAI API.

OpenAI requests that offer tools and whose `tool_choice` is not `none` are served either by the native client-tool path or by the text bridge. The text bridge writes the tools into the request as text and converts the model's textual tool-call output into `tool_calls`; on it, the server streams provisional calls as it recognises them. The non-streamed example below uses the text bridge.

The native path buffers tool calls (not the whole reply) until complete. It validates that resolved tool names were offered in the request and that arguments are JSON objects; Otterly's HTTP route does not validate them against the full schema (the agy engine can validate earlier, in its own CLI). It requires a streamed one-shot chat request, a nonempty set of uniquely named compatible functions, and `tool_choice` unset or `auto`; native tools must be enabled (`OTTERLY_NATIVE_TOOLS=1` for the CLI server). It is never used for Sessions or WebSockets. The agy engine has additional eligibility rules, described in its [section](#alternative-use-the-antigravity-engine).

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

Both engines use the same role-tagged rendering for earlier messages. Native mode rewrites offered names to those the engine shows the model. Assistant text comes first, and an assistant message whose `content` is an array has its text parts joined with newlines. Each tool call then gets its own line, with its ID if the client sent one. A `role: "tool"` result carries the tool name and call ID only if the client supplies them; they are not inferred. When IDs are present, they allow a result to be paired with its call. For example (illustrative):

```text
[Previous assistant response]: Checking the weather.
called function(s):
- get_weather({"city":"Paris"}) (call id call_1)

[Result of function get_weather (call id call_1)]: Sunny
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

## Explore the server

Use `/playground` for interactive examples. The partial `/swagger.json` description and the route registration in `src/server/index.ts` are the references for endpoint details. Public discovery is not an authentication check. Bind to loopback for local clients.

---

## Server config

```bash
otterly serve --host 127.0.0.1 --port 11435 --dir ./project --max-concurrent 3
```

Run `otterly serve --help` for current flags and defaults. CLI timeout flags use seconds; the corresponding embedded server options use milliseconds. When embedding, pass engine, timeouts and native-tool settings as options rather than relying on the CLI's environment-to-option mapping. Queue wait, execution timeout and child idle measure different things; see [Timeouts and Progress](AGENTS.md#9-timeouts-and-progress).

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

## Transport, usage and privacy

Otterly is a **transport layer**. Inference uses your own authenticated CLI
and remains subject to that account's terms and usage limits. Otterly does not write
prompt traces by default; enabling tracing records them. Set `OTTERLY_TRACE_DIR` to a dedicated directory; see [Request Tracing](AGENTS.md#8-request-tracing) for the retention and diagnostic logging cautions. Antigravity itself
saves conversations (see [Setup](#alternative-use-the-antigravity-engine)).

---

## Requirements

- **Node.js 18+** (as declared by the package)
- For the default Claude engine: the **Claude Code CLI** (`claude`) on your PATH, and signed in with the vendor CLI for inference (`claude --version` checks the binary, not sign-in). Which account types the vendor allows is the vendor's decision.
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
