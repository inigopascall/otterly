// POST /v1/chat/completions — OpenAI-compatible endpoint.
// Supports streaming (SSE) and non-streaming responses.
// Auth is handled by middleware in index.ts — not checked here.

import type { ServerResponse } from "http";
import crypto from "crypto";
import { AgentError } from "../errors.js";
import { EFFORT_LEVELS, CliTerminatedError, CliUsageLimitError, getIdleTimeoutMs } from "../engine.js";
import type { ClientToolCallEvent, EngineOptions, TurnStopEvent } from "../types.js";
import type { ParsedRequest, ServerContext } from "./routes-native.js";
import { apiSessions } from "./session-store.js";
import type { CircuitBreaker } from "./circuit-breaker.js";
import { log, logError, logDiag } from "./logger.js";
import { metrics } from "./metrics.js";
import { getDefaultModel } from "./models.js";
import { makeEngine } from "./engine-factory.js";
import { getAgyQueryFn } from "../agy/server.js";
import { AgyStdinLimitError, AgyToolSchemaRejectedError, agyPrompt } from "../agy.js";
import { AGY_NATIVE_TOOL_PREFIX, agyNativeToolsIneligible } from "../agy/native.js";
import {
  openaiToClaudeInput,
  openaiToAgyInput,
  claudeResultToOpenai,
  makeStreamChunk,
  sseData,
  errorToHttpStatus,
  openaiErrorBody,
  buildToolInstruction,
  parseToolCalls,
  describeToolCallIntent,
  toOpenAIToolCalls,
  TOOL_CALL_REMINDER,
  toOpenAIUsage,
  type OpenAIChatRequest,
  type ToolCallParseDiag,
} from "./openai-compat.js";
import { repairToolCalls, looksLikeToolCallIntent } from "./tool-call-repair.js";
import { traceEnabled, traceWrite, traceDir } from "./trace.js";
import { SseStream, sseWrite } from "./sse-stream.js";
import { ToolCallStreamer, reconcileStreamedCalls, type StreamAction } from "./tool-call-stream.js";
import {
  requestFingerprint,
  retryNotice,
  failedAttempts,
  lastFailure,
  noteAttempt,
  markFailure,
  markRefused,
  MAX_ATTEMPTS,
} from "./retry-notice.js";
import {
  NATIVE_SERVER_NAME,
  NATIVE_TOOL_PREFIX,
  nativeToolsIneligible,
  nativeHistoryName,
  createNativeToolDir,
  removeNativeToolDir,
  readNativeToolLog,
  countToolCallsReceived,
  resolveNativeToolName,
  coerceNativeArguments,
  type NativeToolDir,
} from "./native-tools.js";
import { requestAbort, timeoutOf, recordRequestTimeout } from "./request-abort.js";

/** OpenAI reasoning_effort values the Claude CLI has no level for, mapped to its lowest level. */
const EFFORT_ALIASES = new Map<string, string>([["none", "low"], ["minimal", "low"]]);

/**
 * Answer a timed-out request: a 504 JSON error when nothing has been sent yet,
 * otherwise an SSE error chunk (the caller then writes `[DONE]` and ends).
 * Timeouts do not count against the circuit breaker: one oversized prompt must
 * not block every other request.
 */
async function respondTimeout(
  req: ParsedRequest,
  res: ServerResponse,
  startedAt: number,
  timeout: AgentError,
): Promise<void> {
  const status = 504;
  markFailure(res, "timed out");
  recordRequestTimeout(req, "chat", startedAt);
  if (!res.headersSent) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(openaiErrorBody(status, timeout.message)));
  } else {
    await sseWrite(res, sseData({ error: { message: timeout.message, type: "timeout_error", code: status } }));
  }
}

