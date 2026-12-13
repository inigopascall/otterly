---
verified: 2026-12-13
verified_by: workdonkey
---

# Otterly: Architecture

## 0. Document Purpose

This is a mental model of Otterly for an AI or engineer working on this fork,
not a code inventory. It explains what the server is, what it does and does not
guarantee, and where to start reading. Trust the source over this guide for
exact flags, field names, numbers and line positions.

---

## 1. Bird's-Eye Overview

Otterly is a local OpenAI-compatible HTTP server. It does not run a model: it
delegates inference and the account to a vendor CLI the user has already signed
in to (Claude Code, or Antigravity's `agy`). It makes no billing guarantees;
what a request costs is the vendor account's business.

- One engine per server. `OTTERLY_ENGINE` (CLI) or the `engine` option of
  `startApiServer` picks it; there is no per-request routing. A process cannot
  mix listeners of different engines, and only one agy server may run in a
  process. Several Claude servers are permitted, but they share process-wide
  state. The explicit `claude` library export is a separate Claude client the
  guard makes no claim about.
- In one-shot OpenAI chat, Claude receives flattened conversation history on
  stdin; agy separates earlier context from the latest turn (§5). A `Session`
  carries successive turns in one conversation.
- Tools reach clients in one of two ways: a text bridge that turns the model's
  stated intent into OpenAI `tool_calls`, or native client-tool mode (§13).

---

## 2. Security Posture

The CLI isolation controls are not a sandbox. Ordinary Claude HTTP and
WebSocket runs disable built-in tools, personal settings and MCP; native Claude
HTTP loads only the request-scoped placeholder. A library caller opts in to
tools explicitly, and opting in to MCP turns safe mode off so those servers
load.

A library permission callback observes permission prompts, not every tool use,
so it is not a complete audit. A text-bridge rejection is detection, not proof
that nothing ran.

Configure `OTTERLY_API_KEY` to protect inference, quota and the WebSocket
upgrade. Public discovery and status routes are not an auth check. Avoid
logging URLs that carry the key, and do not expose the loopback API
unintentionally: an unset host binds all interfaces, so bind to loopback unless
there is a reason not to.

Trust forwarded identity (`OTTERLY_TRUST_PROXY`) only behind a proxy that sets
the first forwarded address; otherwise a client can choose its own identity.
The default Claude scratch directory is shared and not necessarily empty.
Entry points: `src/engine.ts`, `src/server/index.ts`.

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

**Claude.** Claude receives the conversation over stdin and the system prompt
in argv. With verification on, the ordinary startup probe checks its own flags
and empty tool and MCP inventories. Enabling native mode then requires a
separate native probe to pass. Neither makes an inference call.

**agy startup.** Verified agy startup requires model discovery and a quota
check before a real inference probe. Native mode adds a real tool round trip;
both spend account allowance. With `verifyCli: false`, Otterly still looks for
the binary and queries its model catalogue if found; discovery failure does not
block startup, and the startup quota and inference checks are skipped.

**agy adapter.** The adapter translates agy output into the same event
machinery. Real init validates strict permissions and the agent; the built-in
tool inventory it reports is not a grant. Each run gets a fresh workspace. The
catalogue comes from `agy models`; a failed refresh keeps the last good one.
The adapter does not stream reasoning text. Otterly requests deletion only for
a non-resumed run whose conversation ID it saw.

**Shared transcript.** Both engines use one role-tagged renderer. It keeps
assistant text alongside tool calls, joins assistant text parts with newlines,
and carries call IDs on calls and results when supplied, so the model can pair
them without relying on order. Missing names and IDs are not inferred; native
mode rewrites offered names to those the engine shows the model.

**Bounded stdin (agy).** Otterly bounds what it sends on stdin to agy; the cap
is Otterly's own. When starting an agy child for OpenAI chat, earlier messages
go in `agent.md` after the system text and any Tool reference, and stdin
carries only the latest message or the consecutive trailing tool results, with
text-bridge instructions when applicable. If the opening turn exceeds the cap,
it is placed at the end of the agent-file history and a short instruction to
answer it is sent. A later `Session` turn over the cap is rejected before it
reaches the child, without restarting the child or rewriting the agent file.
The running child already holds the conversation, so on reuse only the current
turn is sent. See `src/agy.ts` and `tests/agy-transport.test.ts`.

---

## 6. Deploying to the Z-Book

The tracked 9router file `zbook/otterly@.service` and the runbook
(`~/notes/Ops/zbook-stack/31-otterly-and-9router-fork.md`) own the instance
names, config and the build, restart and verification procedure; read them
rather than a copy here. The intent is that the instances run one shared build.
Each instance's environment file selects its account and may override the
engine; an instance that does not select an engine inherits the Claude default.
The template enables native mode (`OTTERLY_NATIVE_TOOLS=1`), which affects
eligible requests only (§13); an instance opts out by setting it to `0` in its
env file (`EnvironmentFile=` wins). Only Inigo restarts.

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

Enable tracing before starting the server with `OTTERLY_TRACE_DIR`, and use a
dedicated directory: retention deletes entries by age and generated name shape,
with no check of who created them. Prompts, output and tool arguments in traces
are sensitive, as are the excerpts that verbose logging writes.

To localise a problem, compare stages of the same attempt. What the server
handed to the writer is not proof the client received it, and a missing
artifact is not evidence that something did not happen. Entry points:
`src/server/trace.ts` and the chat route in `src/server/routes-openai.ts`.

---

## 9. Timeouts and Progress

Three clocks differ: time queued, the HTTP deadline that starts after
admission, and child idle time. Timeout and idle are separate outcomes.

Per-request cancellation (deadline or disconnect) applies to one-shot runs, not
to reused `Session` turns; WebSocket lifetime is separate. Idle exempts session
input and Claude permission waits. Silence and SSE keepalives are not proof of
progress or of a stall, since agy can be quiet for long stretches.

A streamed request and a buffered one reach their timeout differently, and
Ollama and native routes differ again. Read the relevant route for the outcome
of each stop; there is no universal timeout outcome.

On one-shot OpenAI streams, an idle child triggers a drop for a client retry
while attempts remain. The failure that exhausts that budget ends with an SSE
error instead. A later matching request already at the cap is refused after
queue admission and validation, before inference (see §11).

---

## 10. Reasoning Effort

For agy, a model-ID suffix takes precedence over any other effort setting, and
reused sessions keep their construction options. Mapping beyond this is
engine-specific; make no vendor-wide promise.

---

## 11. Streamed Responses

**Text bridge.** The bridge asks for tool calls as text and parses or repairs
them into OpenAI `tool_calls`. It wraps the user turn in an instruction and
adds a reminder near the end, because a directive that lives only in the system
prompt can be ignored. Streamed calls are provisional; native calls are
accepted only under §13. The bridge detects and repairs candidate malformed
tool calls, which is distinct from ordinary prose that merely mentions a call.

**Retry ledger.** Otterly deliberately drops some failed streams so a client
can choose to resend the HTTP request. The server never replays those requests
itself and makes no promise about client behaviour. Claude Code retrying its
own upstream call, and vendor internal retries, are separate from this.

Each process keeps a bounded, short-lived ledger of selected settled failures.
When recent settled failures for the same model, messages and tools have
reached the cap, the request is refused before inference starts.
Concurrent matching requests can all enter before any settles, so the ledger
limits repeats but is not a lock; a prior failure does not lock out a request.
Entry points: `src/server/retry-notice.ts`, `src/server/sse-stream.ts`,
`src/server/routes-openai.ts`.

---

## 12. Subscription Quota

`GET /api/quota` reports a normalized snapshot and can refresh it through the
CLI when due. It is not a live measurement of remaining allowance. Do not
assume every reply has a quota event or a particular vendor shape.

Quota holds are managed separately from routing and from the rate limit. Before
HTTP inference, an active hold can make the request wait for a refresh, and
Otterly sends a quota HTTP 429 with Retry-After only if the hold still applies
afterwards. This is a refusal before inference and charges no breaker; once SSE
has started a reply cannot become a 429. Answering early lets 9router fail over
on its own timing. There is no hold on the WebSocket.

Claude can hold for the whole account or for the named Fable model alone. The
Fable scope follows the incoming named model even when the request reuses a
session. A hold ends by expiry or early clearance. For agy, only a probe that
started after the hold and finds positive remaining allowance in every bucket
of a nonempty primary group clears it early. Entry points:
`src/server/index.ts`, `src/server/quota.ts`, `src/server/agy-quota.ts`.

---

## 13. Native Client-Tool Mode

Native mode exists because a trained tool interface is more reliable than
asking for prose JSON, and the client executes the tools. The placeholder
serves tool definitions and refuses calls; it never executes client tools.
Eligibility is decided in code (see `src/server/native-tools.ts`): it applies
only when enabled, to streamed one-shot chat whose function tools have
compatible, unique names and whose tool choice is unset or `auto`, and never to
`Session` or the WebSocket. With tracing or verbose logging on, the chat route
records why a request offering tools fell back when native mode was enabled.
Native tool calls are buffered and emitted only when the whole attempt is
valid; a malformed or unoffered call rejects the attempt rather than being
filtered.

**Claude.** Claude runs restricted rather than in safe mode, because safe mode
prevents the placeholder MCP from loading. Arguments come from the raw
streamed fragments, which are authoritative over the consolidated event.
Isolation failures differ from an incomplete reply. An output-limit stop ends
the reply without a retry, while a classifier refusal drops the attempt for a
fresh sample while retry budget remains. If no retry remains, the refusal
finishes with an explanatory note and no calls.

**agy schemas.** Start at `src/agy/native.ts`. Recognized unsupported regexes
are rewritten or removed, with a note left as guidance for the model; this is
not validation, and the CLI validates the rest. Description fitting is separate.
An oversized tool set is never partly exposed: if it cannot fit, Otterly falls
back to the text bridge. A recognized toolbox schema rejection names the tool
and ends the stream with an error, with no retry or bridge fallback.

**agy hooks.** The hook log holds the full arguments, so the adapter uses it
rather than the stream's argument copies; the fixture models how long arguments
are clipped. A hook record is accepted only when it matches a denied step by
step index and tool name, with unique hook IDs. Complete batches the validator
rejected are ignored. Mixed or unmatched batches are rejected whole, never
forwarded as a subset. An unfinished or unrefused client step fails isolation.
After a denial, nonblank streamed text rejects the attempt.

**Native agent file.** Native runs add a `toolSummary` prompt to the agent file
and strip that argument from returned calls. A function declaring `toolSummary`
directly in `parameters.properties` routes to the text bridge. The
pre-invocation stop happens only after a client call has been captured, so a
validator-only rejection can recover within the same run.
