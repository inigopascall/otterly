---
verified: 2026-11-28
verified_by: workhorse
---

# Otterly: Architecture

## 0. Document Purpose

This document orients an AI/engineer working on this fork of **Otterly** — an
OpenAI-compatible HTTP shim over the Claude Code CLI (or, optionally,
Antigravity's `agy`). It describes the
architecture, the security model, and the request paths. Read §1–§2 for
orientation, §3 onward for file-level detail.

---

## 1. Birds-Eye Overview

**What Otterly is:** a local server that speaks the OpenAI API. Clients like
**AiderDesk** and **Cherry Studio** send standard OpenAI chat-completion
requests; Otterly fulfils them by driving the selected signed-in CLI. This uses a **flat-rate subscription**
instead of per-token API rates.

**Transport:** by default the `claude` CLI on PATH; verified startup requires a
discoverable `claude` or `claude-code` that passes the isolation probe (§5).
`verifyCli: false` skips the check. `OTTERLY_ENGINE=agy` (CLI server) or
`startApiServer({ engine: "agy" })` (embedded) switches the whole process to
Antigravity's `agy` instead. There is no per-request routing (§5).

**Behaviour:**
- With Claude, each run is one `claude -p --input-format stream-json --output-format
  stream-json` process. The conversation is written to its stdin as stream-json
  user messages, so large prompts never hit `E2BIG` ("argument list too long").
- Streaming emits incremental text deltas; the final consolidated block is
  suppressed once deltas have been sent.
- A function-calling bridge converts the model's tool-call intent into OpenAI
  `tool_calls`, so clients drive tool execution. With `OTTERLY_NATIVE_TOOLS=1`,
  an eligible streamed request gives the model the client's tools natively
  instead, on either engine (§13).
- Every run is isolated unless the caller opts in (§2).
- The Claude CLI runs with `--include-partial-messages --thinking-display summarized`, so
  the model's summarised thinking and its reply arrive as `stream_event` lines
  while they are generated. Streamed responses relay them as
  `reasoning_content` and `content` chunks (§11).
- With Claude, when `clientToolCalls` is enabled, unexpected native tool inventory or activity
  is rejected; a native `tool_use` block is rejected as soon as it starts. A
  non-streamed request gets HTTP 502; a streamed one has its connection dropped
  so the client retries (§11).

---

## 2. Security Posture

- **Isolation** — for Claude, `buildCLICommand` in `engine.ts` gives every run
  (agy has its own isolation, §5):
  - `--tools ""`: no built-in tools, including any a later Claude Code release adds;
  - `--disallowedTools "*"`: a deny rule matching every tool, whatever its source;
  - `--safe-mode`: no CLAUDE.md, hooks, plugins, skills, MCP servers or auto memory;
  - `--setting-sources ""`: no user, project or local settings;
  - `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`: no MCP servers.

  The HTTP routes and `/ws` never opt out, except native client-tool mode (§13),
  which has its own fixed flag set and checks. A library caller opts in with `tools`
  (named built-ins, or `["default"]` for Claude Code's default set), which drops
  `--disallowedTools "*"`, or with `mcpServers`, which also drops `--safe-mode`,
  because safe mode stops servers named in `--mcp-config` from loading.
- **Startup check** — with Claude, before listening, the server runs `verifyClaudeCLI()`: one
  start of the CLI with the default flags and a user message marked
  `shouldQuery: false`, which the CLI records without calling the model, so it
  costs nothing. The server refuses to start if the CLI is missing, exits
  non-zero, or reports any tool or MCP server in its `system/init` message.
  `verifyCli: false` on `startApiServer` skips the check; the tests use it.
- **Native tool activity** — with Claude and `clientToolCalls`, unexpected native
  inventory/activity is rejected as soon as it appears: HTTP 502 for a
  non-streamed request, a dropped connection for a streamed one. This is
  detection, not a pre-execution sandbox. `maxTurns` is forwarded to the CLI.
- **Permission handler** — a library caller's `onPermission` answers the CLI's
  `can_use_tool` requests over stdio (§5). Read-only tools such as `Read` may run
  without a request. A request that arrives with no handler set is denied.
- **Unparsed tool-call intent** — a tool-enabled reply that cannot be parsed or
  repaired into OpenAI `tool_calls` is rejected rather than returned as prose
  (HTTP 502 non-streamed; a dropped connection streamed, §11), when it shows
  tool-call intent: the `{`"tool_calls"`: …}`
  envelope, or `<invoke name="X">` markup where `X` is a tool the request
  offered. Markup inside a code fence or an inline code span does not count, so a
  reply that discusses the syntax stays prose. See `looksLikeToolCallIntent` in
  `tool-call-repair.ts`.

### Accepted limitations

- **No temperature control** — the CLI exposes no sampling-temperature flag.
- **History flattening** — Otterly collapses multi-turn history into a single
  prompt (structural to the shim design).

---

## 3. Files (Map)

| File | Role |
|---|---|
| `src/cli.ts` | Parses flags and environment variables; starts the server |
| `src/engine.ts` | Claude engine, CLI command builder, stdio transport, startup check, `spawnWithAbort` and `streamLines` |
| `src/events.ts` | Claude NDJSON → `AgentEvent` parser (`text_delta`, `thinking_delta`) |
| `src/session.ts` | Multi-turn `Session`: one CLI process per conversation (used by `/ws`) |
| `src/permissions.ts` | `wrapPermissionHandler`, `READONLY`, `AUTOPILOT` |
| `src/server/engine-factory.ts` | `makeEngine()` — the engine every HTTP inference route and `/ws` uses (Claude or agy, per process); tests replace it |
| `src/server/routes-openai.ts` | `/v1/chat/completions`; sets `clientToolCalls` |
| `src/server/ws-handler.ts` | `/ws` sessions |
| `src/server/models.ts` | Static Claude catalog and active-engine catalog selector |
| `src/agy.ts` / `src/agy/` | Antigravity adapter, native client tools, startup checks and catalog discovery |
| `src/server/agy-quota.ts` | Antigravity quota and inference holds |
| `src/server/openai-compat.ts` | OpenAI translation and the tool bridge |
| `src/server/sse-stream.ts` | `SseStream`: the SSE chunks of one streamed completion |
| `src/server/tool-call-stream.ts` | `ToolCallStreamer, reconcileStreamedCalls`: live tool calls |
| `src/server/native-tools.ts` | Native client-tool mode (§13): eligibility, the placeholder MCP server, name resolution, argument coercion, the startup check |
| `src/server/retry-notice.ts` | The attempt ledger: failed attempts per request fingerprint (`settleAttempt`), the retry notice, and the cap (`MAX_ATTEMPTS`) |
| `src/server/quota.ts` | `QuotaTracker` and its singleton `quota`: subscription usage for `GET /api/quota` from `claude -p /usage`, `claude auth status` and `rate_limit_event` lines, and the usage limit (§12) |
| `tests/fixtures/fake-claude.mjs` | A stand-in CLI that speaks stream-json, for `tests/cli-transport.test.ts` |
| `tests-cli/claude-cli.test.ts` | The CLI suite: checks the real installed `claude` (§7) |

---

## 4. Running

    otterly serve -p 11435 -d /path/to/project

With no `-d`, the server uses an empty scratch directory under the system temp
folder (`SCRATCH_DIR`). The agy transport ignores this directory and uses a
fresh one per run (§5). In a client (e.g. AiderDesk), add an OpenAI-Compatible
provider with base URL `http://localhost:11435/v1`.

`-H`/`--host <address>` sets the interface the server listens on, e.g.
`--host 127.0.0.1`; `startApiServer` takes it as `host`. With no `--host`, the
server listens on all interfaces.

---

## 5. Transport

Use one server engine per process, including when embedding Otterly. The
explicit `claude` library export remains a Claude client.

### Claude CLI

- **Finding the CLI** — `findClaudeCLI()` looks for `claude`, then `claude-code`,
  on PATH, and caches its path and `--version` output. The startup banner's
  `Claude CLI` line shows both. Without a CLI,
  every Claude run fails with `SDK_NOT_FOUND`.
- **One-shot runs** (`/v1/chat/completions`, `/api/run`, `/api/stream`, Ollama
  routes) use `run()`/`stream()`: one user message, and stdin is closed when its
  `result` arrives.
- **`Session`** (library and `/ws`) keeps one CLI process for the whole
  conversation: each `send()` writes the next user message, and the CLI emits
  one `result` per turn. `resume`, on a one-shot run or a session, passes
  `--resume <session id>`.
- **Permission requests** — with a handler set, the CLI runs with
  `--permission-prompt-tool stdio` and sends
  `{"type":"control_request","request_id":…,"request":{"subtype":"can_use_tool","tool_name":…,"input":…}}`
  on stdout. `createCLIQueryFn` answers on stdin with
  `{"type":"control_response","response":{"subtype":"success","request_id":…,"response":{"behavior":"allow","updatedInput":…}}}`,
  or `"behavior":"deny"` with a `"message"`. This is the protocol the Agent SDK
  uses; `tests/cli-transport.test.ts` and the CLI suite cover it.
- **Tested version** — `TESTED_CLAUDE_CLI_VERSION` in `engine.ts` is the Claude
  Code version the CLI suite last passed against. The banner warns when the
  installed version differs.
- **After a Claude Code upgrade**, run the CLI suite (§7). If it passes, set
  `TESTED_CLAUDE_CLI_VERSION` to the new version. If it fails, go back to the
  previous Claude Code version and open an issue with the failing output.
  `--thinking-display` is absent from the official CLI reference, so it is the
  flag most likely to change; the suite checks it.

### Antigravity (`agy`)

Set `OTTERLY_ENGINE=agy` for the CLI server, or `startApiServer({ engine: "agy" })`
when embedded. The choice is process-wide; there is no per-request routing.

- **Fit** — the agy adapter plugs into the shared engine, `Session` and tool
  bridge, including native client-tool mode (§13).
- **Isolation** — each run uses a fresh working directory, ignoring the caller's.
  An agent file requests no tools and adds the caller's instructions on top of
  Google's built-in prompt. Strict deny-all settings are the execution guard,
  because agy still advertises its full built-in tool list at `init` even when
  isolated; that list is an inventory, not a permissions grant. The agent and
  strict mode are verified in each run. Ordinary mode rejects tool steps except
  internal task bookkeeping. In native client-tool mode, a client-tool step must
  end refused; internal resource tools are tolerated (see `AGY_INTERNAL_TOOLS`).
- **Finding the CLI** — `OTTERLY_AGY_BIN` is authoritative when set. Otherwise
  Otterly looks on PATH, then at `~/.local/bin/agy`.
- **Startup** — verified startup checks the binary, models and quota, then
  makes one real model call to verify that inference works under isolation.
  `verifyCli: false` skips quota validation and the model probe, but still
  attempts binary and model discovery.
- **Catalog** — `agy models` is the source of truth. The first listed model is
  the default. The catalog refreshes in the background, and the last good one is
  kept if a refresh fails.
- **Output** — agy gives no thinking text, and `xhigh` can be silent for a long
  time. A suffix on the model ID wins over `reasoning_effort`.
- **Conversations** — agy saves conversations itself. After a one-shot run or
  `Session` ends, Otterly attempts to delete the reported ID in the background
  if that run created the conversation. Resumed conversations are left untouched.

## 6. Deploying to the zbook

The zbook runs three systemd user units: `otterly@airship` (127.0.0.1:11445),
`otterly@iwd` (127.0.0.1:11446), and `otterly@google` (127.0.0.1:11447),
with the Google unit using `OTTERLY_ENGINE=agy` and native client tools on.
Each runs from one of two clones of this repository; which clone a unit runs is
set per unit. How to tell, how to deploy, and how to upgrade the `claude` CLI
there: KB `Ops/zbook-stack/31-otterly-and-9router-fork.md`.

## 7. Running tests

Run the Vitest that `package.json` pins, from the repo's own `node_modules`:

```
pnpm exec vitest run
```

The default test configuration disables discovery of both installed CLIs.
Tests fake the CLI by injecting a query function: with
`setQueryFnForTests()`, as the server tests do, or as the second argument of
`new ClaudeEngine()`. `tests/cli-transport.test.ts` drives the stdin/stdout
protocol against `tests/fixtures/fake-claude.mjs`.

The **CLI suite** (`tests-cli/`) checks the real installed `claude`: the
startup check, every flag Otterly can pass (at no cost), and a few short,
low-effort conversations on the subscription (streaming, a two-turn session,
resume, a denied and an approved write). Run it after every Claude Code
upgrade (§5):

```
pnpm exec vitest run --config vitest.cli.config.ts
```

The **agy suite** is independent of both. It is real: it needs a signed-in `agy`
CLI and uses the account's allowance.

```
pnpm run test:agy
```

## 8. Request tracing

Set `OTTERLY_TRACE=1` (or `OTTERLY_TRACE_DIR=/some/path`) before starting the
server. The default location is `~/.otterly/traces`.

```
OTTERLY_TRACE=1 otterly serve -p 11435
```

Every structured log line is mirrored to `<dir>/otterly.log`, and each
`/v1/chat/completions` request gets a directory `<dir>/<timestamp>-<requestId>/`
containing:

| File | Contents |
|---|---|
| `request.json` | The OpenAI request body as received |
| `command.txt` | The exact CLI command line (`claude` or `agy`), shell-quoted |
| `prompt.txt` | Every stream-json line written to the CLI's stdin, in order: user messages and answers to permission requests; agy puts the caller's system prompt in `agent.md` and traces that alongside stdin user messages |
| `run-result-event.txt` | Text carried by the `result` line |
| `run-text-blocks.txt` | Concatenation of every assistant text block |
| `run-text-deltas.txt` | Concatenation of every streamed delta |
| `run-final.txt` | The text `run()` chose to return |
| `engine-text.txt` | Engine text entering the function-calling path |
| `unparsed-prose.txt` | A tool-enabled reply returned to the client as prose |
| `unparseable-tool-call.txt` | A reply that failed with 502, or whose stream was dropped |
| `stream-sent.txt` | The reply text written to the SSE stream |
| `stream-reasoning.txt` | The reasoning text written to the SSE stream |
| `sse-out.tsv` | One row per SSE chunk sent: ms since the stream opened, kind (`start`, `reasoning`, `content`, `tool_start`, `tool_args`, `finish:<reason>`, `error:<code>`, `drop`), bytes |
| `response-text.txt` | Exactly what was returned non-streamed |
| `cli-stdout.live.ndjson` | The CLI's stdout lines as they arrived; present even when the run was killed |
| `cli-stderr.txt` | The CLI's stderr as it arrived |
| `cli-timing.tsv` | One row per stdout line: ms since spawn, ms since the previous line, line length, event type |

Comparing `run-text-blocks.txt` against `run-final.txt` and `stream-sent.txt`
locates a missing opening section at a specific stage.

### Where diagnostics go

Diagnostic lines carry prompt and response excerpts, so they are written to
`<dir>/otterly.log` and nowhere else. The server's own console keeps showing
`request_start` / `request_end`, `request_fingerprint`, `cli_progress` and
the warn and error lines of §9–§11, but not the diagnostics.

Set `OTTERLY_LOG_VERBOSE=1` to mirror diagnostics to the console as well.
Without either variable set, diagnostics are not produced at all.

Log messages worth grepping: `run_text_sources`, `cli_spawn`, `cli_stdout`,
`cli_result_line`, `cli_line_unparsed`, `tool_call_parsed`,
`tool_call_none_parsed`, `tool_call_unparseable`,
`tool_call_unparseable_detail`, `native_tool_call_blocked`,
`native_tool_inventory_detected`, `stream_summary`, `fc_response`,
`response_text`, `cli_timing`, `cli_terminated`, `request_timeout`,
`response_unsettled`, `cli_progress`, `stream_dropped_for_retry`,
`tool_call_repaired`, `request_fingerprint`, `cli_api_error`,
`retry_cap_reached`, `request_refused_after_failures`,
`native_classifier_refusal`.

`request_fingerprint` and `stream_dropped_for_retry` carry the same 12-character
`fingerprint` for a request and its retries; `request_fingerprint` also carries
the `attempt` number. `cli_api_error` records an API failure reported by the
CLI (overload, rate limit, safeguard refusal) with its `apiErrorStatus` and the
CLI text. A 429 whose text names the spend limit also starts the Fable
spend-limit hold (§12). With Claude, for an exact `result.is_error === true` and
`api_error_status === 429`, structured-429 recovery applies to the OpenAI HTTP
route: non-streamed requests get HTTP 429 and streamed requests are dropped to
trigger one retry (§11) regardless of the result wording; other status handling is
unchanged, and the CLI text is logged.

`tool_call_unparseable` is the terse console line for a 502; the bytes that
caused it are in `tool_call_unparseable_detail` and in
`unparseable-tool-call.txt`.

At startup and then hourly, trace directories older than 7 days are deleted;
`OTTERLY_TRACE_RETENTION_DAYS` overrides the number of days. `otterly.log` is
rotated to `otterly.log.1` when it reaches 50 MB, keeping three old files
(`pruneTraces` and `rotateLogIfNeeded` in `server/trace.ts`).

## 9. Timeouts and progress

A Claude run is stopped in either of two cases:

- **No output for 5 minutes** (the idle limit). The CLI prints the model's
  thinking and its reply as they are generated, so silence means the run
  has stopped making progress. With agy this is a poor predictor: it prints no
  thinking, so a long silence at high effort may be legitimate rather than a
  stall (§5); the same idle limit still applies.
- **45 minutes in total** (the hard cap), however much output there is.

Override either, in seconds:

    otterly serve --idle-timeout 600 --request-timeout 3600 --stream-timeout 3600
    OTTERLY_IDLE_TIMEOUT=600 OTTERLY_REQUEST_TIMEOUT=3600 OTTERLY_STREAM_TIMEOUT=3600 otterly serve

`--request-timeout` sets the hard cap for non-streamed requests and
`--stream-timeout` for streamed ones. A flag takes precedence over its
environment variable. The startup banner prints the values in force on its
`Timeouts` line.

When a run is stopped, the client gets an answer — on `/v1/chat/completions`:

- non-streamed: HTTP **504** with `"type":"timeout_error"`;
- streamed, hard cap: an error chunk with `"code":504`, then `data: [DONE]`;
- streamed, idle limit: the connection is dropped, which the client retries (§11).

On the native and Ollama routes a stopped run ends without a timeout body:
`/api/run` answers 499 `Request aborted` when its deadline fired, and
`/api/stream` and the Ollama routes just end the response.

The error message says which limit was hit. The console shows
`request_timeout`. Timeouts do not trip the circuit breaker.

Every 30 s, a running Claude request prints a `cli_progress` line on the
console: `elapsedS`, `lines`, `thinkingTokens`, and `silentS` (seconds since the
CLI last printed anything).

`request_end` always carries an `outcome`: `ok`, `timeout`,
`client_disconnected`, `dropped_for_retry` or `error`. A request whose client
hung up is logged with status 499; a stream Otterly dropped so the client
retries (§11) is logged as `dropped_for_retry` with status 502. If a handler returns without answering, `settleResponse` in
`server/settle.ts` answers for it (504 after a timeout, otherwise 500) and the
console shows `response_unsettled`.

The Claude CLI's own hard timer is set 60 s past the server's hard cap
(`CLI_BACKSTOP_MS` in `engine.ts`), so the server always reports the timeout
first.

A `Session` has no hard cap, since it waits between turns for as long as its
caller does. The idle limit does not count the time it spends waiting for its
next message or for a permission handler's decision.

Claude CLI children run in their own process groups, so Ctrl+C in the server's
terminal does not reach them. On SIGINT or SIGTERM the server sends SIGTERM to
every live child, drains for up to 10 s, then sends SIGKILL (`killAllChildren`
in `engine.ts`).

With tracing on, `cli_timing` records each run's `firstLineMs`, `maxGapMs` and
`peakThinkingTokens`. `cli_terminated` records why a run was stopped
(`aborted`, `timeout`, `idle` or `killed`) and how much output it had produced.

## 10. Reasoning effort

One-shot `/v1/chat/completions` requests default to `medium` reasoning effort.
`reasoning_effort` accepts `low`, `medium`, `high`, `xhigh`, or `max`, which the
Claude CLI receives unchanged. The OpenAI values `none` and `minimal` are forwarded as
`low`, the CLI's lowest level. Any other value returns HTTP 400. With Claude, the CLI
receives the selected value as `--effort`, visible in each trace's
`command.txt`. Reused sessions retain their construction options. With agy, an
effort suffix on the model ID selects the effort and suppresses `--effort`;
`reasoning_effort` is still validated (§5). Covered by
`tests/server/reasoning-effort.test.ts`.

## 11. Streamed responses

A streamed `/v1/chat/completions` response opens with an assistant-role chunk
and streams the reply as `delta.content`. Claude also supplies model thinking
text, which AiderDesk shows in its collapsible `reasoning_content` block. agy
supplies no model thinking text; either engine can still carry an Otterly retry
notice in `reasoning_content`. Keepalive comments keep the stream open during
silence; a normal finish carries `finish_reason` and `usage`, then `[DONE]`.

With client `tools`, the reply is classified as it arrives
(`ToolCallStreamer`): prose streams as `content`; in a reply that is a
`{"tool_calls": …}` envelope, each call is sent as its own `tool_calls` entry
as soon as its name is known, and its arguments follow as they are written;
anything that may be tool-call markup is held back until the end. The finished
reply is then parsed as in the non-streamed path, and that parse decides:

- the calls match what was streamed (`reconcileStreamedCalls`):
  `finish_reason: "tool_calls"`;
- the reply is prose: held-back text is sent, `finish_reason: "stop"`;
- the reply shows tool-call intent but cannot be parsed, or the parse disagrees
  with what was streamed: the connection is dropped.

Clients on the AI SDK, AiderDesk among them, retry a dropped connection and
discard the partial reply; they do not retry an HTTP error, an in-stream
error, or a stream that ends with `finish_reason: "length"`. Otterly therefore
can drop the connection for an unparseable or unconfirmed tool call,
unexpected native tool activity, an idle timeout, or an upstream usage-limit
failure during the run. Claude signals the latter via a structured 429 result;
agy reports exhaustion in its error text. A later request that hits an active
quota hold gets HTTP 429 before the stream opens (§12). Failed agy init
isolation checks yield an in-stream error, not a retry. A native reply stopped by the safety
classifier is dropped too, except on the last permitted attempt, when it ends
normally with a note (§13). The retry's reasoning opens with a notice
such as `⚠️ Otterly: the previous attempt … (attempt 2)`; the console shows
`stream_dropped_for_retry`.

**One transparent retry per request** (`retry-notice.ts`). A failure that
happens on every run, retried as if it were transient, would repeat for ever.
So every `/v1/chat/completions` attempt is settled in an attempt ledger once
its response has ended (`settleAttempt`, called from `index.ts`), keyed by a
fingerprint of the request's model, messages and tools:

- a dropped stream, an in-stream error, a timeout or an HTTP 5xx counts as a
  failed attempt; a success clears the record; a client that hung up, an HTTP
  4xx answer or a refusal changes nothing;
- `dropForRetry` drops the stream only while fewer than `MAX_ATTEMPTS`
  attempts, this one included, have failed. Otherwise the stream ends with an
  in-stream error naming this attempt's reason and the previous one's
  (`retry_cap_reached`), which the client does not retry;
- an identical request that arrives after `MAX_ATTEMPTS` failures is refused
  without starting the CLI: an in-stream error when streamed, HTTP 400
  otherwise (`request_refused_after_failures`), and no circuit-breaker
  failure. It runs again after a success, once its record expires
  (`RETRY_NOTICE_TTL_MS` after the last failure or attempt, longer than the
  longest run), or as soon as the request changes, e.g. a new message.

The ledger is in memory and per process: each instance keeps its own, and a
restart forgets it.

Non-streamed tool requests are buffered, and fail with HTTP 502 as in §2.

## 12. Subscription quota

`GET /api/quota` uses the same Bearer key as inference when `OTTERLY_API_KEY`
is configured. The hold applies to HTTP inference, not `/ws`. The details
below describe Claude unless marked otherwise.

`GET /api/quota` reports the 5-hour and weekly usage of the Claude subscription
that the `claude` CLI is logged in to (`QuotaTracker` and its singleton `quota`
in `server/quota.ts`). The body has the shape of Anthropic's own usage
endpoint: `five_hour` and `seven_day`, each with `utilization` as a percentage
(0-100) and `resets_at` as ISO-8601, `limits` and `extra_usage` when
`claude /usage` supplied them, plus an `otterly` key holding `source`,
`observed_at`, `status`, `limited_until`, `live_error`, `config_dir` and
`account`. An authorized request returns HTTP 200 even with no data: in
that case it holds only `otterly`, with `source: "none"`. The other GET
routes stay open.

**Every figure comes from the `claude` CLI.** Otterly reads none of the CLI's
files, contacts no Anthropic address, and never identifies itself as the CLI.
`config_dir` is `$CLAUDE_CONFIG_DIR`, or `~/.claude` when that is unset, as a
string only. Three sources feed the body:

- **`rate_limit_event` lines**, which the CLI prints after each API response.
  `createCLIQueryFn` in `engine.ts` passes every one, from one-shot runs and
  `Session`s alike, to `quota.recordRateLimitEvent`, and still yields the line.
  There `utilization` is a fraction and `resetsAt` is in epoch seconds; they
  are stored as a percentage rounded to 2 decimals and as an ISO string.
- **`claude -p /usage`**, run through `spawnWithAbort` (`usageArgv` in
  `server/quota.ts`) with stdin closed, Otterly's own environment (so
  `CLAUDE_CONFIG_DIR` selects the account), the server's working directory,
  and a 60 s timeout (`USAGE_TIMEOUT_MS`):
  `claude -p /usage --output-format stream-json --verbose --safe-mode --setting-sources "" --strict-mcp-config --mcp-config '{"mcpServers":{}}'`.
  It makes no model call. The first stdout line carrying
  `usage_report.rate_limits` is mapped (`parseUsageOutput`): the `limits[]`
  entry of kind `session` becomes `five_hour` and `weekly_all` becomes
  `seven_day` (`percent` as `utilization`, `resets_at` as ISO-8601 with `Z`);
  `limits` and `extra_usage` are passed through whole, so `weekly_scoped`
  entries reach the client.
- **`claude auth status`** (`authStatusArgv`), with the same CLI, environment
  and working directory and a 30 s timeout (`AUTH_TIMEOUT_MS`). Its JSON gives
  `otterly.account`: `email`, `orgName` as `organization`,
  `subscriptionType` as `subscription_type` and `rateLimitTier` as
  `rate_limit_tier`, `null` for each one absent. `account` is `null` when the
  command fails or says `loggedIn: false` (`parseAuthStatus`).

**Merge.** The body starts from the last good `/usage` result. For
`five_hour` and `seven_day`, a `rate_limit_event` observed after that result
replaces `utilization` and `resets_at`. A window whose `resets_at` has passed
is reported as `utilization: 0`, `resets_at: null`.

**When the commands run.** `/usage` also runs for blocked inference; auth status
remains `/api/quota`-only.

- A good `/usage` result is reused for 5 minutes (`LIVE_REUSE_MS`).
  `?refresh=1` skips the reuse, but `/usage` never runs more than once per
  60 s (`USAGE_MIN_INTERVAL_MS`).
- After a failed run (no CLI, a non-zero exit, a timeout, no `usage_report`
  line), none for 60 s (`LIVE_FAILURE_BACKOFF_MS`), `?refresh=1` included.
- Concurrent requests share one run.
- When inference is blocked, `/usage` is freshly run once per 60 s, including
  with `?refresh=1`; concurrent requests share the run and failures are backed
  off. No probe runs for unblocked inference.
- `claude auth status` runs at most once per 30 minutes (`ACCOUNT_REUSE_MS`),
  and on `?refresh=1` at most once per 60 s.
- The last good result is kept through failures; `otterly.live_error` says
  why the last `/usage` run was skipped or failed, and is `null` after a
  success.

**At the usage limit.** A `rate_limit_event` with `status: "rejected"` means
the account is at its usage limit. The hold lasts until that event's
`resetsAt`, or for 5 minutes after it when it has none (`LIMIT_HOLD_MS`). A
later event with any other status ends it at once, and a restart starts
without one (`usageLimit()` in `server/quota.ts`). What a fresh successful
`/usage` result does with a rejected event depends on its `rateLimitType`:

- `five_hour` / `seven_day`: cleared when that window reports a finite
  utilization with 0 <= n < 100; unknown, missing or invalid values remain
  blocked.
- `seven_day_overage_included`: narrowed to Fable when the report shows the
  weekly window with room, no exhausted session window, and the matching
  exhausted Fable window: an active `weekly_scoped` limit whose model display
  name is Fable, at 100%, with the same reset time to the second. The narrowed
  hold keeps the event's reset time.
- `overage`: the extra-usage rejection, which binds no plan window. Cleared
  when both subscription windows have room.

An in-flight probe that began before a newer rejected event cannot clear that
newer limit.

**Fable-scoped holds.** Two holds bind Fable requests only (`fableLimit` in
`server/quota.ts`): the narrowed `seven_day_overage_included` hold above,
which lasts until its reset or until a later `/usage` run shows the Fable
window below 100%, and the spend-limit hold that `recordRefusal`
(`server/quota.ts`, called from `engine.ts` when the 429 is logged) starts
when a Fable request's CLI run answers with API error 429 and the spend-limit
wording (`SPEND_LIMIT_HOLD_MS`, one hour). The spend-limit
hold lifts early when a `/usage` run that began after it shows `extra_usage`
enabled and below its limit. An allowed `rate_limit_event` ends neither.

**The inference gate.** After auth, before the inbound rate limiter, circuit
breaker and queue, an account-wide hold answers every request with HTTP 429.
A Fable-scoped hold is checked after the body is parsed and answers only a
request whose model is explicitly Fable (`isFableModel`): a request that
omits the model, names another model, or reuses a live session runs, and
Claude's own answer decides. Because a streamed reply's headers have already
gone out by the time a mid-run refusal happens, the first Fable request after
the extra usage ran out still fails on the account; the hold catches every
later one. While any hold is active the gate also probes `/usage`
(never more than once per `USAGE_MIN_INTERVAL_MS`), so the request that
carries the probe waits for it. The gate answers HTTP 429 without starting a
model run or counting a circuit-breaker failure, with `Retry-After` set to
the seconds until the hold lifts, rounded up and at least 1, and the message
`Claude usage limit reached (<type>); resets at <ISO-8601>.` — `<type>` is
the event's `rateLimitType`, `unknown` when it names none, `spend_limit` for
the refusal hold. `/v1/chat/completions` carries the message as
`{"error":{"message":…,"type":"rate_limit_error","code":429}}`, the other
four paths as `{"error":…}`. `/ws` is unaffected.

`otterly.limited_until` in `GET /api/quota` is the time the limit lifts, as
ISO-8601, while it lasts, and `null` otherwise. Covered by
`tests/server/usage-limit-route.test.ts` and `tests/server/quota.test.ts`.

**agy quota.** The entry point is `src/server/agy-quota.ts`. Its usage source is
`agy usage --json`, not `/usage` typed into a prompt. Every group is exposed;
the optional time-window aliases and the inference gate use the first group
whose name starts with Gemini, or the first group otherwise. A run reporting
exhaustion or an exhausted active bucket in that group starts a hold. The hold
lasts until the latest reset among the exhausted buckets, or a short fallback when no
future reset is known. A report requested after the hold began can clear it
early if every bucket in the primary group has room. Held HTTP inference gets
429 with `Retry-After`.

## 13. Native client-tool mode

Both engines support it. What follows describes Claude; how agy differs is
at the end of this section.

Off unless the server runs with `OTTERLY_NATIVE_TOOLS=1` (`nativeTools` on
`startApiServer`). For an eligible request it replaces the text instruction of
§2 and §11: the model gets the client's tools as real tools, calls them in its
own trained form, and its turn ends at the calls, so nothing is parsed out of
reply text.

**Eligible** (`nativeToolsIneligible` in `server/native-tools.ts`): a streamed
request whose `tools` are functions with unique names matching
`^[A-Za-z0-9_-]{1,56}$`, and whose `tool_choice` is unset or `auto`. Every
other request takes the text-instruction path, unchanged; with the switch on, a
diag line `native_tools_fallback` gives the reason for a request that offers tools. `Session` and `/ws` never
use the mode.

**What the CLI gets** (`handleNativeToolStream` in `routes-openai.ts`):

- One MCP server, `c`: a placeholder written for each request into a private
  `otterly-native-*` directory in the system temp folder, and removed when the
  request ends. It lists the request's tools and executes nothing; a `tools/call`
  that reaches it is logged and answered with an error. The model
  sees each tool `x` as `mcp__c__x`.
- The flags of `nativeClientToolFlags` in `engine.ts`: `--tools ""`,
  `--setting-sources ""`, `--strict-mcp-config` with that one server,
  `--permission-mode dontAsk`, `--permission-prompts none`, `--restricted`,
  `--disable-slash-commands`, `--no-session-persistence`,
  `--include-hook-events` and `--max-turns 1`. Don't-ask mode with no
  permission prompts makes the CLI refuse every call itself. `--safe-mode`
  would stop the placeholder server loading; `--restricted` keeps CLAUDE.md,
  AGENTS.md and auto memory out instead. `buildCLICommand` throws for any
  option that would widen the run.
- The history flattened as in §1, with each offered tool written `mcp__c__x`,
  and no tool instruction or reminder.

**Isolation checks**

- At startup, `verifyNativeClientTools` starts the CLI once with the native
  flags, offering one tool and sending a message marked `shouldQuery: false`,
  so the model is not called. The server refuses to start unless the CLI exits
  0, `checkNativeInit` passes and no call reached the placeholder. The banner
  then shows `Client tools  : native (isolation verified)`.
- In each run, `NativeTurnReader` in `engine.ts` requires the `system/init`
  line to pass `checkNativeInit`: the tools exactly `mcp__c__<name>` for each
  offered name; one MCP server, `c`, connected; no skills, slash commands or
  memory paths; `permissionMode` `dontAsk`. It rejects any block whose type
  ends in `tool_use` other than `tool_use` itself, and requires every
  `tool_result` the CLI writes to be an error. These failures are
  `TOOL_ISOLATION`, answered with an in-stream error (code 502), which the
  client does not retry.
- The reader allows one API message, plus one more after each `system/api_retry`
  line: the CLI retrying a failed API request by itself. The failed attempt's
  calls are discarded and a `turn_retry` event is yielded; the route adds a
  retry line to the reasoning, or drops the stream for a retry (§11) when reply
  text had already been sent. Any other shape the reader does not expect, such
  as a second message with no retry before it, is `NATIVE_TURN_UNEXPECTED`: the
  stream is dropped so that the client retries, not answered with an error.
- After the run, the route counts the `tools/call` entries in the
  placeholder's log (`countToolCallsReceived`). Unless the count is 0, no tool
  call is sent and the reply is an in-stream error (code 502).

**Reading the calls.** A call's arguments are its `input_json_delta`
fragments from the `stream_event` lines, joined. The `tool_use` input in the
`assistant` line is never used: the CLI can alter it (in one run, an escape
sequence inside a string came out as the character it encodes). A turn that
ends in calls has `stop_reason` `tool_use`, then a `result` line with
`subtype` `error_max_turns`, then exit code 1; the engine treats that as the
turn's normal end (`native_tool_turn_exit`). The route then:
- resolves each name: `mcp__c__x` is `x`; a plain offered name is accepted and
  counted as a name fix; any other name is sent without the prefix, with a
  warn line `native_tool_unknown_name`;
- replaces each top-level argument that is a string holding JSON of the type
  its schema declares with that JSON (`coerceNativeArguments`);
- sends the calls after all content, and ends with
  `finish_reason: "tool_calls"`.

It drops the stream for a retry (§11) when the calls did not end with
`stop_reason` `tool_use`, when a call's arguments are not a JSON object, or
when a reply with no calls shows tool-call intent.

**A reply cut off at its output limit** (`stop_reason` `max_tokens`) is never
retried, because the same request would stop the same way. At that
`turn_stop` the route stops reading, which stops the CLI before its own
output-limit recovery (asking the model to continue) can start. Every call of
the turn, finished or not, is discarded. The reply ends with a note in
`content`, which the model sees in its history, saying what was lost and to ask
for smaller steps or a lower reasoning effort, then `finish_reason: "length"`
with usage (`native_output_limit`). The `turn_stop` event carries the
`message_delta` usage and the names of calls left unfinished
(`NativeTurnReader`).

**A reply stopped by the safety classifier** (`stop_reason` `refusal`):
Anthropic documents `refusal` as the stop reason its safety classifiers return.
A model that declines in its own words writes an ordinary reply and is not
affected. After a refusal the CLI sends a second API request of its own,
telling the model its reply was stopped, and that second message would trip the
one-message rule (`NATIVE_TURN_UNEXPECTED`). So, as for `max_tokens`, the route
stops reading at the `turn_stop`, which stops the CLI so that its follow-up
reply is never read, and discards every call of the turn, finished or not.
Unlike `max_tokens`, a refusal is retried, because it is not deterministic: a
fresh sample of the same request can pass. On the first attempt the stream is
dropped for the client's retry (§11). On the last permitted attempt the reply
ends with `finish_reason: "stop"` and a note in `content`
(`classifierRefusalNote` in `routes-openai.ts`), not an error, so that a client
that keeps the reply in its history, as AiderDesk does, shows the model why;
it can then change approach, e.g. write large files in parts. Each refusal logs
`native_classifier_refusal`.

**Traces** gain `native-tool-calls.json` (each call's raw and resolved name,
arguments and fixes) and `native-mcp.log.ndjson` (the placeholder's log).
Log messages: `native_tool_calls`, `native_tool_turn_exit`,
`native_tools_fallback`, `native_tool_unknown_name`,
`native_tool_call_reached_server`, `native_tool_isolation_failed`,
`native_tool_isolation_violation`, `native_tool_inventory_mismatch`,
`native_turn_api_retry`, `native_turn_retried`, `native_turn_unexpected`,
`native_output_limit`, `native_classifier_refusal`.

**Tests:** `tests/native-tools.test.ts`, `tests/engine-native-tools.test.ts`
and `tests/server/native-tools-route.test.ts`; in the CLI suite,
`tests-cli/native-client-tools.test.ts` runs the startup check against the real
CLI, at no cost.

### With agy

agy shares Claude's native response path by emitting Claude-shaped lines that
`NativeTurnReader` consumes. Real init verifies the agent and strict mode;
client steps are refused and matched to `PreToolUse` hook records, with the
placeholder log also checked. A synthesized inventory is not evidence. Claude's
`max_tokens` and refusal stop handling does not carry over, since the adapter
emits `tool_use` or `end_turn`.

Start reading at `src/agy/native.ts`. What differs is how the tools reach the
model and how the calls are caught.

- **How the tools reach the model.** The route's placeholder server goes into a
  workspace MCP config in the run directory, with every tool marked eager;
  without that the model gets only a generic wrapper and no schemas. The agent
  file still lists no tools, because naming MCP tools there stops agy from
  starting. The model sees tool `x` as `mcp_c_x`, so the flattened history uses
  that name for agy. agy's `init` never lists MCP tools, so the inventory cannot
  be checked there; each run checks the agent and strict mode, and every tool
  step, instead.
- **How the calls are caught.** A `PreToolUse` hook records each call and
  denies client-tool calls. A `PreInvocation` hook ends the turn before the model call that
  follows a call to a client tool, so the turn stops at its calls. agy's own
  task and resource tools stay visible to the model; a call to one is denied
  by the hook and ignored by the adapter, and the turn goes on.
- **Startup** with `verifyCli` makes one more real model call: it offers a
  single probe tool and passes only when exactly that call comes back with the
  value it asked for and nothing reached the placeholder.
- `Session` and `/ws` never use the mode, as with Claude.

Traps:

- **A silent tool budget.** agy drops tool definitions once their total size
  passes a budget, largest first, with no signal anywhere; a dropped tool simply
  does not exist for the model. So Otterly fits the offered tools under a cap
  with a margin: descriptions are cut first, then the description annotations
  inside parameter schemas, never types, enums, required lists or a parameter
  that happens to be named `description`. The Tool reference in the agent file carries only the omitted description
  continuations and removed parameter notes. The fitted tool list still carries
  the retained text and schemas; the reference does not repeat them.
- **Only the hook has the full arguments.** The stream's tool steps trim long
  string values. Arguments are read from the hook log; the stream's steps are
  only matched against it, one for one, in order.
- **`toolSummary`.** agy adds this argument to every call. Otterly removes it,
  so a tool that declares a parameter of that name is ineligible.
- **A failing hook fails open.** If `PreToolUse` fails, the deny-all settings
  rule (`mcp(*)`) still refuses the call, and its missing record makes the steps
  and records disagree, which drops the stream for a retry; anything that did
  reach the placeholder is caught by the route's count, as for Claude. If
  `PreInvocation` fails, non-whitespace reply text after a client step drops
  the stream for a retry within the cap; absence of such text does not prove the
  hook ran.

The traces gain the run's MCP config and the hook log.

**On the zbook** the mode is a trial switched per instance (`otterly@iwd`,
`otterly@airship`) by `~/code/iwd/9router/zbook/native-trial.sh`
(`@code/9router/zbook/README.md`). `otterly@google` runs native mode always on,
set in its environment file.

## Verify

Run from the Z-Book. Expected values follow `#`.

```bash
git -C ~/.local/share/otterly-zbook/app remote get-url origin # /home/inigo/code/iwd/otterly
grep -Eq '^ExecStart=.*otterly-zbook/app/dist/cli\.js serve([[:space:]]|$)' ~/.config/systemd/user/otterly@.service # exit status 0, no output
```