/** A fresh OpenAI tool-call id. */
function newToolCallId(): string {
  return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

/** A reason or message as a clause: trimmed, without its closing full stop. */
function clause(text: string): string {
  return text.trim().replace(/\.+$/, "");
}

/** A token count for people, e.g. 128,000. */
function tokenCount(n: number): string {
  return n.toLocaleString("en-US");
}

/**
 * The note that ends a native reply cut off at its output limit. The model
 * reads it in its history, so it says what was lost and what to do instead.
 * `calls` names the tool calls the reply was writing, as the CLI named them.
 */
function outputLimitNote(calls: string[], textSent: boolean, outputTokens?: number, thinkingTokens?: number): string {
  const figures = outputTokens === undefined ? ""
    : thinkingTokens === undefined ? ` (${tokenCount(outputTokens)} output tokens)`
    : ` (${tokenCount(outputTokens)} output tokens, ${tokenCount(thinkingTokens)} of them thinking)`;
  let lost: string;
  if (calls.length > 0) {
    const list = callList(calls);
    lost = calls.length === 1
      ? `The tool call it was writing (${list}) was discarded, and nothing was run.`
      : `The ${calls.length} tool calls it was writing (${list}) were discarded, and nothing was run.`;
  } else if (textSent) {
    lost = "The reply above is incomplete.";
  } else {
    lost = "It spent the whole limit thinking and wrote nothing else.";
  }
  return `${textSent ? "\n\n" : ""}⚠️ Otterly: Claude's reply reached its output limit${figures} and was stopped there. ${lost} ` +
    "Otterly did not retry it, because the same request would stop the same way. " +
    "Ask for the work in smaller steps, or lower the reasoning effort.";
}

/** Tool-call names as the client knows them, counted, e.g. "file_write ×2, grep". */
function callList(calls: string[]): string {
  const counts = new Map<string, number>();
  for (const name of calls) {
    const short = name.startsWith(NATIVE_TOOL_PREFIX) ? name.slice(NATIVE_TOOL_PREFIX.length) : name;
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(", ");
}

/** Why a native reply stopped by Anthropic's safety classifier is dropped for a retry. */
export const CLASSIFIER_REFUSAL_REASON = "was stopped by Anthropic's safety classifier (stop_reason refusal)";

/**
 * The note that ends a native reply stopped by Anthropic's safety classifier
 * on the request's last permitted attempt. The model reads it in its history,
 * so it says what was lost and how to go on. `previous` is the previous
 * attempt's failure reason, if the ledger has one.
 */
function classifierRefusalNote(calls: string[], textSent: boolean, attempt: number, previous: string | undefined): string {
  const lost = calls.length === 0
    ? (textSent ? "The reply above is incomplete, and nothing was run." : "Nothing was run.")
    : calls.length === 1
      ? `The tool call it was writing (${callList(calls)}) was discarded, and nothing was run.`
      : `The ${calls.length} tool calls it was writing (${callList(calls)}) were discarded, and nothing was run.`;
  const history = previous
    ? ` This was attempt ${attempt} of this request; the previous attempt ${clause(previous)}.`
    : ` This was attempt ${attempt} of this request.`;
  return `${textSent ? "\n\n" : ""}⚠️ Otterly: Anthropic's safety classifier stopped Claude's reply. ${lost}${history} ` +
    "Otterly did not retry it again. If the work is legitimate, continue in smaller steps, e.g. write large files in parts.";
}

/** Input and output token counts from an engine's usage object, for metrics. */
function usageTokens(usage: unknown): { inputTokens: number; outputTokens: number } {
  const u = usage && typeof usage === "object" ? usage as Record<string, unknown> : {};
  return {
    inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : 0,
    outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : 0,
  };
}

/** How a run that failed after its SSE stream opened is answered. */
type StreamFailure =
  | { kind: "disconnected" }
  | { kind: "retry"; reason: string }
  | { kind: "timeout"; timeout: AgentError }
  | { kind: "error"; err: Error; status: number };

/**
 * Classify a failure after the response headers have gone out.
 *
 * - The client hung up: there is nobody to answer.
 * - The run went silent past the idle limit, or called one of Claude's own
 *   tools: the stream is dropped, which the client retries (see dropForRetry).
 * - The deadline passed: an in-stream timeout error. Retrying a run that used
 *   the whole deadline would only use it again.
 * - Anything else: an in-stream error.
 */
function classifyStreamFailure(err: unknown, signal: AbortSignal): StreamFailure {
  const reason = signal.aborted ? signal.reason : undefined;
  if (reason instanceof AgentError && reason.code === "TIMEOUT") return { kind: "timeout", timeout: reason };
  if (err instanceof AgentError && err.code === "TIMEOUT") {
    if (err.original instanceof CliTerminatedError && err.original.reason === "idle") {
      return { kind: "retry", reason: `produced no output for ${Math.round(getIdleTimeoutMs() / 1000)} s and was stopped` };
    }
    return { kind: "timeout", timeout: err };
  }
  if (err instanceof CliUsageLimitError) {
    return { kind: "retry", reason: "Claude API returned HTTP 429 for this request" };
  }
  if (err instanceof AgentError && err.code === "NATIVE_TOOL_CALL") {
    return { kind: "retry", reason: "called one of Claude's own tools instead of requesting an external one" };
  }
  // A native client-tool run printed a shape Otterly does not expect, which is
  // no isolation problem: dropped, so that the client retries.
  if (err instanceof AgentError && err.code === "NATIVE_TURN_UNEXPECTED") {
    return { kind: "retry", reason: `produced output Otterly did not expect (${err.message})` };
  }
  // A native client-tool run broke its isolation: an in-stream error, which
  // the client does not retry.
  if (err instanceof AgentError && err.code === "TOOL_ISOLATION") {
    return { kind: "error", err, status: errorToHttpStatus(err) };
  }
  const e = err instanceof Error ? err : new Error(String(err));
  if (e.name === "AbortError" || signal.aborted) return { kind: "disconnected" };
  return { kind: "error", err: e, status: errorToHttpStatus(e) };
}

/**
 * Cut an open stream so that the client re-sends the request. AiderDesk, like
 * any client on the AI SDK, retries a dropped connection and discards the
 * partial reply; it does not retry an HTTP error or an in-stream error.
 *
 * Only one retry is allowed. When an earlier attempt of the identical request
 * already failed (the attempt ledger, retry-notice.ts), the stream ends with
 * an in-stream error naming both failures instead: a failure that repeats on
 * every run would otherwise be retried for ever. The ledger itself is written
 * when the response has ended (settleAttempt), not here; the retry then opens
 * with a notice saying why.
 */
async function dropForRetry(
  req: ParsedRequest,
  out: SseStream,
  fingerprint: string,
  reason: string,
  startedAt: number,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const failedBefore = failedAttempts(fingerprint);
  if (failedBefore + 1 >= MAX_ATTEMPTS) {
    const previous = lastFailure(fingerprint) ?? "failed";
    log("warn", {
      requestId: req.requestId || "",
      message: "retry_cap_reached",
      reason,
      previousReason: previous,
      attempt: failedBefore + 1,
      fingerprint: fingerprint.slice(0, 12),
      durationMs: Date.now() - startedAt,
      ...detail,
    });
    metrics.record({
      ts: Date.now(), endpoint: "chat", status: 502,
      durationMs: Date.now() - startedAt,
      cost: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0,
      error: `dropped for retry: ${reason}`,
    });
    const status = 502;
    markFailure(out.response, reason);
    await out.fail(
      `Otterly stopped this request after ${failedBefore + 1} failed attempts. ` +
      `This attempt: ${clause(reason)}. The previous attempt: ${clause(previous)}. ` +
      "Nothing was run, and the request was not retried again; sending a new message continues.",
      openaiErrorBody(status, "").error.type,
      status,
    );
    return;
  }
  log("warn", {
    requestId: req.requestId || "",
    message: "stream_dropped_for_retry",
    reason,
    fingerprint: fingerprint.slice(0, 12),
    durationMs: Date.now() - startedAt,
    ...detail,
  });
  metrics.record({
    ts: Date.now(), endpoint: "chat", status: 502,
    durationMs: Date.now() - startedAt,
    cost: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0,
    error: `dropped for retry: ${reason}`,
  });
  out.drop(reason);
}

/** Answer a failure on an open stream as classifyStreamFailure decides. */
async function failStream(
  req: ParsedRequest,
  out: SseStream,
  err: unknown,
  signal: AbortSignal,
  fingerprint: string,
  startedAt: number,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  const failure = classifyStreamFailure(err, signal);
  switch (failure.kind) {
    case "disconnected":
      out.close();
      return;
    case "retry":
      await dropForRetry(req, out, fingerprint, failure.reason, startedAt);
      return;
    case "timeout":
      await respondTimeout(req, out.response, startedAt, failure.timeout);
      await out.done();
      return;
    case "error": {
      const code = err instanceof AgentError ? err.code : undefined;
      circuitBreaker?.onFailure(code);
      logError(req.requestId || "", failure.err.message);
      metrics.record({
        ts: Date.now(), endpoint: "chat", status: failure.status,
        durationMs: Date.now() - startedAt,
        cost: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0,
        error: failure.err.message,
      });
      await out.fail(failure.err.message, openaiErrorBody(failure.status, "").error.type, failure.status);
      return;
    }
  }
}

/**
 * Answer, without running it, a request whose identical request failed
 * MAX_ATTEMPTS times recently: an in-stream error for a streamed request,
 * HTTP 400 otherwise. Clients retry neither, and neither counts as a failure
 * of the request or of the service.
 */
async function refuseRepeatedFailure(
  req: ParsedRequest,
  res: ServerResponse,
  body: OpenAIChatRequest,
  fingerprint: string,
  stream: boolean,
): Promise<void> {
  const last = lastFailure(fingerprint) ?? "failed";
  const message =
    `Otterly did not run this request: the identical request failed ${failedAttempts(fingerprint)} times recently ` +
    `(last failure: ${clause(last)}). It is not retried automatically. ` +
    "Sending a new message, or any change to the request, runs it.";
  log("warn", {
    requestId: req.requestId || "",
    message: "request_refused_after_failures",
    fingerprint: fingerprint.slice(0, 12),
    lastReason: last,
  });
  const status = 400;
  if (stream) {
    const out = new SseStream(res, body.model || getDefaultModel(), req.requestId || "");
    await out.start();
    await out.fail(message, openaiErrorBody(status, "").error.type, status);
  } else {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(openaiErrorBody(status, message)));
  }
  markRefused(res);
}

/**
 * Handle POST /v1/chat/completions
 */
export async function handleChatCompletions(
  req: ParsedRequest,
  res: ServerResponse,
  ctx: ServerContext,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  // Auth is now handled by middleware in index.ts

  const body = req.body as unknown as OpenAIChatRequest | undefined;
  if (!body || !body.messages || !Array.isArray(body.messages)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(openaiErrorBody(400, "messages array is required")));
    return;
  }
  let effort: string | undefined;
  if (body.reasoning_effort !== undefined) {
    const raw: unknown = body.reasoning_effort;
    const mapped = typeof raw === "string" ? (EFFORT_ALIASES.get(raw) ?? raw) : undefined;
    if (mapped === undefined || !EFFORT_LEVELS.includes(mapped)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(openaiErrorBody(400, "reasoning_effort must be one of: " + [...EFFORT_ALIASES.keys(), ...EFFORT_LEVELS].join(", "))));
      return;
    }
    effort = mapped;
  }

  const fingerprint = req.fingerprint ?? requestFingerprint(body);
  const stream = body.stream === true;
  // Links a retry to the attempt it repeats: both carry the same fingerprint.
  log("info", {
    requestId: req.requestId || "",
    message: "request_fingerprint",
    fingerprint: fingerprint.slice(0, 12),
    attempt: failedAttempts(fingerprint) + 1,
  });
  // The identical request failed MAX_ATTEMPTS times recently: it is not run
  // again until a run succeeds, its record expires or the request changes.
  if (failedAttempts(fingerprint) >= MAX_ATTEMPTS) {
    await refuseRepeatedFailure(req, res, body, fingerprint, stream);
    return;
  }
  noteAttempt(fingerprint);

  // agy gets its own rendering, which splits earlier turns (history) from the
  // latest prompt; the Claude rendering has no history part.
  const agy = getAgyQueryFn() !== null;
  const { prompt, history, systemPrompt, isMultimodal } = agy
    ? openaiToAgyInput(body)
    : { ...openaiToClaudeInput(body), history: "" };
  const model = body.model || getDefaultModel();

  // A client that hangs up and a server deadline both cancel the run, and the
  // abort reason tells them apart downstream.
  const abortController = requestAbort(req, res);

  const options: EngineOptions = {
    cwd: ctx.workingDir,
    permissionMode: "bypassPermissions",
    signal: abortController.signal,
    maxTurns: 1,        // a pure chat completion is one turn; even a leaked tool can't loop
    traceId: req.requestId || "",
    timeoutMs: req.timeoutMs,
    structured429ForOpenAI: true,
  };

  if (traceEnabled()) {
    traceWrite(req.requestId || "", "request.json", JSON.stringify(body, null, 2));
    logDiag("info", {
      requestId: req.requestId || "",
      message: "trace_dir",
      dir: traceDir(req.requestId || ""),
    });
  }

  // Default to medium effort when the client omits reasoning_effort.
  options.effort = (effort ?? "medium") as EngineOptions["effort"];

  // Build system prompt: original + JSON mode injection
  let finalSystemPrompt = systemPrompt || "";
  if (body.response_format?.type === "json_object") {
    const jsonInstruction = "You must respond with valid JSON only. No markdown, no explanation, no code fences, just a JSON object.";
    finalSystemPrompt = finalSystemPrompt
      ? `${finalSystemPrompt}\n\n${jsonInstruction}`
      : jsonInstruction;
  }

  // Native client tools (OTTERLY_NATIVE_TOOLS=1): an eligible request gives the
  // model the client's tools as real tools, which the CLI refuses to run
  // (handleNativeToolStream). Every other request takes the paths below.
  if (ctx.nativeTools) {
    const reason = getAgyQueryFn() ? agyNativeToolsIneligible(body) : nativeToolsIneligible(body);
    if (reason === null) {
      if (finalSystemPrompt) options.systemPrompt = finalSystemPrompt;
      if (model) options.model = model;
      await handleNativeToolStream(req, res, body, options, model, abortController, fingerprint, circuitBreaker);
      return;
    }
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      logDiag("info", { requestId: req.requestId || "", message: "native_tools_fallback", reason });
    }
  }

  // Function calling: when the client supplies `tools`, OpenAI semantics say the
  // CLIENT executes them. We teach Claude to emit a tool-call JSON object.
  // Claude's own built-in tools are always off here (options.tools is unset),
  // so it never runs Bash/Write on the server; the OpenAI-compatible client
  // drives all tool use. The directive goes into the user turn (not the system
  // prompt) because Claude Code's agentic prior otherwise overrides a
  // system-level instruction and refuses ("I can't access live data") instead
  // of emitting the call.
  const wantsTools =
    Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none";
  let enginePrompt = prompt;
  if (wantsTools) {
    const instruction = buildToolInstruction(body.tools!, body.tool_choice);
    // The reminder is repeated after the user request because the instruction
    // above it sits at the top of a prompt that can run to hundreds of thousands
    // of characters, far from where the model actually starts generating.
    enginePrompt = `${instruction}\n\n=== USER REQUEST ===\n${prompt}\n\n${TOOL_CALL_REMINDER}`;
    options.clientToolCalls = true;
  }
  // With earlier turns present, the prompt carries them as a branded payload
  // that the agy transport unwraps.
  if (history) enginePrompt = agyPrompt(enginePrompt, history);
  const turnPrompt = history ? agyPrompt(prompt, history) : prompt;

  if (finalSystemPrompt) {
    options.systemPrompt = finalSystemPrompt;
  }

  if (model) {
    options.model = model;
  }

  // Session reuse via X-Session-Id header or session_id in body.
  // Skipped for function-calling turns — those clients carry their own history
  // in `messages` and expect a fresh, stateless evaluation each call.
  const sessionId = !wantsTools
    ? ((req.headers["x-session-id"] as string)
      || (body as unknown as Record<string, unknown>).session_id as string
      || null)
    : null;

  if (sessionId) {
    const entry = apiSessions.get(sessionId);
    if (entry?.session) {
      // Refuse an over-long turn before any stream or breaker accounting starts.
      try {
        entry.session.validateTurn(turnPrompt);
      } catch (err) {
        if (!(err instanceof AgyStdinLimitError)) throw err;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify(openaiErrorBody(413, err.message)));
        return;
      }
      if (stream) {
        await handleSessionStreaming(req, res, entry.session, turnPrompt, model, sessionId, circuitBreaker);
      } else {
        await handleSessionNonStreaming(req, res, entry.session, turnPrompt, model, sessionId, circuitBreaker);
      }
      return;
    }
    // Session not found — fall through to one-shot
  }

  if (wantsTools) {
    const toolNames = (body.tools || [])
      .map((t) => t.function?.name)
      .filter((n): n is string => typeof n === "string");
    if (stream) {
      await handleFunctionCallingStream(req, res, enginePrompt, options, model, abortController, toolNames, fingerprint, circuitBreaker);
    } else {
      await handleFunctionCalling(req, res, enginePrompt, options, model, abortController, toolNames, circuitBreaker);
    }
    return;
  }

  // Multimodal note: image_url parts are currently flattened to a text marker
  // (see openaiToClaudeInput). Real image passthrough needs the SDK content-block
  // path and is not yet supported on the CLI spawn path.

  if (stream) {
    await handleStreaming(req, res, turnPrompt, options, model, abortController, fingerprint, circuitBreaker);
  } else {
    await handleNonStreaming(req, res, turnPrompt, options, model, abortController, circuitBreaker);
  }
}

