---
verified: 2026-11-28
verified_by: workhorse
---

# Otterly: Architecture

## 0. Document Purpose

This document orients an AI/engineer working on this fork of **Otterly** — an
OpenAI-compatible HTTP shim over the Claude Code CLI. It describes the
architecture, the security model, and the request paths. Read §1–§2 for
orientation, §3 onward for file-level detail.

---

## 1. Birds-Eye Overview

**What Otterly is:** a local server that speaks the OpenAI API. Clients like
**AiderDesk** and **Cherry Studio** send standard OpenAI chat-completion
requests; Otterly fulfils them by driving a locally installed,
already-authenticated Claude Code. This uses a **flat-rate subscription**
instead of per-token API rates.

**Transport:** the `claude` CLI on PATH, and nothing else. Otterly refuses to
start without it (§5).

**Behaviour:**
- Each run is one `claude -p --input-format stream-json --output-format
  stream-json` process. The conversation is written to its stdin as stream-json
  user messages, so large prompts never hit `E2BIG` ("argument list too long").
- Streaming emits incremental text deltas; the final consolidated block is
  suppressed once deltas have been sent.
- A function-calling bridge converts the model's tool-call intent into OpenAI
  `tool_calls`, so clients drive tool execution. With `OTTERLY_NATIVE_TOOLS=1`,
  an eligible streamed request gives the model the client's tools natively
  instead (§13).
- Every run is isolated unless the caller opts in (§2).
- The CLI runs with `--include-partial-messages --thinking-display summarized`, so
  the model's summarised thinking and its reply arrive as `stream_event` lines
  while they are generated. Streamed responses relay them as
  `reasoning_content` and `content` chunks (§11).
- When `clientToolCalls` is enabled, unexpected native tool inventory or activity
  is rejected; a native `tool_use` block is rejected as soon as it starts. A
  non-streamed request gets HTTP 502; a streamed one has its connection dropped
  so the client retries (§11).

---

## 2. Security Posture

- **Isolation** — `buildCLICommand` in `engine.ts` gives every run:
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
- **Startup check** — before listening, the server runs `verifyClaudeCLI()`: one
  start of the CLI with the default flags and a user message marked
  `shouldQuery: false`, which the CLI records without calling the model, so it
  costs nothing. The server refuses to start if the CLI is missing, exits
  non-zero, or reports any tool or MCP server in its `system/init` message.
  `verifyCli: false` on `startApiServer` skips the check; the tests use it.
- **Native tool activity** — with `clientToolCalls`, unexpected native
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
| `src/server/engine-factory.ts` | `makeEngine()` — the engine every HTTP route uses; tests replace it |
| `src/server/routes-openai.ts` | `/v1/chat/completions`; sets `clientToolCalls` |
| `src/server/ws-handler.ts` | `/ws` sessions |
| `src/server/models.ts` | Model catalog |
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
folder (`SCRATCH_DIR`). In a client (e.g. AiderDesk), add an OpenAI-Compatible
provider with base URL `http://localhost:11435/v1`.

`-H`/`--host <address>` sets the interface the server listens on, e.g.
`--host 127.0.0.1`; `startApiServer` takes it as `host`. With no `--host`, the
server listens on all interfaces.

---

## 5. Transport and the Claude CLI

- **Finding the CLI** — `findClaudeCLI()` looks for `claude`, then `claude-code`,
  on PATH, and caches its path and `--version` output. The startup banner's
  `Claude CLI` line shows both. There is no other transport: without a CLI,
  every run fails with `SDK_NOT_FOUND`.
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

## 6. Deploying to the zbook

The zbook runs Otterly as the systemd user units `otterly@airship` (127.0.0.1:11445) and
`otterly@iwd` (127.0.0.1:11446), each from one of two clones of this repository; which clone a
unit runs is set per unit. How to tell, how to deploy, and how to upgrade the `claude` CLI
there: KB `Ops/zbook-stack/31-otterly-and-9router-fork.md`.

## 7. Running tests

Run the Vitest that `package.json` pins, from the repo's own `node_modules`:

```
pnpm exec vitest run
```

