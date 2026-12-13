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

- **The CLI flags are controls, not a sandbox.** Claude receives a replacement
  system prompt: the caller's text if provided, a neutral default otherwise;
  the OpenAI route can append a JSON instruction (`src/engine.ts:119–124`,
  `src/server/routes-openai.ts:441–447`). For agy, the effective system prompt goes
  in the agent file, with an agy default when none is supplied
  (`src/agy.ts:254,402–407`). Ordinary server Claude over HTTP and
  the WebSocket disables built-in tools, personal settings and MCP, and native
  mode uses its own separate fixed controls. A library caller must opt in
  explicitly (a non-empty tool list or MCP servers). An explicit library MCP
  opt-in turns safe mode off so the servers actually load. See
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
- **Rate-limit identity.** The rate limiter sits on the protected HTTP POST
  pipeline. That includes unmatched POSTs but not the metadata routes that
  are handled before it, and it does not apply to the WebSocket. By default
  the limiter keys on the direct peer address. `OTTERLY_TRUST_PROXY=1` takes
  the client identity from forwarding headers; opt in only behind a trusted
  proxy that controls the first forwarded address. Trusting the header without
  such a proxy lets a client choose its own identity
  (`src/server/index.ts:348–419`, `src/server/middleware.ts:90–99`).
- **Network binding and scratch space.** An unset host binds all interfaces,
  so bind to loopback unless there is a reason not to
  (`otterly serve --host 127.0.0.1`, or the `host` option). The default
  Claude scratch path is shared and is not checked to be empty. agy instead
  uses a fresh temporary directory for each run or session.

---

## 3. Where to Start

Start from the chat route in `src/server/routes-openai.ts` and the rest of the
server source under `src/server/`; the source is the inventory.

---

## 4. Running

`otterly serve` serves an OpenAI-style `/v1` base URL. Binding and scratch
behaviour are described in §2.

---

## 5. Transport

**Claude.** Conversation goes to the CLI over stream-json stdin; the system
prompt stays in argv. Verified startup runs an ordinary probe, and adds a
separate native probe when native mode is enabled. Both probes check isolation
without model inference.

**agy startup.** Verified startup requires a good model catalogue and a
successful quota check before its inference probe. The probe makes real
inference and uses allowance, and prefers a `-low` model; enabling native mode
adds a tool round trip, which also uses allowance. The first listed model is
the default for inference. `verifyCli: false` skips the inference probes, but
CLI discovery is still attempted, and model discovery runs only if the CLI is
found. If catalogue discovery fails there, the initial catalogue stays empty
and startup is not blocked (`src/server/index.ts:209–242`,
`src/agy/server.ts:34–61,148–168`, `src/agy/models.ts:17–21`,
`src/server/models.ts:46–49`).

**agy adapter.** The adapter translates agy output into the same event
machinery. Real init validates strict permissions and the agent; the built-in
tool inventory it reports is not a grant, and ordinary task bookkeeping is
allowed. Each run gets a fresh workspace. The model catalog comes from
`agy models`; a failed refresh keeps the last good catalog. The agy adapter
does not stream reasoning text, and a model-ID suffix overrides effort.
Otterly asks agy to delete only conversations it creates and whose ID it sees;
it keeps resumed conversations.

**Bounded stdin.** A single long stdin message to agy was observed to be
truncated without an error being reported. That observation is the rationale
for bounding input; the cap itself is Otterly's. When starting an agy child
for OpenAI chat, Otterly puts earlier messages in `agent.md` after the system
text and any Tool reference, and sends only the latest message or consecutive
trailing tool results on stdin, with text-bridge instructions when applicable.

If the opening turn exceeds the stdin cap, Otterly puts it at the end of the
agent-file history and sends a short instruction to answer it. A later `Session`
turn over the cap is rejected before it reaches the child, without restarting
the child or rewriting the agent file. The running child already holds the
conversation, so on reuse Otterly sends only the current turn. See
`src/agy.ts:147–171,372–378` and `tests/agy-transport.test.ts:117–164`.

---

## 6. Deploying to the Z-Book

The tracked 9router file `zbook/otterly@.service` and the runbook
(`~/notes/Ops/zbook-stack/31-otterly-and-9router-fork.md`) own the instance
names, config and the build, restart and verification procedure; read them
rather than a copy here. The intent is that the instances run one shared build.
Each instance's environment file selects its account and may override the
engine; an instance that does not select an engine inherits the Claude
default. The template enables native mode (`OTTERLY_NATIVE_TOOLS=1`), which
affects eligible requests only (§13), and an instance opts out by setting it to
`0` in its env file (`EnvironmentFile=` wins). Only Inigo restarts.

---

## 7. Running Tests

Use the repo's own dependencies: `pnpm exec vitest run`. The default Vitest
config disables vendor-binary discovery, so tests use fixtures; the Claude
fixture `tests/fixtures/fake-claude.mjs` speaks the CLI stdin/stdout protocol.
After a vendor CLI upgrade, run the live suite (`pnpm run test:cli` or
`pnpm run test:agy`) with approval, because live tests use account allowance
where applicable. A version warning means the parsed binary version differs
from the declared tested baseline; adopt the new version and update the marker
only after the approved live suite passes. Both engines' live suites cover a
native client-tool round trip through the HTTP API, and the source holds the
version baseline.