/**
 * Function-calling path, non-streamed. Runs Claude to completion, parses its
 * output for a tool-call request, and returns either OpenAI `tool_calls`
 * (finish_reason "tool_calls") or a normal text answer. Streamed requests go to
 * handleFunctionCallingStream.
 */
async function handleFunctionCalling(
  req: ParsedRequest,
  res: ServerResponse,
  prompt: string,
  options: EngineOptions,
  model: string,
  abortController: AbortController,
  toolNames: string[],
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  const engine = makeEngine();
  const startedAt = Date.now();
  const requestId = req.requestId || "";

  try {
    const result = await engine.run(prompt, options);
    // An aborted run may still return (with whatever it had). Hand it to the
    // catch below, which answers a timeout and stays silent for a disconnect.
    if (abortController.signal.aborted) throw new Error("Aborted");
    circuitBreaker?.onSuccess();

    traceWrite(requestId, "engine-text.txt", result.text);

    const diag: ToolCallParseDiag = {};
    const parsed = parseToolCalls(result.text, diag);
    let toolCalls = parsed ? toOpenAIToolCalls(parsed) : null;
    let notice: string | undefined;

    if (toolCalls) {
      logDiag("info", {
        requestId,
        message: "tool_call_parsed",
        format: diag.format || "",
        objectsScanned: diag.objectsScanned ?? 0,
        tools: toolCalls.map((tc) => tc.function.name),
        textChars: result.text.length,
      });
    }

    if (!toolCalls) {
      // The parser found nothing. Before treating the reply as prose, try a
      // strictly structural repair (see repairToolCalls): in practice the only
      // observed defect is a single missing closing bracket.
      const repaired = repairToolCalls(result.text);
      if (repaired) {
        toolCalls = toOpenAIToolCalls(repaired.calls);
        notice =
          `⚠️ Otterly repaired a malformed tool call: ${repaired.repairs.join("; ")}. ` +
          "Arguments preserved byte-for-byte.";
        log("warn", {
          requestId: req.requestId || "",
          message: "tool_call_repaired",
          repairs: repaired.repairs,
          charsAltered: repaired.charsAltered,
          tools: repaired.calls.map((c) => c.name),
        });
      } else if (looksLikeToolCallIntent(result.text, toolNames)) {
        // The model set out to call a tool — either the JSON envelope this bridge
        // asks for, or its own native <invoke name="..."> markup naming a tool the
        // request offered — and produced something we can neither parse nor safely
        // repair. Returning that as assistant text would end the client's agent
        // loop silently, so fail loudly instead and let the client's own bounded
        // retry re-sample the model.
        // Deliberately NOT circuitBreaker.onFailure(): the service is healthy;
        // the model output was not.
        const status = 502;
        traceWrite(requestId, "unparseable-tool-call.txt", result.text);
        // Terse line on the console: this is a genuine failure and should be
        // visible without tracing turned on.
        log("error", {
          requestId,
          message: "tool_call_unparseable",
          status,
          textLength: result.text.length,
        });
        // The bytes themselves go to the trace file only.
        logDiag("error", {
          requestId,
          message: "tool_call_unparseable_detail",
          status,
          textLength: result.text.length,
          rawHead: result.text.slice(0, 4000),
          rawTail: result.text.length > 4000 ? result.text.slice(-1000) : "",
          intent: describeToolCallIntent(result.text, toolNames),
          parseDiag: diag,
        });
        metrics.record({
          ts: Date.now(), endpoint: "chat", status,
          durationMs: Date.now() - startedAt,
          cost: result.cost || 0,
          inputTokens: result.usage?.input_tokens || 0,
          outputTokens: result.usage?.output_tokens || 0,
          toolCalls: 0,
          error: "unparseable tool call",
        });
        if (!res.headersSent) {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(openaiErrorBody(
            status,
            "The model requested a tool in a form Otterly could not parse into OpenAI tool_calls. Nothing was executed; re-send the request.",
          )));
        } else if (!res.writableEnded) {
          res.end();
        }
        return;
      } else {
        // No tool call was found and nothing looked like an envelope, so this
        // reply is about to be returned to the client as ordinary prose. That is
        // correct for a genuine text answer and catastrophic for a leaked tool
        // call, and the two were previously indistinguishable in the log.
        traceWrite(requestId, "unparsed-prose.txt", result.text);
        logDiag("warn", {
          requestId,
          message: "tool_call_none_parsed",
          textChars: result.text.length,
          rawHead: result.text.slice(0, 4000),
          rawTail: result.text.length > 4000 ? result.text.slice(-1000) : "",
          intent: describeToolCallIntent(result.text, toolNames),
          parseDiag: diag,
          offeredTools: toolNames,
        });
      }
    }

    logDiag("info", {
      requestId,
      message: "fc_response",
      stream: false,
      toolCallCount: toolCalls?.length || 0,
      textChars: result.text.length,
      textHead: result.text.slice(0, 160),
      textTail: result.text.slice(-160),
    });

    metrics.record({
      ts: Date.now(), endpoint: "chat", status: 200,
      durationMs: Date.now() - startedAt,
      cost: result.cost || 0,
      inputTokens: result.usage?.input_tokens || 0,
      outputTokens: result.usage?.output_tokens || 0,
      toolCalls: toolCalls?.length || 0,
    });

    const response = claudeResultToOpenai(result.text, model, result.usage, toolCalls || undefined, notice);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response));
  } catch (err) {
    const timeout = timeoutOf(err, abortController.signal);
    if (timeout) {
      await respondTimeout(req, res, startedAt, timeout);
      if (!res.writableEnded) {
        await sseWrite(res, "data: [DONE]\n\n");
        res.end();
      }
      return;
    }
    const e = err instanceof Error ? err : new Error(String(err));
    if (e.name === "AbortError" || abortController.signal.aborted) return;
    const code = err instanceof AgentError ? err.code : undefined;
    circuitBreaker?.onFailure(code);
    logError(req.requestId || "", e.message);
    const status = errorToHttpStatus(e);
    metrics.record({
      ts: Date.now(), endpoint: "chat", status,
      durationMs: Date.now() - startedAt,
      cost: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0,
      error: e.message,
    });
    if (!res.headersSent) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(openaiErrorBody(status, e.message)));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