`vitest.config.ts` sets `OTTERLY_DISABLE_CLAUDE_CLI=1`, which makes
`findClaudeCLI()` return null, so the default suite never spawns a real
`claude`. Tests fake the CLI by injecting a query function: with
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
| `command.txt` | The exact `claude` command line, shell-quoted |
| `prompt.txt` | Every stream-json line written to the CLI's stdin, in order: user messages and answers to permission requests |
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
spend-limit hold (§12). For an exact `result.is_error === true` and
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
  has stopped making progress.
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
CLI receives unchanged. The OpenAI values `none` and `minimal` are forwarded as
`low`, the CLI's lowest level. Any other value returns HTTP 400. The CLI
receives the selected value as `--effort`, visible in each trace's
`command.txt`. Reused sessions retain their construction options. Covered by
`tests/server/reasoning-effort.test.ts`.

## 11. Streamed responses

A streamed `/v1/chat/completions` response (`SseStream` in `sse-stream.ts`)
opens with a `role: "assistant"` chunk, then sends the model's thinking as
`delta.reasoning_content` and its reply as `delta.content` as they are
generated. The last chunk carries `finish_reason` and `usage`, followed by
`data: [DONE]`. After 5 s without a write, a `: keepalive` comment is sent.
AiderDesk shows `reasoning_content` as its collapsible thinking block.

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
drops the connection for an unparseable or unconfirmed tool call, a native
tool call, the idle limit and an exact structured 429 CLI result, and sends an
in-stream error for everything else. A native reply stopped by the safety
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

`GET /api/quota` reports the 5-hour and weekly usage of the Claude subscription
that the `claude` CLI is logged in to (`QuotaTracker` and its singleton `quota`
in `server/quota.ts`). The body has the shape of Anthropic's own usage
endpoint: `five_hour` and `seven_day`, each with `utilization` as a percentage
(0-100) and `resets_at` as ISO-8601, `limits` and `extra_usage` when
`claude /usage` supplied them, plus an `otterly` key holding `source`,
`observed_at`, `status`, `limited_until`, `live_error`, `config_dir` and
`account`. The answer is always HTTP 200; with no data it holds only
`otterly`, with `source: "none"`. When `OTTERLY_API_KEY` is set, the route
needs the bearer token, as the POST routes do, because it names the account;
the other GET routes stay open.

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

## 13. Native client-tool mode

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

**On the zbook** the mode is a trial switched per instance (`otterly@iwd`,
`otterly@airship`) by `~/code/iwd/9router/zbook/native-trial.sh`
(`@code/9router/zbook/README.md`).

## Verify

Run from the Z-Book. Expected values follow `#`.

