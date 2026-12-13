// Shared helpers for a request's abort signal and its server deadline.

import type { ServerResponse } from "http";
import { AgentError } from "../errors.js";
import type { ParsedRequest } from "./routes-native.js";
import { log } from "./logger.js";
import { metrics } from "./metrics.js";

/** Abort reason used when the client hangs up before the response is complete. */
const CLIENT_DISCONNECTED = "client_disconnected";

/**
 * An AbortController for one request. A client that hangs up and a server
 * deadline both cancel the run, and the abort reason tells them apart: the
 * response's "close" event before the response has ended aborts with
 * "client_disconnected", and the request's deadline aborts with its own
 * reason. A deadline that has already passed takes priority over a client
 * that has already left.
 */
export function requestAbort(req: ParsedRequest, res: ServerResponse): AbortController {
  const abortController = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abortController.abort(CLIENT_DISCONNECTED);
  });
  if (req.timeoutSignal) {
    const deadline = req.timeoutSignal;
    const onDeadline = () => abortController.abort(deadline.reason);
    if (deadline.aborted) onDeadline();
    else deadline.addEventListener("abort", onDeadline, { once: true });
  }
  // A response that closed before the listener above was attached (e.g. while
  // the request was queued). A no-op when the deadline has already aborted.
  if (res.destroyed && !res.writableEnded) abortController.abort(CLIENT_DISCONNECTED);
  return abortController;
}

/**
 * The TIMEOUT error behind a failure, if the failure was a timeout: either the
 * engine threw one, or the request's signal was aborted with one as its reason.
 */
export function timeoutOf(err: unknown, signal: AbortSignal): AgentError | null {
  if (err instanceof AgentError && err.code === "TIMEOUT") return err;
  const reason = signal.aborted ? signal.reason : undefined;
  if (reason instanceof AgentError && reason.code === "TIMEOUT") return reason;
  return null;
}

/**
 * The TIMEOUT error the supplied signal was aborted with, or null when it is
 * absent, not aborted, or aborted for another reason. Tells an HTTP deadline
 * apart from a child process going idle.
 */
export function requestDeadline(signal: AbortSignal | undefined): AgentError | null {
  if (!signal || !signal.aborted) return null;
  const reason = signal.reason;
  return reason instanceof AgentError && reason.code === "TIMEOUT" ? reason : null;
}

/** Log a timed-out request and record it in the metrics (HTTP 504, error "timeout"). */
export function recordRequestTimeout(
  req: ParsedRequest,
  endpoint: "run" | "stream" | "chat",
  startedAt: number,
): void {
  const status = 504;
  log("error", {
    requestId: req.requestId || "",
    message: "request_timeout",
    status,
    durationMs: Date.now() - startedAt,
  });
  metrics.record({
    ts: Date.now(), endpoint, status,
    durationMs: Date.now() - startedAt,
    cost: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0,
    error: "timeout",
  });
}

/**
 * Record a timeout and end the response once. Nothing is written when the
 * response has already ended or been destroyed. With `streamKind` the caller
 * has already set NDJSON headers and the error goes out as a final line
 * (native: {type:"error",message}, ollama: {error}); without it a 504 JSON
 * error is sent.
 */
export function respondNdjsonDeadline(
  req: ParsedRequest,
  res: ServerResponse,
  endpoint: "run" | "stream" | "chat",
  startedAt: number,
  timeout: AgentError,
  streamKind?: "native" | "ollama",
): void {
  recordRequestTimeout(req, endpoint, startedAt);
  if (res.writableEnded || res.destroyed) return;
  if (streamKind) {
    const line = streamKind === "native"
      ? { type: "error", message: timeout.message }
      : { error: timeout.message };
    res.end(JSON.stringify(line) + "\n");
    return;
  }
  res.writeHead(504, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: timeout.message }));
}