/**
 * Function-calling path, streamed. Thinking and prose go out as they are
 * generated; a tool call is announced as soon as its name is known and its
 * arguments follow as the model writes them (ToolCallStreamer). The finished
 * reply is then parsed exactly as in handleFunctionCalling, and that parse
 * decides the outcome: the streamed calls are confirmed and the response ends
 * with finish_reason "tool_calls"; or the reply is prose and ends with "stop";
 * or the reply shows tool-call intent that cannot be parsed, or the parse
 * disagrees with what was streamed, and the stream is dropped so that the
 * client retries.
 */
async function handleFunctionCallingStream(
  req: ParsedRequest,
  res: ServerResponse,
  prompt: string,
  options: EngineOptions,
  model: string,
  abortController: AbortController,
  toolNames: string[],
  fingerprint: string,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  const engine = makeEngine();
  const requestId = req.requestId || "";
  const startedAt = Date.now();
  const out = new SseStream(res, model, requestId);
  await out.start();
  await out.thinking(retryNotice(fingerprint) ?? "");

  const streamer = new ToolCallStreamer();
  const callIds: string[] = [];
  const callId = (index: number): string => (callIds[index] ??= newToolCallId());
  const apply = async (actions: StreamAction[]): Promise<void> => {
    for (const action of actions) {
      if (action.type === "content") await out.text(action.text);
      else if (action.type === "tool_start") await out.toolStart(action.index, callId(action.index), action.name, action.args);
      else await out.toolArgs(action.index, action.text);
    }
  };

  // The reply arrives as text_delta events and is then repeated as one
  // consolidated `text` block, which is used only when no delta came first.
  let sawTextDelta = false;
  let resultText = "";
  let usage: unknown;
  let cost = 0;
  try {
    for await (const event of engine.stream(prompt, options)) {
      if (abortController.signal.aborted) break;
      if (event.type === "thinking_delta") {
        await out.thinking(event.delta);
      } else if (event.type === "text_delta") {
        sawTextDelta = true;
        await apply(streamer.push(event.delta));
      } else if (event.type === "text") {
        if (!sawTextDelta) await apply(streamer.push(event.text));
      } else if (event.type === "result") {
        resultText = event.text || "";
        usage = event.usage;
        cost = event.cost;
      }
    }
    if (abortController.signal.aborted) throw new Error("Aborted");
  } catch (err) {
    await failStream(req, out, err, abortController.signal, fingerprint, startedAt, circuitBreaker);
    return;
  }
  circuitBreaker?.onSuccess();

  // A reply that arrived only on the result line is classified here.
  if (!streamer.reply && resultText) await apply(streamer.push(resultText));
  const text = streamer.reply;
  traceWrite(requestId, "engine-text.txt", text);

  const diag: ToolCallParseDiag = {};
  const parsed = parseToolCalls(text, diag);
  const repaired = parsed ? null : repairToolCalls(text);
  const calls = parsed ?? repaired?.calls ?? null;

  const complete = async (reason: "stop" | "tool_calls", toolCalls: number): Promise<void> => {
    traceWrite(requestId, "stream-sent.txt", out.sentText);
    traceWrite(requestId, "stream-reasoning.txt", out.sentReasoning);
    logDiag("info", {
      requestId,
      message: "fc_response",
      stream: true,
      mode: streamer.mode,
      toolCallCount: toolCalls,
      streamedCalls: streamer.sentCalls.length,
      reasoningChars: out.sentReasoning.length,
      textChars: text.length,
      textHead: text.slice(0, 160),
      textTail: text.slice(-160),
    });
    metrics.record({
      ts: Date.now(), endpoint: "chat", status: 200,
      durationMs: Date.now() - startedAt,
      cost,
      ...usageTokens(usage),
      toolCalls,
    });
    await out.finish(reason, toOpenAIUsage(usage));
  };

  if (calls) {
    const reconciled = reconcileStreamedCalls(streamer.sentCalls, calls);
    if (!reconciled.ok) {
      traceWrite(requestId, "unparseable-tool-call.txt", text);
      await dropForRetry(req, out, fingerprint, `streamed a tool call that the finished reply did not confirm (${reconciled.why})`, startedAt, {
        textLength: text.length,
      });
      return;
    }
    if (repaired) {
      log("warn", {
        requestId,
        message: "tool_call_repaired",
        repairs: repaired.repairs,
        charsAltered: repaired.charsAltered,
        tools: repaired.calls.map((c) => c.name),
      });
    } else {
      logDiag("info", {
        requestId,
        message: "tool_call_parsed",
        format: diag.format || "",
        objectsScanned: diag.objectsScanned ?? 0,
        tools: calls.map((c) => c.name),
        textChars: text.length,
      });
    }
    await apply(reconciled.fixups);
    const first = streamer.sentCalls.length;
    for (let k = 0; k < reconciled.remaining.length; k++) {
      const call = reconciled.remaining[k];
      await out.toolStart(first + k, callId(first + k), call.name, JSON.stringify(call.arguments));
    }
    await complete("tool_calls", calls.length);
    return;
  }

  if (looksLikeToolCallIntent(text, toolNames)) {
    traceWrite(requestId, "unparseable-tool-call.txt", text);
    // Terse line on the console: this is a genuine failure and should be
    // visible without tracing turned on.
    log("error", { requestId, message: "tool_call_unparseable", textLength: text.length });
    // The bytes themselves go to the trace file only.
    logDiag("error", {
      requestId,
      message: "tool_call_unparseable_detail",
      textLength: text.length,
      rawHead: text.slice(0, 4000),
      rawTail: text.length > 4000 ? text.slice(-1000) : "",
      intent: describeToolCallIntent(text, toolNames),
      parseDiag: diag,
    });
    await dropForRetry(req, out, fingerprint, "requested a tool in a form Otterly could not parse into OpenAI tool_calls", startedAt, {
      textLength: text.length,
    });
    return;
  }

  // Prose. Anything held back as possible markup turned out not to be a call.
  await out.text(streamer.unsent);
  traceWrite(requestId, "unparsed-prose.txt", text);
  logDiag("warn", {
    requestId,
    message: "tool_call_none_parsed",
    textChars: text.length,
    rawHead: text.slice(0, 4000),
    rawTail: text.length > 4000 ? text.slice(-1000) : "",
    intent: describeToolCallIntent(text, toolNames),
    parseDiag: diag,
    offeredTools: toolNames,
  });
  await complete("stop", 0);
}