```bash
cd /home/inigo/code/iwd/otterly
grep -c 'export const DEFAULT_TIMEOUT_MS = 45 \* 60 \* 1000' src/engine.ts       # 1
grep -c 'export const DEFAULT_IDLE_TIMEOUT_MS = 5 \* 60 \* 1000' src/engine.ts   # 1
grep -c 'export const PROGRESS_INTERVAL_MS = 30 \* 1000' src/engine.ts           # 1
grep -c 'export const CLI_BACKSTOP_MS = 60 \* 1000' src/engine.ts                # 1
grep -c '"cli_progress"' src/engine.ts                                           # 1
grep -c 'cli-stdout.live.ndjson' src/engine.ts                                   # 1
grep -c 'parts.push("--effort"' src/engine.ts                                    # 1
grep -F -c 'export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];' src/engine.ts # 1
grep -F -c 'options.effort = (effort ?? "medium") as EngineOptions["effort"];' src/server/routes-openai.ts # 1
grep -F -c 'new Map<string, string>([["none", "low"], ["minimal", "low"]])' src/server/routes-openai.ts # 1
grep -F -c 'reasoning_effort?: string;' src/server/openai-compat.ts          # 1
grep -F -c 'reasoning_effort must be one of:' src/server/routes-openai.ts     # 1
grep -F -c 'reasoning-effort.test.ts' AGENTS.md                              # 2
grep -c 'idle-timeout' src/cli.ts                                                # 1 or more
grep -c 'OTTERLY_IDLE_TIMEOUT' src/cli.ts                                        # 1 or more
grep -c 'killAllChildren' src/cli.ts                                             # 1 or more
grep -F -c '(default: 2700)' src/cli.ts                                          # 2
grep -F -c '(default: 300)' src/cli.ts                                           # 1
grep -c '504: "timeout_error"' src/server/openai-compat.ts                       # 1
grep -c 'settleResponse' src/server/index.ts                                     # 1 or more
grep -c '499' src/server/index.ts                                                # 1 or more
grep -F -c 'parts.push("--include-partial-messages", "--thinking-display", "summarized");' src/engine.ts # 1
grep -F -c 'export async function* streamLines' src/engine.ts                    # 1
grep -F -c 'type: "thinking_delta"' src/events.ts                               # 1
grep -F -c 'streamLines(cmd' src/engine.ts                                       # 1
test -e src/cursor-engine.ts || test -e src/cursor-events.ts || echo absent      # absent
grep -rlE 'cursor-agent|CursorEngine|getBackend|setBackend|bwrap' src tests | wc -l # 0
grep -F -c 'OTTERLY_DISABLE_CLAUDE_CLI: "1"' vitest.config.ts                    # 1
grep -F -c 'reasoning_content: text' src/server/sse-stream.ts                    # 1
grep -F -c 'export const KEEPALIVE_MS = 5000;' src/server/sse-stream.ts          # 1
grep -F -c 'this.response.destroy();' src/server/sse-stream.ts                   # 1
grep -F -c 'export function reconcileStreamedCalls' src/server/tool-call-stream.ts # 1
grep -F -c 'export const RETRY_NOTICE_TTL_MS = 60 * 60 * 1000;' src/server/retry-notice.ts # 1
grep -F -c 'export const MAX_ATTEMPTS = 2;' src/server/retry-notice.ts            # 1
grep -F -c 'const MAX_RECORDS = 1000;' src/server/retry-notice.ts                 # 1
grep -F -c 'export function settleAttempt' src/server/retry-notice.ts             # 1
grep -rlE 'recordDrop|dropCount|clearDrop' src tests | wc -l                       # 0
grep -F -c 'if (parsed.fingerprint) settleAttempt(parsed.fingerprint, res, outcome);' src/server/index.ts # 1
grep -F -c 'async function dropForRetry' src/server/routes-openai.ts              # 1
grep -F -c 'if (failedBefore + 1 >= MAX_ATTEMPTS) {' src/server/routes-openai.ts  # 1
grep -F -c 'if (failedAttempts(fingerprint) >= MAX_ATTEMPTS) {' src/server/routes-openai.ts # 1
grep -F -c '"retry_cap_reached"' src/server/routes-openai.ts                      # 1
grep -F -c '"request_refused_after_failures"' src/server/routes-openai.ts         # 1
grep -F -c 'markFailure(this.response, message);' src/server/sse-stream.ts        # 1
grep -F -c 'markFailure(this.response, reason ?? "was dropped");' src/server/sse-stream.ts # 1
grep -F -c 'the previous attempt' src/server/retry-notice.ts                     # 1
grep -F -c '"stream_dropped_for_retry"' src/server/routes-openai.ts              # 1
grep -F -c 'err.code === "NATIVE_TOOL_CALL"' src/server/routes-openai.ts         # 1
grep -F -c 'err instanceof CliUsageLimitError' src/server/routes-openai.ts       # 1
grep -F -c 'export const DEFAULT_TRACE_RETENTION_DAYS = 7;' src/server/trace.ts   # 1
grep -F -c 'export const LOG_ROTATE_BYTES = 50 * 1024 * 1024;' src/server/trace.ts # 1
grep -F -c 'OTTERLY_TRACE_RETENTION_DAYS' src/server/trace.ts                     # 2
grep -F -c 'startTraceRetention();' src/server/index.ts                          # 1
grep -F -c 'cli-stdout.ndjson' src/engine.ts                                     # 0
grep -F -c '"sse-out.tsv"' src/server/sse-stream.ts                              # 1
grep -F -c '"dropped_for_retry"' src/server/settle.ts                            # 2
grep -F -c '"request_fingerprint"' src/server/routes-openai.ts                   # 1
grep -F -c '"cli_api_error"' src/engine.ts                                       # 1
grep -F -c 'raw.is_error === true' src/engine.ts                                  # 1
grep -F -c 'opts.structured429ForOpenAI === true && apiStatus === 429' src/engine.ts # 1
grep -F -c 'structured429ForOpenAI?: boolean;' src/types.ts                       # 1
grep -F -c 'structured429ForOpenAI: true,' src/server/routes-openai.ts           # 1
grep -F -c 'abortController.signal.reason === err' src/engine.ts                  # 1
grep -c 'anthropic-ai/claude-code' package.json                                  # 0
grep -rlE 'resolveSDK|CLAUDE_BUILTIN_TOOLS|customSystemPrompt' src tests | wc -l # 0
grep -F -c 'parts.push("--tools", tools.join(","));' src/engine.ts               # 1
grep -F -c 'parts.push("--disallowedTools", "*");' src/engine.ts                 # 1
grep -F -c 'parts.push("--permission-prompt-tool", "stdio");' src/engine.ts      # 1
grep -F -c 'export const TESTED_CLAUDE_CLI_VERSION = "2.1.331";' src/engine.ts   # 1
grep -F -c 'export function setQueryFnForTests' src/engine.ts                    # 1
grep -F -c 'await verifyClaudeCLI()' src/server/index.ts                         # 1
grep -F -c '"test:cli": "vitest run --config vitest.cli.config.ts"' package.json # 1
test -f tests-cli/claude-cli.test.ts && echo present                             # present
test -f tests/fixtures/fake-claude.mjs && echo present                           # present
grep -F -c 'req.method === "GET" && path === "/api/quota"' src/server/index.ts   # 1
grep -A4 'path === "/api/quota"' src/server/index.ts | grep -c 'checkAuth(req, ctx)' # 1
grep -F -c 'await quota.refreshLimit(ctx.workingDir)' src/server/index.ts        # 1
grep -F -c 'jsonResponse(res, 200, await quota.snapshot({ refresh: url.searchParams.get("refresh") === "1", cwd: ctx.workingDir }));' src/server/index.ts # 1
grep -F -c 'if (t === "rate_limit_event") quota.recordRateLimitEvent(obj.rate_limit_info);' src/engine.ts # 1
grep -rnE 'credentials\.json|\.claude\.json|api\.anthropic\.com|oauth|User-Agent' src | wc -l # 0
grep -rn 'limit-reset' src | wc -l                                               # 0
grep -cE 'readFile|fetch\(' src/server/quota.ts                                  # 0
grep -F -c 'return [cli, "-p", "/usage", "--output-format", "stream-json", "--verbose", "--safe-mode", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}"];' src/server/quota.ts # 1
grep -F -c 'return [cli, "auth", "status"];' src/server/quota.ts                 # 1
grep -F -c 'run: (argv, o) => spawnWithAbort(argv, { cwd: o.cwd, timeoutMs: o.timeoutMs }),' src/server/quota.ts # 1
grep -F -c 'const LIMIT_WINDOWS = new Map([["session", "five_hour"], ["weekly_all", "seven_day"]]);' src/server/quota.ts # 1
grep -F -c 'organization: stringField(value, "orgName"),' src/server/quota.ts    # 1
grep -F -c 'async refreshLimit(cwd?: string): Promise<UsageLimit | null>' src/server/quota.ts # 1
grep -F -c 'this.limit.generation !== generation' src/server/quota.ts             # 1
grep -F -c 'Number.isFinite(window.utilization)' src/server/quota.ts             # 2
grep -F -c 'Math.round(fraction * 10_000) / 100' src/server/quota.ts             # 1
grep -F -c 'const EVENT_WINDOWS = ["five_hour", "seven_day"];' src/server/quota.ts # 1
grep -F -c 'if (!recorded || (this.live && recorded.at <= this.live.at)) continue;' src/server/quota.ts # 1
grep -F -c 'body[name] = { ...value, utilization: 0, resets_at: null };' src/server/quota.ts # 1
grep -F -c 'export const LIVE_REUSE_MS = 5 * 60 * 1000;' src/server/quota.ts      # 1
grep -F -c 'export const USAGE_MIN_INTERVAL_MS = 60 * 1000;' src/server/quota.ts  # 1
grep -F -c 'export const LIVE_FAILURE_BACKOFF_MS = 60 * 1000;' src/server/quota.ts # 1
grep -F -c 'export const USAGE_TIMEOUT_MS = 60 * 1000;' src/server/quota.ts       # 1
grep -F -c 'export const ACCOUNT_REUSE_MS = 30 * 60 * 1000;' src/server/quota.ts  # 1
grep -F -c 'export const AUTH_TIMEOUT_MS = 30 * 1000;' src/server/quota.ts        # 1
grep -F -c 'this.deps.env.CLAUDE_CONFIG_DIR || join(this.deps.homeDir(), ".claude")' src/server/quota.ts # 1
grep -cE 'writeFile|refresh_token|refreshToken' src/server/quota.ts              # 0
grep -F -c 'host:             { type: "string",  short: "H" },' src/cli.ts       # 1
grep -F -c 'host: values.host,' src/cli.ts                                       # 1
grep -F -c 'server.listen({ port, host: opts.host }' src/server/index.ts          # 1
test -f tests/server/quota.test.ts && echo 1                                      # 1
test -f tests/server/quota-route.test.ts && echo 1                               # 1
test -f tests/quota-event-tap.test.ts && echo 1                                   # 1
grep -F -c 'export const LIMIT_HOLD_MS = 5 * 60 * 1000;' src/server/quota.ts      # 1
grep -F -c 'private limit: { until: number; type: string; generation: number } | null = null;' src/server/quota.ts # 1
grep -F -c 'if (this.eventStatus === "rejected") {' src/server/quota.ts          # 1
grep -F -c 'resetsAt * 1000 : at + LIMIT_HOLD_MS,' src/server/quota.ts           # 1
grep -F -c 'type: stringField(info, "rateLimitType") ?? "unknown",' src/server/quota.ts # 1
grep -F -c 'retryAfterS: Math.max(1, Math.ceil((limit.until - now) / 1000)),' src/server/quota.ts # 1
grep -F -c 'limited_until: limit ? isoFromEpoch(limit.until, 1) : null,' src/server/quota.ts # 1
grep -F -c 'export const SPEND_LIMIT_HOLD_MS = 60 * 60 * 1000;' src/server/quota.ts # 1
grep -F -c 'export function isFableModel(model: unknown): boolean {' src/server/quota.ts # 1
grep -F -c 'recordRefusal(model: unknown, text: string): void {' src/server/quota.ts # 1
grep -F -c 'extraUsageHasRoom(parsed.body.extra_usage)' src/server/quota.ts # 1
grep -F -c 'if (apiStatus === 429) quota.recordRefusal(opts.model, text);' src/engine.ts # 1
grep -F -c 'if (usageLimit && !usageLimit.modelFamily) {' src/server/index.ts # 1
grep -F -c 'if (usageLimit?.modelFamily === "fable") {' src/server/index.ts # 1
grep -F -c '&& isFableModel(model)) {' src/server/index.ts # 1
grep -F -c 'const INFERENCE_PATHS = new Set(["/v1/chat/completions", "/api/run", "/api/stream", "/api/chat", "/api/generate"]);' src/server/index.ts # 1
grep -F -c 'Claude usage limit reached (${limit.type}); resets at ${new Date(limit.until).toISOString()}.' src/server/index.ts # 1
grep -F -c '"Retry-After": String(limit.retryAfterS)' src/server/index.ts         # 1
grep -F -c '? { error: { message, type: "rate_limit_error", code: 429 } }' src/server/index.ts # 1
awk '/sendAuthError\(res, format\)/{a=NR} /await quota\.refreshLimit\(ctx\.workingDir\)/{u=NR} /rateLimiter\.allow\(/{r=NR} END{print (a && a<u && u<r) ? "after auth, before the rate limiter" : "out of order"}' src/server/index.ts # after auth, before the rate limiter
grep -c 'usageLimit' src/server/ws-handler.ts                                     # 0
test -f tests/server/usage-limit-route.test.ts && echo present                   # present
test -f tests/server/openai-streaming.test.ts && echo 1                            # 1
test -f tests/server/routes.test.ts && echo 1                                     # 1
test -f tests/engine-streaming.test.ts && echo 1                                   # 1
grep -c 'pnpm dlx vites[t]' AGENTS.md                                            # 0
grep -c '^pnpm exec vitest run' AGENTS.md                                        # 2
grep -F -c '"vitest": "^3.0.0"' package.json                                     # 1
git -C ~/.local/share/otterly-zbook/app remote get-url origin                   # /home/inigo/code/iwd/otterly
grep -c 'otterly-zbook/app/dist/cli.js serve' ~/.config/systemd/user/otterly@.service # 1
grep -h OTTERLY_PORT ~/.config/otterly/airship.env ~/.config/otterly/iwd.env | tr '\n' ',' | sed 's/,$//'   # OTTERLY_PORT=11445,OTTERLY_PORT=11446
grep -c 'pnpm i [-]g' AGENTS.md                                                  # 0
grep -F -c 'nativeTools: process.env.OTTERLY_NATIVE_TOOLS === "1",' src/cli.ts       # 1
grep -F -c 'export function nativeToolsIneligible' src/server/native-tools.ts        # 1
grep -F -c 'const NATIVE_TOOL_NAME = /^[A-Za-z0-9_-]{1,56}$/;' src/server/native-tools.ts # 1
grep -F -c 'export const NATIVE_SERVER_NAME = "c";' src/server/native-tools.ts       # 1
grep -F -c 'mkdtempSync(join(tmpdir(), "otterly-native-"))' src/server/native-tools.ts # 1
grep -F -c -e '"--permission-prompts", "none",' -e '"--restricted",' -e '"--disable-slash-commands",' -e '"--no-session-persistence",' -e '"--include-hook-events",' src/engine.ts # 5
grep -F -c 'function nativeClientToolFlags' src/engine.ts                            # 1
grep -F -c 'export function checkNativeInit' src/engine.ts                           # 1
grep -F -c 'class NativeTurnReader' src/engine.ts                                     # 1
grep -F -c 'export function countToolCallsReceived' src/server/native-tools.ts       # 1
grep -F -c 'export async function verifyNativeClientTools' src/server/native-tools.ts # 1
grep -F -c 'async function handleNativeToolStream' src/server/routes-openai.ts       # 1
grep -F -c '| "TOOL_ISOLATION"' src/errors.ts                                         # 1
grep -F -c 'if (err instanceof AgentError && err.code === "TOOL_ISOLATION") return 502;' src/server/openai-compat.ts # 1
grep -F -c 'console.log(`  Client tools  : ${clientToolsLine}`);' src/server/index.ts # 1
test -f tests/native-tools.test.ts && test -f tests/engine-native-tools.test.ts && test -f tests/server/native-tools-route.test.ts && test -f tests-cli/native-client-tools.test.ts && echo present # present
grep -F -c 'if (raw.subtype === "api_retry") return this.readApiRetry(raw);' src/engine.ts # 1
grep -F -c '| "NATIVE_TURN_UNEXPECTED"' src/errors.ts                                # 1
grep -F -c 'err.code === "NATIVE_TURN_UNEXPECTED") {' src/server/routes-openai.ts   # 2
grep -F -c 'if (event.stopReason === "max_tokens") {' src/server/routes-openai.ts   # 1
grep -F -c 'await complete("length", 0);' src/server/routes-openai.ts              # 1
grep -F -c '"native_output_limit"' src/server/routes-openai.ts                     # 1
grep -F -c 'unfinishedCalls?: string[];' src/types.ts                              # 1
grep -F -c 'unfinishedCalls: [...this.open.values()].map((call) => call.name),' src/engine.ts # 1
```
