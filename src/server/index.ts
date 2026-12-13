// API server: HTTP + WebSocket, no Express.
// Mounts OpenAI-compatible and native routes on raw http.createServer.
// Includes: middleware chain, request queue, timeouts, logging, graceful shutdown.

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "http";
import { WebSocketServer } from "ws";
import { existsSync, mkdirSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { handleChatCompletions } from "./routes-openai.js";
import {
  handleOllamaChat,
  handleOllamaGenerate,
  handleOllamaShow,
  handleOllamaPull,
} from "./routes-ollama.js";
import { buildModelsList } from "./openai-compat.js";
import { buildOllamaTags, OLLAMA_COMPAT_VERSION } from "./ollama-compat.js";
import { handleStatus, handleRun, handleStream, PKG_VERSION, type ParsedRequest, type ServerContext } from "./routes-native.js";
import { metrics } from "./metrics.js";
import { quota, isFableModel, type UsageLimit } from "./quota.js";
import { attachWsHandler } from "./ws-handler.js";
import { apiSessions } from "./session-store.js";
import { RequestQueue, QueueFullError, QueueTimeoutError } from "./request-queue.js";
import { checkAuth, RateLimiter, sendAuthError, sendRateLimitError } from "./middleware.js";
import { generateRequestId, logRequest, logResponse, logError, log } from "./logger.js";
import { settleResponse } from "./settle.js";
import { requestFingerprint, settleAttempt } from "./retry-notice.js";
import { startTraceRetention } from "./trace.js";
import { verifyNativeClientTools } from "./native-tools.js";
import { AgentError } from "../errors.js";
import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  setIdleTimeoutMs,
  verifyClaudeCLI,
  cliSemver,
  TESTED_CLAUDE_CLI_VERSION,
} from "../engine.js";
import { prepareAgyEngine, verifyAgyCLI, verifyAgyNativeClientTools, activateAgyEngine, getAgyQueryFn } from "../agy/server.js";
import { TESTED_AGY_CLI_VERSION } from "../agy.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { openApiSpec } from "./swagger.js";
import { getPlaygroundHtml } from "./playground.js";

/**
 * Parse JSON body from an incoming request. Returns parsed object or null on failure.
 */
function parseBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const MAX = 20 * 1024 * 1024; // 20MB

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      } catch {
        resolve(null);
      }
    });

    req.on("error", () => resolve(null));
  });
}

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  if (!res.headersSent) {
    res.writeHead(status, { "Content-Type": "application/json" });
  }
  res.end(JSON.stringify(body));
}

function setCors(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Session-Id");
}

/** The POST routes that start the claude CLI. While the Claude account is at
 *  its usage limit (quota.ts), they are answered at once with HTTP 429. */
const INFERENCE_PATHS = new Set(["/v1/chat/completions", "/api/run", "/api/stream", "/api/chat", "/api/generate"]);

/** HTTP 429 for a request that arrives while the Claude account is at its
 *  usage limit. Retry-After gives the seconds until the limit lifts. */
function sendUsageLimitError(
  res: ServerResponse,
  format: "openai" | "native",
  limit: UsageLimit,
  engine: "claude" | "agy" = "claude",
): void {
  const message = engine === "agy"
    ? `Antigravity usage limit reached (${limit.type}); resets at ${new Date(limit.until).toISOString()}.`
    : `Claude usage limit reached (${limit.type}); resets at ${new Date(limit.until).toISOString()}.`;
  res.writeHead(429, { "Content-Type": "application/json", "Retry-After": String(limit.retryAfterS) });
  res.end(JSON.stringify(format === "openai"
    ? { error: { message, type: "rate_limit_error", code: 429 } }
    : { error: message }
  ));
}