/**
 * Native client-tool path, streamed (OTTERLY_NATIVE_TOOLS=1). The CLI is given
 * the client's tools as real tools, served by a per-request placeholder MCP
 * server that executes nothing, and refuses every call to them itself. Each
 * call the model requested arrives as a client_tool_call event, assembled from
 * its streamed arguments (ClaudeEngine.stream), and is sent to the client as
 * an OpenAI tool call once the turn has ended.
 *
 * A call that reached the placeholder server ends the stream with an in-stream
 * error and sends no tool call. A turn that stopped before its calls were
 * complete, arguments that are not a JSON object, and a text reply showing
 * tool-call intent are dropped, so that the client retries (once; see
 * dropForRetry). A reply that reached its output limit (stop_reason
 * max_tokens) is never retried: the CLI is stopped at once, every call of the
 * turn is discarded, and the response ends with finish_reason "length" and a
 * note (outputLimitNote). A reply stopped by Anthropic's safety classifier
 * (stop_reason refusal) also stops the CLI at once and discards every call;
 * it is dropped for a retry while attempts remain, and otherwise ends with
 * finish_reason "stop" and a note (classifierRefusalNote).
 */
async function handleNativeToolStream(
  req: ParsedRequest,
  res: ServerResponse,
  body: OpenAIChatRequest,
  baseOptions: EngineOptions,
  model: string,
  abortController: AbortController,
  fingerprint: string,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  const requestId = req.requestId || "";
  const startedAt = Date.now();
  const tools = body.tools || [];
  const toolNames = tools.map((t) => t.function.name);
  const offered = new Set(toolNames);
  // agy shows tool x to the model as mcp_c_x; Claude as mcp__c__x.
  const agy = getAgyQueryFn() !== null;
  const modelPrefix = agy ? AGY_NATIVE_TOOL_PREFIX : NATIVE_TOOL_PREFIX;
  const prefixedNames = toolNames.map((name) => modelPrefix + name);
  // The history names each offered tool as the CLI shows it to the model.
  const renderOpts = { toolName: nativeHistoryName(toolNames, modelPrefix) };
  const rendered = agy
    ? openaiToAgyInput(body, renderOpts)
    : { ...openaiToClaudeInput(body, renderOpts), history: "" };
  const prompt = rendered.history ? agyPrompt(rendered.prompt, rendered.history) : rendered.prompt;

  const out = new SseStream(res, model, requestId);
  let files: NativeToolDir | null = null;
  let reached = -1;
  try {
    await out.start();
    await out.thinking(retryNotice(fingerprint) ?? "");
    try {
      files = createNativeToolDir(tools);
    } catch (err) {
      await failStream(req, out, err, abortController.signal, fingerprint, startedAt, circuitBreaker);
      return;
    }

    const options: EngineOptions = {
      ...baseOptions,
      permissionMode: "dontAsk",
      maxTurns: 1,
      mcpServers: files.mcpServers,
      clientToolsNative: { serverName: NATIVE_SERVER_NAME, toolNames },
    };
    const engine = makeEngine();

    // The reply arrives as text_delta events and is then repeated as one
    // consolidated `text` block, which is used only when no delta came first.
    let sawTextDelta = false;
    let text = "";
    let resultText = "";
    const calls: ClientToolCallEvent[] = [];
    let stopReason: string | null = null;
    let usage: unknown;
    let cost = 0;
    let cutOff: TurnStopEvent | null = null;
    let refused: TurnStopEvent | null = null;
    // Call ids seen in the current turn attempt, and the calls the last
    // turn_stop reported as started and not finished.
    const seenIds = new Set<string>();
    let unfinishedCalls: string[] = [];
    try {
      for await (const event of engine.stream(prompt, options)) {
        if (abortController.signal.aborted) break;
        if (event.type === "thinking_delta") {
          await out.thinking(event.delta);
        } else if (event.type === "text_delta") {
          sawTextDelta = true;
          text += event.delta;
          await out.text(event.delta);
        } else if (event.type === "text") {
          if (!sawTextDelta) {
            text += event.text;
            await out.text(event.text);
          }
        } else if (event.type === "client_tool_call") {
          if (seenIds.has(event.id)) {
            throw new AgentError("NATIVE_TURN_UNEXPECTED", "a tool call id repeated within one turn");
          }
          seenIds.add(event.id);
          calls.push(event);
        } else if (event.type === "turn_stop") {
          stopReason = event.stopReason;
          unfinishedCalls = event.unfinishedCalls ?? [];
          // The reply reached its output limit. Leaving the loop stops the CLI
          // and waits for it to exit, so its own recovery (asking the model to
          // continue) never starts, and nothing after this line is read.
          if (event.stopReason === "max_tokens") {
            cutOff = event;
            break;
          }
          // Anthropic's safety classifier stopped the reply. Leaving the loop
          // here stops the CLI before its own recovery (a second API request
          // telling the model about the stop) begins.
          if (event.stopReason === "refusal") {
            refused = event;
            break;
          }
        } else if (event.type === "turn_retry") {
          // The CLI retried a failed API request. A reply already started
          // cannot be taken back, so the client retries the whole request;
          // otherwise the failed attempt's calls are discarded.
          if (out.sentText) {
            abortController.abort();
            await dropForRetry(req, out, fingerprint, "was interrupted by an Anthropic API retry after its reply had started", startedAt, { attempt: event.attempt });
            return;
          }
          calls.length = 0;
          seenIds.clear();
          unfinishedCalls = [];
          stopReason = null;
          const retry = event.attempt !== null ? ` (retry ${event.attempt})` : "";
          await out.thinking(`\n\n⚠️ Otterly: the connection to Anthropic dropped and Claude Code retried it${retry}.\n\n`);
          logDiag("info", { requestId, message: "native_turn_retried", attempt: event.attempt });
        } else if (event.type === "result") {
          resultText = event.text || "";
          usage = event.usage;
          cost = event.cost;
        } else if (event.type === "error") {
          throw event.error;
        }
      }
      if (abortController.signal.aborted) throw new Error("Aborted");
    } catch (err) {
      if (agy && err instanceof AgyToolSchemaRejectedError && !abortController.signal.aborted) {
        const status = 502;
        log("warn", { requestId, message: "agy_tool_schema_rejected", tool: err.tool });
        metrics.record({
          ts: Date.now(), endpoint: "chat", status,
          durationMs: Date.now() - startedAt,
          cost: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0,
          error: err.message,
        });
        await out.fail(err.message, openaiErrorBody(status, "").error.type, status);
        return;
      }
      if (err instanceof AgentError && err.code === "TOOL_ISOLATION") {
        log("error", { requestId, message: "native_tool_isolation_failed", error: err.message });
      }
      if (err instanceof AgentError && err.code === "NATIVE_TURN_UNEXPECTED") {
        log("warn", { requestId, message: "native_turn_unexpected", error: err.message });
        // A call that reached the placeholder server takes precedence: fall
        // through to the reached-server answer below.
        if (countToolCallsReceived(files.logPath) <= 0) {
          await failStream(req, out, err, abortController.signal, fingerprint, startedAt, circuitBreaker);
          return;
        }
      } else {
        await failStream(req, out, err, abortController.signal, fingerprint, startedAt, circuitBreaker);
        return;
      }
    }

    // The CLI refuses every call itself, so none may reach the placeholder
    // server. If one did, nothing the model asked for is sent.
    reached = countToolCallsReceived(files.logPath);
    if (reached !== 0) {
      const status = 502;
      log("error", { requestId, message: "native_tool_call_reached_server", count: reached });
      metrics.record({
        ts: Date.now(), endpoint: "chat", status,
        durationMs: Date.now() - startedAt,
        cost,
        ...usageTokens(usage),
        toolCalls: 0,
        error: "a native tool call reached the placeholder server",
      });
      await out.fail(
        "Claude Code passed a tool call to Otterly's placeholder tool server instead of refusing it. Nothing was executed and no tool call was returned.",
        openaiErrorBody(status, "").error.type,
        status,
      );
      return;
    }
    circuitBreaker?.onSuccess();

    // A reply that arrived only on the result line is sent here.
    if (!text && resultText) {
      text = resultText;
      await out.text(resultText);
    }
    traceWrite(requestId, "engine-text.txt", text);

    const complete = async (reason: "stop" | "tool_calls" | "length", toolCalls: number): Promise<void> => {
      traceWrite(requestId, "stream-sent.txt", out.sentText);
      traceWrite(requestId, "stream-reasoning.txt", out.sentReasoning);
      metrics.record({
        ts: Date.now(), endpoint: "chat", status: 200,
        durationMs: Date.now() - startedAt,
        cost,
        ...usageTokens(usage),
        toolCalls,
      });
      await out.finish(reason, toOpenAIUsage(usage));
    };

    // A reply cut off at its output limit ends with "length": the client keeps
    // the text and stops, and does not re-send a request that would stop the
    // same way. Every call of the turn, complete or not, is discarded.
    if (cutOff) {
      const u = cutOff.usage ?? {};
      const details = u.output_tokens_details && typeof u.output_tokens_details === "object"
        ? u.output_tokens_details as Record<string, unknown>
        : {};
      const outputTokens = typeof u.output_tokens === "number" ? u.output_tokens : undefined;
      const thinkingTokens = typeof details.thinking_tokens === "number" ? details.thinking_tokens : undefined;
      const discarded = [...calls.map((c) => c.name), ...(cutOff.unfinishedCalls ?? [])];
      log("warn", {
        requestId,
        message: "native_output_limit",
        outputTokens: outputTokens ?? null,
        thinkingTokens: thinkingTokens ?? null,
        tools: discarded,
        textChars: out.sentText.length,
      });
      await out.text(outputLimitNote(discarded, out.sentText.length > 0, outputTokens, thinkingTokens));
      if (cutOff.usage) usage = cutOff.usage;
      await complete("length", 0);
      return;
    }

    // Anthropic's safety classifier stopped the reply (the API's stop_reason
    // "refusal"). Every call of the turn is discarded. A fresh sample of the
    // same request can pass, so the
    // stream is dropped for the client to retry while attempts remain; on the
    // last permitted attempt the response ends with "stop" and a note the
    // model can act on, instead of an error.
    if (refused) {
      const discarded = [...calls.map((c) => c.name), ...(refused.unfinishedCalls ?? [])];
      const failedBefore = failedAttempts(fingerprint);
      log("warn", {
        requestId,
        message: "native_classifier_refusal",
        attempt: failedBefore + 1,
        tools: discarded,
        textChars: out.sentText.length,
      });
      if (failedBefore + 1 < MAX_ATTEMPTS) {
        await dropForRetry(req, out, fingerprint, CLASSIFIER_REFUSAL_REASON, startedAt, { tools: discarded });
        return;
      }
      await out.text(classifierRefusalNote(discarded, out.sentText.length > 0, failedBefore + 1, lastFailure(fingerprint)));
      if (refused.usage) usage = refused.usage;
      await complete("stop", 0);
      return;
    }

    // The turn started a tool call it did not finish: nothing is sent.
    if (stopReason === "tool_use" && unfinishedCalls.length > 0) {
      await dropForRetry(req, out, fingerprint, "stopped before its tool request was complete", startedAt, { stopReason, unfinishedCalls });
      return;
    }

    if (calls.length > 0) {
      // Each call: its arguments as streamed, its name as the client knows it,
      // and its top-level arguments coerced to the types its schema declares.
      const resolved = calls.map((call) => {
        let args: unknown = null;
        try {
          args = JSON.parse(call.argumentsJson === "" ? "{}" : call.argumentsJson);
        } catch {
          // not JSON
        }
        const isObject = !!args && typeof args === "object" && !Array.isArray(args);
        const name = resolveNativeToolName(call.name, offered);
        const tool = tools.find((t) => t.function.name === name.name);
        const coerced = isObject ? coerceNativeArguments(args as Record<string, unknown>, tool?.function.parameters) : null;
        return { call, isObject, name, coerced };
      });
      traceWrite(requestId, "native-tool-calls.json", JSON.stringify(resolved.map((r) => ({
        index: r.call.index,
        rawName: r.call.name,
        resolvedName: r.name.name,
        argumentsJson: r.call.argumentsJson,
        nameFixed: r.name.nameFixed,
        unknownName: !r.name.known,
        argumentFixes: r.coerced?.fixed ?? [],
      })), null, 2));

      if (stopReason !== "tool_use") {
        await dropForRetry(req, out, fingerprint, "stopped before its tool request was complete", startedAt, { stopReason });
        return;
      }
      if (resolved.some((r) => !r.isObject)) {
        await dropForRetry(req, out, fingerprint, "requested a tool with arguments that are not a JSON object", startedAt);
        return;
      }
      const unknown = resolved.filter((r) => !r.name.known);
      if (unknown.length > 0) {
        for (const r of unknown) {
          log("warn", { requestId, message: "native_tool_unknown_name", name: r.call.name });
        }
        await dropForRetry(req, out, fingerprint, "requested a tool that was not offered", startedAt);
        return;
      }
      for (let i = 0; i < resolved.length; i++) {
        const r = resolved[i];
        await out.toolStart(i, newToolCallId(), r.name.name, JSON.stringify(r.coerced?.args ?? {}));
      }
      logDiag("info", {
        requestId,
        message: "native_tool_calls",
        tools: resolved.map((r) => r.name.name),
        nameFixes: resolved.filter((r) => r.name.nameFixed).map((r) => r.name.name),
        argumentFixes: resolved.flatMap((r) => (r.coerced?.fixed ?? []).map((key) => `${r.name.name}.${key}`)),
        unknownNames: resolved.filter((r) => !r.name.known).map((r) => r.call.name),
      });
      await complete("tool_calls", resolved.length);
      return;
    }

    if (looksLikeToolCallIntent(text, [...toolNames, ...prefixedNames])) {
      traceWrite(requestId, "unparseable-tool-call.txt", text);
      // Terse line on the console: this is a genuine failure and should be
      // visible without tracing turned on.
      log("error", { requestId, message: "tool_call_unparseable", textLength: text.length });
      await dropForRetry(req, out, fingerprint, "requested a tool in a form Otterly could not parse into OpenAI tool_calls", startedAt, {
        textLength: text.length,
      });
      return;
    }
    await complete("stop", 0);
  } finally {
    if (files) {
      // The log is read before its directory goes, on every outcome.
      if (reached < 0) {
        reached = countToolCallsReceived(files.logPath);
        if (reached !== 0) log("error", { requestId, message: "native_tool_call_reached_server", count: reached });
      }
      if (traceEnabled()) traceWrite(requestId, "native-mcp.log.ndjson", readNativeToolLog(files.logPath));
      removeNativeToolDir(files.dir);
    }
  }
}

