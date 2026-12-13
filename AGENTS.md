---
verified: 2026-12-13
verified_by: workdonkey
---

# Otterly: Architecture

## 0. Document Purpose

This is a mental model of Otterly for an AI or engineer working on this fork,
not a code inventory. It explains what the server is, what it does and does not
guarantee, and where to start reading. Trust the source over this guide for
exact flags, field names and numbers.

---

## 1. Bird's-Eye Overview

Otterly is a local OpenAI-compatible HTTP server. It does not run a model: it
delegates inference and the account to a vendor CLI the user has already signed
in to (Claude Code, or Antigravity's `agy`). It makes no billing guarantees;
what a request costs is the vendor account's business.

- Use one server engine per process. `startApiServer` guards against
  overlapping Claude and agy servers in one process. This is a guard, not a
  permanent process type. `OTTERLY_ENGINE` (CLI) or the `engine` option of
  `startApiServer` picks the engine; there is no per-request routing. The
  explicit `claude` library export is a separate Claude client, and the guard
  makes no claim about it.
- In one-shot OpenAI chat, Claude receives flattened conversation history on
  stdin; agy separates earlier context from the latest turn (§5). A `Session`
  carries successive turns in one conversation.
- Tools reach clients in one of two ways: a text bridge that turns the model's
  stated intent into OpenAI `tool_calls`, or native client-tool mode (§13).

---

## 2. Security Posture

- **The CLI flags are controls, not a sandbox.** For Claude, the replacement
  system prompt is the caller's; for agy, the caller's text supplements the
  vendor prompt. Ordinary server Claude over HTTP and the WebSocket disables
  built-in tools, personal settings and MCP, and native mode uses its own
  separate fixed controls. A library caller must opt in explicitly (a non-empty
  tool list or MCP servers). An explicit library MCP opt-in turns safe mode off
  so the servers actually load. See
  `buildCLICommand` in `src/engine.ts`.
- **Permissions.** A library `onPermission` handler sees permission requests
  only. An unexpected permission request with no handler is denied. Some runs
  never prompt (for example read-only tools), so the handler is not a complete
  audit of what ran.
- **Text-bridge guard.** With client tools in the Claude text bridge (not
  Claude built-ins enabled), the guard detects reported built-ins and tool-use
  events and rejects the reply. It is detection, not proof that nothing ran.
- **Auth.** `OTTERLY_API_KEY` protects inference HTTP POSTs, `GET /api/quota`
  and the `/ws` upgrade. The `/ws` upgrade accepts either a Bearer token or an
  encoded `api_key` query parameter; the playground uses the query parameter.
  It is not a perimeter: discovery, status and metrics routes stay public. See
  `src/server/middleware.ts`.
- **Rate-limit identity.** By default the limiter keys on the direct peer
  address. `OTTERLY_TRUST_PROXY=1` takes the client identity from forwarding
  headers; opt in only behind a trusted proxy that controls the first
  forwarded address. The limit applies to HTTP.
- **Bind to loopback** unless there is a reason not to. An unset host binds all
  interfaces. Use `otterly serve --host 127.0.0.1`.

---

## 3. Where to Start

Start from the chat route in `src/server/routes-openai.ts` and the rest of the
server source under `src/server/`; the source is the inventory.

---

## 4. Running

`otterly serve` binds all interfaces by default on an OpenAI-style `/v1` base
URL. Use host loopback with a host flag or `host` option
(`otterly serve --host 127.0.0.1`). The default scratch path is shared and is
not checked to be empty. agy instead uses a fresh temporary directory for each
run or session.

---

## 5. Transport

**Claude.** Conversation goes to the CLI over stream-json stdin; the system
prompt stays in argv. Verified startup runs an ordinary probe, and adds a
separate native probe when native mode is enabled. Both probes check isolation
without model inference.

**agy.** The first startup probe makes real inference and uses allowance;
enabling native mode adds a tool round trip, which also uses allowance.
`verifyCli: false` skips the probes but still attempts discovery; if catalogue
discovery fails, no models are discovered and startup is not blocked. When
discovery succeeds, the first parsed model becomes the default.

**agy.** The adapter translates agy output into the same event machinery. Real
init validates strict permissions and the agent; the built-in tool inventory it
reports is not a grant, and ordinary task bookkeeping is allowed. Each run gets
a fresh workspace.
The model catalog comes from `agy models`; a failed refresh keeps the last good catalog.
The agy adapter does not stream reasoning text, and a model-ID suffix overrides
effort. Otterly asks agy to delete only conversations it creates and whose ID
it sees; it keeps resumed conversations.

agy can truncate a single long stdin message without reporting an error. When
starting an agy child for OpenAI chat, Otterly puts earlier messages in
`agent.md` after the system text and any Tool reference, and sends only the
latest message or consecutive trailing tool results on stdin, with text-bridge
instructions when applicable.

If the opening turn exceeds the stdin cap, Otterly puts it at the end of the
agent-file history and sends a short instruction to answer it. A later `Session`
turn over the cap is rejected before it reaches the child, without restarting
the child or rewriting the agent file. The running child already holds the
conversation, so on reuse Otterly sends only the current turn. See `src/agy.ts`
for the guard.

---

## 6. Deploying to the Z-Book

The tracked 9router file `zbook/otterly@.service` is the source of truth for
the Z-Book unit template. Its intent is that the three instances
(`otterly@airship`, `otterly@iwd`, `otterly@google`) run one shared build at
`~/.local/share/otterly-zbook/app`. The template sets `OTTERLY_NATIVE_TOOLS=1`,
which affects eligible requests only (§13). Each instance's env file selects
account and engine, and an instance that does not select an engine inherits the
Claude default. The env file overrides the switch when it sets it to `0`
(`EnvironmentFile=` wins). The runbook owns the build, restart and verification
procedure: `~/notes/Ops/zbook-stack/31-otterly-and-9router-fork.md`. Only Inigo
restarts.

---

## 7. Running Tests

Use the repo's own dependencies: `pnpm exec vitest run`. The default Vitest
config disables vendor-binary discovery, so tests use fixtures; the Claude
fixture `tests/fixtures/fake-claude.mjs` speaks the CLI stdin/stdout protocol.
After a vendor CLI upgrade, run the live suite (`pnpm run test:cli` or
`pnpm run test:agy`) with approval because it uses account allowance. A version
warning means the binary differs from the declared tested baseline; adopt the
new version and update the marker only after the approved live suite passes. The live Claude suite exercises a native client-tool round trip through the HTTP API.

---

## 8. Request Tracing

Enable tracing before starting the server (`OTTERLY_TRACE=1` or
`OTTERLY_TRACE_DIR`). Prompts, output and tool arguments are sensitive. Use a
dedicated directory: retention prunes child directories by modification time
when their names match the generated timestamp-and-id shape, with no check of
who created them (see `src/server/trace.ts`). Other entries are left alone.
Verbose diagnostics (`OTTERLY_LOG_VERBOSE=1`)
log excerpts even without file tracing.
With tracing on, logs also go to `otterly.log`.

To localise a text problem, compare the engine, route and SSE stages of one
trace. For buffered aggregation compare `run-text-blocks.txt` with
`run-final.txt`; for the streaming route look at `stream-sent.txt`. These are
distinct paths written by separate buffered and streaming code paths; use the
engine files versus the SSE file to see which side changed the text. The
request fingerprint correlates a retry with its earlier attempt. For native
mode inspect `native-mcp.log.ndjson`; for agy also inspect
`agy-mcp-config.json` and `agy-hooks.ndjson`.

---

## 9. Timeouts and Progress

Three clocks differ: time queued, the HTTP deadline that starts after
admission, and child idle time.

- A request whose queue admission expires gets HTTP 408. The HTTP clock starts
  on admission.
- Idle counts stdout activity and streamed stdin activity. Session input and
  Claude permission waits are exempt. Stderr and SSE keepalives are not proof
  of progress.
- In the OpenAI one-shot stream paths, an idle child is dropped for retry. The
  retry is bounded, and when the cap is reached the stream ends with an
  in-stream error. A buffered hard timeout gives HTTP 504. An open stream that
  hits its hard deadline ends with an SSE error carrying code 504.
- A one-shot buffered Ollama or native request that hits its deadline gets
  HTTP 504. A streamed one ends with a terminal NDJSON error and no success
  terminal. Idle remains an ordinary error. This deadline rule covers one-shot
  requests only; session-reuse requests keep their own separate behaviour.
- The CLI wrapper has a hard timer as a backstop and reaps child processes. A
  `Session` waits between turns without a hard cap.
- The startup banner displays the effective settings. agy can be quiet for long
  stretches, so silence from agy is not proof of a stall.

Read the source for timer values, log fields and the outcome of each stop;
there is no universal timeout outcome.

---

## 10. Reasoning Effort

Only the one-shot OpenAI chat route defaults to medium. For agy, a model-ID
suffix takes precedence. Reused sessions keep their construction options.
Mapping beyond this is engine-specific; make no vendor-wide promise.

---

## 11. Streamed Responses

**Text bridge.** The bridge asks for tool calls as text and parses or repairs
them into OpenAI `tool_calls`. It wraps the user turn with a definite
instruction because Claude can ignore a directive that lives only in the system
prompt. A trailing reminder sits near generation even when the input is long.
The bridge can stream provisional tool calls; a parser with repair then checks
the finished reply and reconciles the streamed calls against it. An unrepairable
buffered intent gives HTTP 502; a streamed one gets a bounded retry. For
`<invoke>` intent detection, fenced and inline code is ignored. Detection of the
dedicated JSON envelope is separate and does accept a whole-reply JSON fence.
Native calls are buffered until accepted. They are emitted only after a valid
turn, and only when every call carries an offered tool name or an accepted
plain match. A malformed or unoffered call rejects the whole attempt; calls are
not filtered one by one.

**Retry ledger.** Otterly deliberately drops some failed streams so that a
client can choose to resend the HTTP request; it does not replay those requests
itself, and it makes no promise about client behaviour. Claude Code can retry
its own upstream call independently, which is distinct.
Each process keeps a bounded ledger of selected settled failures keyed by the
OpenAI request's model, messages and tools (`src/server/retry-notice.ts`). The
ledger prevents an infinite repeat. The retry notice is
emitted in `reasoning_content` (not agy reasoning). An identical
model/messages/tools request over the cap is refused before any CLI run. An
entry clears on success or on expiry, and old entries can also be evicted to
keep the ledger bounded. An in-stream error, a hard
deadline, and an eligible dropped stream have different handling.

---

## 12. Subscription Quota

`GET /api/quota` reports what the CLI last said, refreshing through a shared
probe. Before HTTP inference, an active hold can make the request wait for that
shared refresh, and Otterly sends a quota HTTP 429 with Retry-After only if the
hold still applies afterwards. This happens before the stream or run starts and charges no breaker.
Once SSE has started an HTTP reply cannot become a 429; answering early lets
9router fail over using its own timing. There is no hold on the WebSocket.

Holds expire at the reset time, or at a fallback deadline where applicable;
the Claude Fable spend hold uses its own deadline. An older probe cannot clear
a newer hold. Claude can hold for the whole account or for Fable alone, and
the Fable hold applies to HTTP inference that names Fable, before queueing.
No session exemption exists, so a live session ID does not skip it. agy uses
its first Gemini-named quota group, else the first group; a later probe with room in every bucket of
a non-empty primary group clears the hold early; the agy probe must start after
the hold. Do not assume every reply has a quota event or a particular vendor
shape. Entry points: `src/server/quota.ts` and `src/server/agy-quota.ts`.

---

## 13. Native Client-Tool Mode

**Why.** A trained tool interface is more reliable than asking for prose JSON,
and the client executes the tools. Native mode applies only when enabled, to
eligible streamed one-shot chat completions with a non-empty set of uniquely
named, allowed OpenAI function tools and an unset or `auto` tool choice. It
never applies to `Session` or the WebSocket. To find why a request with tools
fell back, look for `native_tools_fallback`. Otherwise, the text bridge applies
only if tools are offered and the tool choice is not `none`. The placeholder
only exposes schemas and never executes. See `src/server/native-tools.ts`.

- **Claude.** One vendor turn. Per-request placeholder MCP schemas are loaded;
  the CLI refuses without prompts. A call that reaches the placeholder is
  logged, answered with an error, and invalidates the response, so no calls
  are sent. Claude runs restricted rather than in safe mode, because safe mode
  prevents the placeholder from loading. Inventory and refusal checks apply.
  Streamed argument fragments are accumulated, because the CLI can rewrite the
  consolidated input; calls are therefore not taken from the consolidated
  assistant event. A normal `error_max_turns` after the tool stop is expected.
  Each call is checked to be a complete JSON object (not validated against the
  full schema), names are mapped, and then the call is emitted. When the CLI retries
  the upstream call, its retry event discards attempt-local tracking. Reading
  stops at `max_tokens`
  or a refusal so a follow-up is not treated as another turn, and the calls
  are discarded and not forwarded. `max_tokens` ends the reply with `length`
  and a note to reduce the work, with no retry. A classifier `refusal` drops
  the attempt for a fresh sample until the last attempt, then ends with `stop`
  and an explanatory note.
- **agy.** Start at `src/agy/native.ts`. The workspace MCP config registers a
  placeholder and marks every client tool eager. The `agent.md`
  front matter sets `tools: []`; the empty list is intentional. The Tool
  reference precedes the conversation history in the agent file (§5). `agy`
  silently drops definitions above its combined limit;
  restore the whole-set byte budget with margin. Shorten descriptions first,
  then remove schema description annotations (never constraints), and move only
  removed text into the Tool reference. If the set still cannot fit, Otterly
  takes the text bridge. A `PreToolUse` hook records the full
  arguments and denies the call. Step arguments in the stream can be clipped,
  so steps are reconciled with the hook
  records by name and order against the terminal ERROR; step arguments are
  never used. An injected `toolSummary` is stripped, and a tool that declares
  that same parameter is rejected. The `PreInvocation` hook ends the turn before
  the model can react to the refusal. Settings still deny MCP execution if a
  hook fails. Missing or mismatched call records enter the bounded retry path;
  a call that reaches the placeholder fails isolation. The init inventory is
  synthesised, so it is not evidence, and Claude's refusal and `max_tokens`
  handling does not apply.