export interface ApiServerOptions {
  port?: number;
  /** Interface to listen on, e.g. "127.0.0.1". Default: all interfaces. */
  host?: string;
  workingDir?: string;
  maxConcurrent?: number;
  maxQueueSize?: number;
  queueTimeoutMs?: number;
  requestsPerMinute?: number;
  requestTimeoutMs?: number;
  streamTimeoutMs?: number;
  /** Stop a Claude run after this long with no CLI output, in ms. */
  idleTimeoutMs?: number;
  /** Check the claude CLI before listening (verifyClaudeCLI in engine.ts) and
   *  refuse to start if the check fails. Default true. */
  verifyCli?: boolean;
  /** Streamed requests with client tools give the model those tools natively
   *  (native-tools.ts). Default false. With verifyCli, the server also checks
   *  this mode's isolation before listening and refuses to start if it fails. */
  nativeTools?: boolean;
  /** Inference engine: "claude" (default) or "agy". */
  engine?: string;
  /** Key the rate limiter on the proxy-forwarded client address. Default false. */
  trustProxy?: boolean;
}

export interface ApiServerHandle {
  server: Server;
  wss: WebSocketServer;
  port: number;
  close(): void;
  shutdown(timeoutMs?: number): Promise<void>;
}

/** Default working directory when no --dir is supplied. A dedicated, empty
 *  folder keeps the agent's cwd free of project files, so the model reasons
 *  over only what the request carries. */
export const SCRATCH_DIR = join(tmpdir(), "otterly-scratch");

/** Resolve the working directory, creating it on demand. Falls back to the
 *  scratch dir when none is given. Never throws: an uncreatable explicit path
 *  (e.g. a test placeholder) warns and proceeds rather than failing startup. */
function resolveWorkingDir(requested?: string): string {
  const dir = requested ?? SCRATCH_DIR;
  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    } else if (!statSync(dir).isDirectory()) {
      console.warn(`  ⚠ Working directory path is not a directory: ${dir}`);
    }
  } catch (err) {
    console.warn(
      `  ⚠ Working directory ${dir} does not exist and could not be created: ` +
      `${err instanceof Error ? err.message : String(err)}`
    );
  }
  return dir;
}

/** Number of Claude-engine servers currently listening in this process. */
let claudeListeners = 0;

/** The api_key query parameter of a WebSocket upgrade request, or null when
 *  absent or the URL cannot be parsed. */
function wsQueryKey(req: IncomingMessage): string | null {
  try {
    return new URL(req.url || "/", "http://localhost").searchParams.get("api_key");
  } catch {
    return null;
  }
}