async function handleSessionNonStreaming(
  req: ParsedRequest,
  res: ServerResponse,
  session: import("../session.js").Session,
  prompt: string,
  model: string,
  sessionId: string,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  try {
    const result = await session.send(prompt);
    apiSessions.recordRequest(sessionId, result.cost);
    circuitBreaker?.onSuccess();
    const response = claudeResultToOpenai(result.text, model, result.usage);
    res.writeHead(200, {
      "Content-Type": "application/json",
      "X-Session-Id": result.sessionId || sessionId,
    });
    res.end(JSON.stringify(response));
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    const code = err instanceof AgentError ? err.code : undefined;
    circuitBreaker?.onFailure(code);
    logError(req.requestId || "", e.message);
    const status = errorToHttpStatus(e);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(openaiErrorBody(status, e.message)));
  }
}

async function handleSessionStreaming(
  req: ParsedRequest,
  res: ServerResponse,
  session: import("../session.js").Session,
  prompt: string,
  model: string,
  sessionId: string,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Session-Id": sessionId,
  });

  const completionId = `chatcmpl-otterly-${crypto.randomUUID().slice(0, 12)}`;
  await sseWrite(res, sseData(makeStreamChunk(completionId, { role: "assistant" }, null, model)));

  let sawTextDelta = false;
  try {
    for await (const event of session.sendStream(prompt)) {
      if (event.type === "text_delta") {
        sawTextDelta = true;
        await sseWrite(res, sseData(makeStreamChunk(completionId, { content: event.delta }, null, model)));
      } else if (event.type === "text") {
        if (event.text && !sawTextDelta) {
          await sseWrite(res, sseData(makeStreamChunk(completionId, { content: event.text }, null, model)));
        }
      } else if (event.type === "result") {
        apiSessions.recordRequest(sessionId, event.cost);
        await sseWrite(res, sseData(makeStreamChunk(completionId, {}, "stop", model)));
      }
    }
    circuitBreaker?.onSuccess();
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    const code = err instanceof AgentError ? err.code : undefined;
    circuitBreaker?.onFailure(code);
    await sseWrite(res, sseData({ error: { message: e.message, type: "server_error" } }));
  }

  await sseWrite(res, "data: [DONE]\n\n");
  if (!res.writableEnded) res.end();
}