---

## 8. Request Tracing

Enable tracing before starting the server (`OTTERLY_TRACE=1` or
`OTTERLY_TRACE_DIR`). Prompts, output and tool arguments are sensitive. Use a
dedicated directory: retention prunes child directories by modification time
when their names match the generated timestamp-and-id shape, with no check of
who created them (see `src/server/trace.ts`). Other entries are left alone.
Verbose diagnostics (`OTTERLY_LOG_VERBOSE=1`) log excerpts even without file
tracing. With tracing on, logs also go to `otterly.log`.

To localise a text problem, compare stages within one trace of one request.
On the buffered path, compare the aggregation artifacts `run-text-blocks.txt`
and `run-final.txt`. On the streaming path, where both files exist, compare the
route's `engine-text.txt` with `stream-sent.txt`; the latter is what was handed
to the writer, not proof the client received it (`src/server/sse-stream.ts:15–31,91–95`,
`src/server/routes-openai.ts:804–816,1111–1120,1440–1464`). Do not compare
across the buffered and streaming paths. The request fingerprint correlates a
retry with its earlier attempt. For native mode inspect
`native-mcp.log.ndjson`; for agy also inspect `agy-mcp-config.json` and
`agy-hooks.ndjson` when they were written. A missing file is not negative
evidence (`src/agy.ts:749–754`).

---

## 9. Timeouts and Progress

Three clocks differ: time queued, the HTTP deadline that starts after
admission, and child idle time.

- A request whose queue admission expires gets HTTP 408. The HTTP clock starts
  on admission, so the execution timer starts at queue admission. Per-request
  HTTP deadlines and disconnects cancel one-shot runs, but do not cancel reused
  session turns. WebSocket cancel messages and socket close cancel sessions
  separately.
- Idle counts stdout activity and streamed stdin activity. Session input and
  Claude permission waits are exempt. Stderr and SSE keepalives are not proof
  of progress.
- On the one-shot OpenAI stream paths, an idle child is dropped for retry. The
  retry is bounded, and when the cap is reached the stream ends with an
  in-stream error. A buffered hard timeout gives HTTP 504. An open stream that
  hits its hard deadline ends with an SSE error payload carrying code 504.
- A one-shot buffered Ollama or native request that hits its deadline gets
  HTTP 504. A streamed one ends with a terminal NDJSON error and no success
  terminal. Idle remains an ordinary error. These rules cover one-shot
  requests; other routes and reused sessions behave as their current source
  does, so check it rather than assuming the same outcome.
- A one-shot child has a hard timer as a backstop, and the wrapper reaps child
  processes. A `Session` waits between turns without a hard cap.
- The startup banner prints the request, stream and idle settings, not queue
  wait (`src/server/index.ts:450–476,607–609`,
  `src/server/routes-openai.ts:498–523`, `src/engine.ts:721–729`,
  `src/agy.ts:280–282`). agy can be quiet for long stretches, so silence from
  agy is not proof of a stall.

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
client can choose to resend the HTTP request. It never replays those requests
itself, and it makes no promise about client behaviour. Claude Code can retry
its own upstream call independently, which is distinct.

Each process keeps a bounded, short-lived ledger of selected settled failures
(including marked SSE errors, dropped streams, timeouts and HTTP 5xx; a
success clears the record), keyed by the serialized OpenAI model, messages and tools. An eligible dropped
stream is recorded so the client may resend. When a recent settled failure for
the same key has reached the cap, the request is refused before inference
starts (not before every CLI command). Entries expire, and old ones are also
evicted to keep the ledger bounded. Concurrent matching requests can all enter
before any of them settles, so the ledger limits repeats but is not a lock. The
retry notice is emitted in `reasoning_content`; it is not agy reasoning. An
in-stream error, a hard deadline, and an eligible dropped stream are handled
differently. A recognized agy schema error ends the SSE stream normally with
an error and DONE; it counts to the ledger but not the breaker, with no text
fallback (`src/server/retry-notice.ts:122–137`,
`src/server/sse-stream.ts:114–131`,
`src/server/routes-openai.ts:1059–1069`). See `src/server/retry-notice.ts:26–90`,
`src/server/routes-openai.ts:390–405` and `src/server/index.ts:392–400,447–493`.

---

## 12. Subscription Quota

`GET /api/quota` reports a cached, normalized snapshot of what the CLI last
said, refreshed through a shared probe. It may blend newer inference events
and cached probe observations with expired-window normalization. It is not a
raw or live guarantee.
Before HTTP inference, an active hold can make the request wait for that shared
refresh, and Otterly sends a quota HTTP 429 with Retry-After only if the hold
still applies afterwards. This happens before the stream or run starts and
charges no breaker. Once SSE has started an HTTP reply cannot become a 429;
answering early lets 9router fail over using its own timing. There is no hold
on the WebSocket.