export async function startApiServer(opts: ApiServerOptions = {}): Promise<ApiServerHandle> {
  const engine = opts.engine ?? "claude";
  if (engine !== "claude" && engine !== "agy") {
    throw new Error(`Unknown engine "${engine}" (OTTERLY_ENGINE). Use "claude" or "agy".`);
  }
  if (engine === "claude" && getAgyQueryFn()) {
    throw new Error(`An agy engine is already active in this process; it cannot start a Claude server (OTTERLY_ENGINE).`);
  }
  const port = opts.port ?? 11435;
  // The port the server is actually listening on (differs from `port` when 0 is requested).
  let servedPort = port;
  const workingDir = resolveWorkingDir(opts.workingDir);

  const apiKey = process.env.OTTERLY_API_KEY || null;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const streamTimeoutMs = opts.streamTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  setIdleTimeoutMs(idleTimeoutMs);

  // Refuse to serve through a claude CLI that is missing, rejects Otterly's
  // flags, or still offers tools or MCP servers with them.
  let cliLine = "not checked (verifyCli: false)";
  let cliWarning = "";
  const agy = engine === "agy" ? await prepareAgyEngine(opts.verifyCli !== false) : null;
  if (agy?.cli && opts.verifyCli !== false) {
    await verifyAgyCLI(agy, workingDir);
    const { version: versionText, path: cliPath } = agy.cli;
    const version = cliSemver(versionText);
    cliLine = `${versionText} at ${cliPath} · isolation verified`;
    if (version !== TESTED_AGY_CLI_VERSION) {
      cliWarning = `agy ${version || versionText} has not been tested with this build (tested: ${TESTED_AGY_CLI_VERSION}). Run the CLI suite: pnpm exec vitest run --config vitest.agy.config.ts`;
    }
  }
  // The quota tracker for this server's engine.
  const activeQuota = agy?.tracker ?? quota;
  if (engine === "claude" && opts.verifyCli !== false) {
    const check = await verifyClaudeCLI();
    if (!check.ok || !check.cli) {
      throw new Error(check.problem || "The claude CLI check failed.");
    }
    const version = cliSemver(check.cli.version);
    cliLine = `${check.cli.version} at ${check.cli.path} · isolation verified (no tools, no MCP servers)`;
    if (version !== TESTED_CLAUDE_CLI_VERSION) {
      cliWarning = `claude ${version || check.cli.version} has not been tested with this build (tested: ${TESTED_CLAUDE_CLI_VERSION}). Run the CLI suite: pnpm exec vitest run --config vitest.cli.config.ts`;
    }
  }
  // In native client-tool mode, also check that the CLI offers only the
  // placeholder server's tools and that no call reaches it.
  let clientToolsLine = opts.nativeTools ? "native (not checked)" : "text instruction";
  if (opts.nativeTools && opts.verifyCli !== false) {
    const native = agy ? await verifyAgyNativeClientTools(agy, workingDir) : await verifyNativeClientTools(workingDir);
    if (!native.ok) {
      throw new Error(native.problem || "The native client-tool check failed.");
    }
    clientToolsLine = "native (isolation verified)";
  }
  // The awaits above can overlap another server's start, so recheck the mixed-engine guard.
  if (engine === "agy" && claudeListeners > 0) {
    throw new Error(`A Claude server is already listening in this process; it cannot start an agy server (OTTERLY_ENGINE).`);
  }
  if (engine === "claude" && getAgyQueryFn()) {
    throw new Error(`An agy engine is already active in this process; it cannot start a Claude server (OTTERLY_ENGINE).`);
  }
  // Make the agy engine the active one for this process; undone on close or a listen error.
  const deactivateAgy = agy ? activateAgyEngine(agy) : undefined;
  startTraceRetention();

  const ctx: ServerContext = { workingDir, apiKey, nativeTools: opts.nativeTools === true };
  const queue = new RequestQueue({
    maxConcurrent: opts.maxConcurrent,
    maxQueueSize: opts.maxQueueSize,
    queueTimeoutMs: opts.queueTimeoutMs,
  });
  const rateLimiter = new RateLimiter({ requestsPerMinute: opts.requestsPerMinute, trustProxy: opts.trustProxy });
  const circuitBreaker = new CircuitBreaker();

  // Track in-flight requests for graceful shutdown
  let inFlight = 0;
  let shuttingDown = false;
  let drainResolve: (() => void) | null = null;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const requestId = generateRequestId();
    const startTime = Date.now();
    res.setHeader("X-Request-Id", requestId);
    setCors(res);

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const path = url.pathname;

    // Log request start for POST requests
    if (req.method === "POST") {
      logRequest(requestId, req.method, path);
    }

    // Preflight
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Reject new requests during shutdown
    if (shuttingDown && req.method === "POST") {
      jsonResponse(res, 503, { error: "Server is shutting down" });
      return;
    }

    // GET /api/status — no auth, no rate limit, no queue
    if (req.method === "GET" && path === "/api/status") {
      handleStatus(req, res, queue, circuitBreaker);
      return;
    }

    // GET /api/metrics — dashboard data
    if (req.method === "GET" && path === "/api/metrics") {
      jsonResponse(res, 200, {
        version: PKG_VERSION,
        ...metrics.snapshot(),
      });
      return;
    }

    // GET /api/quota — usage of the Claude subscription (quota.ts). It names
    // the account, so it needs the API key when one is set.
    if (req.method === "GET" && path === "/api/quota") {
      if (!checkAuth(req, ctx)) {
        sendAuthError(res, "native");
        return;
      }
      jsonResponse(res, 200, await activeQuota.snapshot({ refresh: url.searchParams.get("refresh") === "1", cwd: ctx.workingDir }));
      return;
    }

    // GET /swagger.json — OpenAPI spec, no auth
    if (req.method === "GET" && path === "/swagger.json") {
      jsonResponse(res, 200, openApiSpec);
      return;
    }

    // ── Discovery endpoints (no auth, no Claude spawn) ──
    // OpenAI clients call /v1/models on startup; Ollama clients poll /api/tags.

    if (req.method === "GET" && path === "/v1/models") {
      jsonResponse(res, 200, buildModelsList());
      return;
    }
    if (req.method === "GET" && path === "/api/tags") {
      jsonResponse(res, 200, buildOllamaTags());
      return;
    }
    if (req.method === "GET" && path === "/api/version") {
      jsonResponse(res, 200, { version: OLLAMA_COMPAT_VERSION });
      return;
    }
    if (req.method === "GET" && path === "/api/ps") {
      jsonResponse(res, 200, { models: [] });
      return;
    }

    // Ollama metadata POSTs — no Claude spawn, so answered before the
    // auth/rate-limit/queue pipeline. /api/show and /api/pull are pure model
    // discovery (Ollama has no auth on these).
    if (req.method === "POST" && (path === "/api/show" || path === "/api/pull")) {
      const metaBody = await parseBody(req) ?? {};
      if (path === "/api/show") {
        handleOllamaShow(metaBody, res);
      } else {
        await handleOllamaPull(metaBody, res);
      }
      return;
    }

    // GET /playground and /dashboard — both served by the same UI shell
    if (req.method === "GET" && (path === "/playground" || path === "/dashboard")) {
      const html = getPlaygroundHtml(servedPort, PKG_VERSION);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // GET / — server info
    if (req.method === "GET" && path === "/") {
      jsonResponse(res, 200, { name: "otterly", version: PKG_VERSION, playground: "/playground", dashboard: "/dashboard" });
      return;
    }

    // ── POST routes: auth → rate limit → circuit breaker → queue ──

    if (req.method !== "POST") {
      jsonResponse(res, 404, { error: "Not found" });
      return;
    }

    const isOpenai = path === "/v1/chat/completions";
    const format = isOpenai ? "openai" : "native" as const;

    // Auth
    if (!checkAuth(req, ctx)) {
      sendAuthError(res, format);
      logResponse(requestId, req.method!, path, 401, Date.now() - startTime);
      return;
    }

    // Usage limit: the Claude account is at its limit, so a CLI run would fail
    // the same way. Answered before the rate limiter, the circuit breaker and
    // the queue, without starting the CLI, and not counted as a
    // circuit-breaker failure.
    const usageLimit = INFERENCE_PATHS.has(path) ? await activeQuota.refreshLimit(ctx.workingDir) : null;
    if (usageLimit && !usageLimit.modelFamily) {
      sendUsageLimitError(res, format, usageLimit, engine);
      logResponse(requestId, req.method!, path, 429, Date.now() - startTime);
      return;
    }

    // Rate limit
    if (!rateLimiter.allow(rateLimiter.keyFor(req))) {
      sendRateLimitError(res, format);
      logResponse(requestId, req.method!, path, 429, Date.now() - startTime);
      return;
    }

    // Circuit breaker
    if (!circuitBreaker.canProceed()) {
      const status = 503;
      jsonResponse(res, status, isOpenai
        ? { error: { message: "Service temporarily unavailable", type: "server_error", code: status } }
        : { error: "Service temporarily unavailable" }
      );
      logResponse(requestId, req.method!, path, status, Date.now() - startTime);
      return;
    }

    // Parse body
    const parsed = req as ParsedRequest;
    parsed.body = await parseBody(req) ?? undefined;
    if (parsed.body === undefined) {
      const status = 400;
      jsonResponse(res, status, isOpenai
        ? { error: { message: "Invalid JSON body", type: "invalid_request_error" } }
        : { error: "Invalid JSON body" }
      );
      logResponse(requestId, req.method!, path, status, Date.now() - startTime);
      return;
    }

    if (usageLimit?.modelFamily === "fable") {
      const native = path === "/api/run" || path === "/api/stream";
      const model = native ? (parsed.body.options as Record<string, unknown> | undefined)?.model : parsed.body.model;
      if (isFableModel(model)) {
        sendUsageLimitError(res, format, usageLimit);
        logResponse(requestId, req.method!, path, 429, Date.now() - startTime);
        return;
      }
    }

    // Attach requestId and timing context for route handlers
    parsed.requestId = requestId;
    parsed.startTime = startTime;
    // The attempt ledger (retry-notice.ts) knows a chat completion by its fingerprint.
    if (isOpenai) parsed.fingerprint = requestFingerprint(parsed.body);

    // Determine if streaming (affects timeout). Ollama defaults stream to true.
    const isOllamaInfer = path === "/api/chat" || path === "/api/generate";
    const isStream = path === "/api/stream"
      || (isOpenai && parsed.body?.stream === true)
      || (isOllamaInfer && parsed.body?.stream !== false);
    const timeoutMs = isStream ? streamTimeoutMs : requestTimeoutMs;

    // Queue + execute with timeout
    try {
      await queue.run(async () => {
        inFlight++;
        try {
          await withTimeout(timeoutMs, parsed, async () => {
            if (isOpenai) {
              await handleChatCompletions(parsed, res, ctx, circuitBreaker);
            } else if (path === "/api/run") {
              await handleRun(parsed, res, ctx, circuitBreaker);
            } else if (path === "/api/stream") {
              await handleStream(parsed, res, ctx, circuitBreaker);
            } else if (path === "/api/chat") {
              await handleOllamaChat(parsed, res, ctx, circuitBreaker);
            } else if (path === "/api/generate") {
              await handleOllamaGenerate(parsed, res, ctx, circuitBreaker);
            } else {
              jsonResponse(res, 404, { error: "Not found" });
            }
          });
        } finally {
          inFlight--;
          const timedOut = parsed.timeoutSignal?.aborted === true;
          if (!res.writableEnded && !res.destroyed) {
            log("error", { requestId, message: "response_unsettled", timedOut, headersSent: res.headersSent });
          }
          const outcome = settleResponse(res, timedOut, isOpenai, isOpenai && isStream);
          // A client that hung up never received a status; 499 says so.
          // A timed-out non-OpenAI inference run is logged as 504 even after streaming began with 200.
          const endStatus = outcome === "client_disconnected" ? 499
            : outcome === "dropped_for_retry" ? 502
            : outcome === "timeout" && timedOut && !isOpenai && INFERENCE_PATHS.has(path) ? 504
            : res.statusCode || 200;
          logResponse(requestId, req.method!, path, endStatus, Date.now() - startTime, outcome);
          // Count a failed attempt of this request, or clear its record after a success.
          if (parsed.fingerprint) settleAttempt(parsed.fingerprint, res, outcome);
          if (inFlight === 0 && drainResolve) drainResolve();
        }
      });
    } catch (err) {
      if (err instanceof QueueFullError) {
        jsonResponse(res, 429, isOpenai
          ? { error: { message: err.message, type: "rate_limit_error", code: 429 } }
          : { error: err.message }
        );
        logResponse(requestId, req.method!, path, 429, Date.now() - startTime);
      } else if (err instanceof QueueTimeoutError) {
        jsonResponse(res, 408, isOpenai
          ? { error: { message: err.message, type: "timeout_error", code: 408 } }
          : { error: err.message }
        );
        logResponse(requestId, req.method!, path, 408, Date.now() - startTime);
      } else if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : String(err);
        logError(requestId, msg);
        jsonResponse(res, 500, isOpenai
          ? { error: { message: "Internal server error", type: "server_error", code: 500 } }
          : { error: "Internal server error" }
        );
      }
    }
  });

  // Node built-in timeouts (safety net)
  server.requestTimeout = 15 * 60 * 1000;   // 15 min absolute max
  server.headersTimeout = 30 * 1000;          // 30s to receive headers

  // WebSocket on /ws path
  // verifyClient runs before the handshake; returning false answers 401.
  const wss = new WebSocketServer({
    server,
    path: "/ws",
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      checkAuth(req, ctx, ctx.apiKey ? wsQueryKey(req) : null),
  });
  attachWsHandler(wss, { workingDir });

  // Whether this server holds a Claude listener reservation (see claudeListeners).
  let claudeReserved = false;
  /** Give back this server's Claude listener reservation, at most once. */
  function releaseClaude(): void {
    if (!claudeReserved) return;
    claudeReserved = false;
    claudeListeners--;
  }

  async function shutdown(timeoutMs = 10_000): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\nShutting down gracefully...");

    // Stop accepting new connections
    server.close();
    wss.close();

    // Wait for in-flight to drain or timeout
    if (inFlight > 0) {
      console.log(`Waiting for ${inFlight} in-flight request(s)...`);
      await Promise.race([
        new Promise<void>((resolve) => { drainResolve = resolve; }),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }

    // Clean up
    deactivateAgy?.();
    rateLimiter.destroy();
    apiSessions.destroy();
    releaseClaude();
    console.log("Shutdown complete.");
  }

  return new Promise((resolve, reject) => {
    let listening = false;
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (!listening) {
        releaseClaude();
        deactivateAgy?.();
      }
      if (err.code === "EADDRINUSE") {
        console.error(`Port ${port} is in use. Try a different port with -p <port>.`);
      }
      reject(err);
    });
    // Any close of the server, including a bare server.close(), releases the reservation.
    server.once("close", releaseClaude);

    // Reserve the Claude listener slot before listen so a second start sees it at once.
    if (engine === "claude") {
      claudeListeners++;
      claudeReserved = true;
    }

    const onListening = () => {
      listening = true;
      // Report the real bound port (matters when port 0 was requested).
      const addr = server.address();
      if (addr && typeof addr === "object") servedPort = addr.port;
      const port = servedPort;
      console.log(`\n  otterly serve — local inference server`);
      console.log(`  ──────────────────────────────────────`);
      console.log(`  OpenAI compat : http://localhost:${port}/v1/chat/completions`);
      console.log(`  OpenAI models : http://localhost:${port}/v1/models`);
      console.log(`  Ollama API    : http://localhost:${port}/api/chat · /api/generate · /api/tags`);
      console.log(`  Native API    : http://localhost:${port}/api/run`);
      console.log(`  Streaming     : http://localhost:${port}/api/stream`);
      console.log(`  WebSocket     : ws://localhost:${port}/ws`);
      console.log(`  Health        : http://localhost:${port}/api/status`);
      console.log(`  Playground    : http://localhost:${port}/playground`);
      console.log(`  Dashboard     : http://localhost:${port}/dashboard`);
      console.log(`  Working dir   : ${workingDir}${agy ? " (usage command only; inference runs in a fresh temporary directory)" : ""}`);
      console.log(`  Interface     : ${opts.host ?? "all interfaces"}`);
      console.log(`  Timeouts      : ${Math.round(requestTimeoutMs / 1000)} s request · ${Math.round(streamTimeoutMs / 1000)} s stream · ${Math.round(idleTimeoutMs / 1000)} s idle`);
      if (agy) {
        console.log(`  Engine        : agy`);
        console.log(`  Antigravity CLI : ${cliLine}`);
      } else {
        console.log(`  Claude CLI    : ${cliLine}`);
      }
      console.log(`  Client tools  : ${clientToolsLine}`);
      if (cliWarning) console.log(`  ⚠ ${cliWarning}`);
      if (apiKey) {
        console.log(`  Auth          : API key required (OTTERLY_API_KEY)`);
      } else {
        console.log(`  Auth          : none (set OTTERLY_API_KEY to enable)`);
      }
      console.log();

      resolve({
        server,
        wss,
        port: servedPort,
        close() {
          deactivateAgy?.();
          rateLimiter.destroy();
          apiSessions.destroy();
          wss.close();
          server.close();
          releaseClaude();
        },
        shutdown,
      });
    };

    try {
      server.listen({ port, host: opts.host }, onListening);
    } catch (err) {
      releaseClaude();
      deactivateAgy?.();
      reject(err);
    }
  });
}

/** Run a handler with an execution timeout. Aborts via the request's AbortController pattern. */
async function withTimeout(
  timeoutMs: number,
  req: ParsedRequest,
  fn: () => Promise<void>
): Promise<void> {
  // Attach a timeout abort controller that route handlers can pick up
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(
    new AgentError("TIMEOUT", `No response from the model within ${Math.round(timeoutMs / 1000)} s.`),
  ), timeoutMs);
  req.timeoutSignal = timeoutController.signal;
  req.timeoutMs = timeoutMs;

  try {
    await fn();
  } finally {
    clearTimeout(timer);
  }
}