async function handleNonStreaming(
  req: ParsedRequest,
  res: ServerResponse,
  prompt: string,
  options: EngineOptions,
  model: string,
  abortController: AbortController,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  const engine = makeEngine();
  const startedAt = Date.now();

  try {
    const result = await engine.run(prompt, options);
    if (abortController.signal.aborted) throw new Error("Aborted");
    circuitBreaker?.onSuccess();
    metrics.record({
      ts: Date.now(), endpoint: "chat", status: 200,
      durationMs: Date.now() - startedAt,
      cost: result.cost || 0,
      inputTokens: result.usage?.input_tokens || 0,
      outputTokens: result.usage?.output_tokens || 0,
      toolCalls: result.tools?.length || 0,
    });
    if (result.tools) for (const t of result.tools) metrics.recordToolUse(t.tool);
    traceWrite(req.requestId || "", "response-text.txt", result.text);
    logDiag("info", {
      requestId: req.requestId || "",
      message: "response_text",
      textChars: result.text.length,
      textHead: result.text.slice(0, 160),
      textTail: result.text.slice(-160),
    });
    const response = claudeResultToOpenai(result.text, model, result.usage);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response));
  } catch (err) {
    const timeout = timeoutOf(err, abortController.signal);
    if (timeout) {
      await respondTimeout(req, res, startedAt, timeout);
      return;
    }
    const e = err instanceof Error ? err : new Error(String(err));
    if (e.name === "AbortError" || abortController.signal.aborted) return;
    const code = err instanceof AgentError ? err.code : undefined;
    circuitBreaker?.onFailure(code);
    logError(req.requestId || "", e.message);
    const status = errorToHttpStatus(e);
    metrics.record({
      ts: Date.now(), endpoint: "chat", status,
      durationMs: Date.now() - startedAt,
      cost: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0,
      error: e.message,
    });
    if (!res.headersSent) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(openaiErrorBody(status, e.message)));
    }
  }
}