Holds expire at the reset time, or at a fallback deadline where applicable;
the Claude Fable spend hold uses its own deadline. An older probe cannot clear
a newer hold. Claude can hold for the whole account or for Fable alone. The
Fable check uses the incoming named model, even when the request carries a
session ID, so a session ID gives no exemption from a hold that actually
applies to the submitted body. Qualifying newer evidence can clear a hold early; for agy, a later probe with
room can do so, and the probe must start after the hold. Claude evidence can
also narrow a hold to Fable (`src/server/quota.ts:173–195,329–355,400–437`,
`src/server/agy-quota.ts:280–297`). Bucket selection is a
source detail; read `src/server/agy-quota.ts` rather than relying on a copy
here. Do not assume every reply has a quota event or a particular vendor
shape. Entry points: `src/server/quota.ts` and `src/server/agy-quota.ts`; see
also `src/server/index.ts:311–319,392–400,434–442`.

---

## 13. Native Client-Tool Mode

**Why.** A trained tool interface is more reliable than asking for prose JSON,
and the client executes the tools. Native mode applies only when enabled, to
eligible streamed one-shot chat completions with a non-empty set of uniquely
named, allowed OpenAI function tools and an unset or `auto` tool choice. It
never applies to `Session` or the WebSocket. When native was requested and
tools were offered, `native_tools_fallback` is logged when tracing or verbose logging is on; look
for it to find why a request fell back (`src/server/logger.ts`).
Otherwise, the text bridge applies only if tools are offered and the tool
choice is not `none`. The placeholder serves tool definitions and refuses
calls; it never executes client tools. See `src/server/native-tools.ts`.

**Claude.**
- One vendor turn. Per-request placeholder MCP schemas are loaded; the CLI
  refuses without prompts. A call that reaches the placeholder is logged,
  answered with an error, and invalidates the response, so no calls are sent.
- Claude runs restricted rather than in safe mode, because safe mode is not
  safe for MCP: it prevents the placeholder from loading
  (`src/engine.ts:180–220`). Inventory and refusal checks apply.
- Streamed argument fragments are accumulated, because the consolidated
  assistant input can differ from what was streamed; calls are therefore not
  taken from the consolidated event (`src/engine.ts:1140–1147`,
  `tests/engine-native-tools.test.ts:80–102,156–169`).
- A normal `error_max_turns` after the tool stop is expected.
- Each call is checked to be a JSON object, with an empty object as the
  default and top-level coercion; there are no full schema checks. Names are
  mapped, then the call is emitted (`src/server/routes-openai.ts:1188–1232`).
- When the CLI retries the upstream call before any reply text, its retry event
  discards attempt-local state. After reply text has started, the attempt is
  dropped for a client retry (`src/server/routes-openai.ts:1033–1048`).
- Reading stops at `max_tokens` or a refusal so a follow-up is not treated as
  another turn, and the calls are discarded and not forwarded. `max_tokens`
  ends the reply with `length` and a note to reduce the work, with no retry. A
  classifier `refusal` drops the attempt for a fresh sample until the last
  attempt, then ends with `stop` and an explanatory note.

**agy.** Start at `src/agy/native.ts`.
- The workspace MCP config registers a placeholder and marks every client tool
  eager. The `agent.md` front matter sets `tools: []`; the empty list is
  intentional. The Tool reference precedes the conversation history in the
  agent file (§5). `agy` builds the toolbox before inference, so a rejected
  schema aborts setup.
- Schema handling (`src/agy/schema.ts`): where an equivalent form is
  supported, Otterly rewrites unsupported Go RE2 patterns in `pattern` and
  `patternProperties`; where a recognized form is incompatible, it omits the
  keyword or entry and leaves a note. Everything else is left for the CLI to
  validate; Otterly does not guarantee validator coverage. Original rules go to
  the model in the Tool reference as guidance, not enforcement.
- Budget fitting is separate: it moves description text only. If the offered
  tool set still exceeds the budget after fitting, Otterly falls back to the
  text bridge, which avoids agy's silent dropping of oversized tool sets.
- A remaining vendor toolbox error in the recognized format, on the native
  path, names the offered tool and ends the SSE stream with an error rather
  than dropping the response for retry.
- Hooks (`src/agy/native.ts:292–306,377–447,544–554`,
  `src/agy.ts:503–527,575–595,601–656`): a `PreToolUse` hook records the full
  arguments and denies the call. Step arguments in the stream can be clipped.
  Client steps must end in ERROR and are reconciled with the hook records by
  name and order after a SUCCESS result; step arguments are never used. A tool whose direct top-level
  `properties.toolSummary` is declared is excluded from native. The injected
  `toolSummary` argument is stripped. `PreInvocation` ignores invocation zero
  and terminates only a subsequent invocation, and only with a previously
  captured client call. Independent
  settings still deny MCP execution if a hook fails. Missing or mismatched call
  records enter the bounded retry path; a call that reaches the placeholder
  fails isolation. The synthesized model-tool inventory is not
  evidence that the toolbox loaded; the real init agent and permission mode
  are vetted separately. Claude's refusal and `max_tokens` handling does not
  apply.