/**
 * Streamed answer without client tools. The model's thinking goes out as
 * `reasoning_content` and its reply as `content`, each as it is generated.
 */
async function handleStreaming(
  req: ParsedRequest,
  res: ServerResponse,
  prompt: string,
  options: EngineOptions,
  model: string,
  abortController: AbortController,
  fingerprint: string,
  circuitBreaker?: CircuitBreaker,
): Promise<void> {
  const engine = makeEngine();
  const requestId = req.requestId || "";
  const startedAt = Date.now();
  const out = new SseStream(res, model, requestId);
  await out.start();
  await out.thinking(retryNotice(fingerprint) ?? "");

  // The reply arrives as text_delta events and is then repeated as one
  // consolidated `text` block, which is sent only when no delta came first.
  let sawTextDelta = false;
  let textEventCount = 0;
  let deltaEventCount = 0;
  let toolCount = 0;
  let usage: unknown;
  let cost = 0;
  try {
    for await (const event of engine.stream(prompt, options)) {
      if (abortController.signal.aborted) break;
      if (event.type === "thinking_delta") {
        await out.thinking(event.delta);
      } else if (event.type === "text_delta") {
        sawTextDelta = true;
        deltaEventCount++;
        await out.text(event.delta);
      } else if (event.type === "text") {
        textEventCount++;
        if (!sawTextDelta) await out.text(event.text);
      } else if (event.type === "tool_use") {
        toolCount++;
        metrics.recordToolUse(event.tool);
      } else if (event.type === "result") {
        usage = event.usage;
        cost = event.cost;
      }
    }
    if (abortController.signal.aborted) throw new Error("Aborted");
  } catch (err) {
    await failStream(req, out, err, abortController.signal, fingerprint, startedAt, circuitBreaker);
    return;
  }

  circuitBreaker?.onSuccess();
  traceWrite(requestId, "stream-sent.txt", out.sentText);
  traceWrite(requestId, "stream-reasoning.txt", out.sentReasoning);
  logDiag("info", {
    requestId,
    message: "stream_summary",
    sawTextDelta,
    textEventCount,
    deltaEventCount,
    reasoningChars: out.sentReasoning.length,
    sentChars: out.sentText.length,
    sentHead: out.sentText.slice(0, 160),
    sentTail: out.sentText.slice(-160),
  });
  metrics.record({
    ts: Date.now(), endpoint: "chat", status: 200,
    durationMs: Date.now() - startedAt,
    cost,
    ...usageTokens(usage),
    toolCalls: toolCount,
  });
  await out.finish("stop", toOpenAIUsage(usage));
}