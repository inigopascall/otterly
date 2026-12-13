import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { request } from "http";
import type { ApiServerHandle, ApiServerOptions } from "../src/server/index.js";

// Three live native client-tool round trips against the installed claude CLI.
// Each test starts its own ephemeral server and makes exactly one paid request
// (plus at most one retry, and only when the response stream was cut mid-way).

const HTTP_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 420_000;
const TRACE_FILE = "cli-stdout.live.ndjson";

let traceParent = "";
let traceRoot = "";
let startApiServer: (opts?: ApiServerOptions) => Promise<ApiServerHandle>;

beforeAll(async () => {
  traceParent = mkdtempSync(join(tmpdir(), "otterly-live-native-"));
  traceRoot = join(traceParent, "traces");
  // The trace module reads this variable when it is first imported.
  vi.stubEnv("OTTERLY_TRACE_DIR", traceRoot);
  ({ startApiServer } = await import("../src/server/index.js"));
});

afterAll(() => {
  vi.unstubAllEnvs();
  if (traceParent) rmSync(traceParent, { recursive: true, force: true });
});

/** Tool definitions in OpenAI format: each takes one required string `city`. */
function cityTool(name: string, description: string) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: { city: { type: "string", description: "City name" } },
        required: ["city"],
      },
    },
  };
}
const WEATHER_TOOL = cityTool("get_weather", "Get the current weather for a city.");
const TIME_TOOL = cityTool("get_time", "Get the current local time for a city.");

/** Request body shared by all tests; tool_choice is deliberately omitted. */
function buildBody(messages: unknown[], tools: unknown[]): string {
  return JSON.stringify({
    model: "haiku",
    stream: true,
    reasoning_effort: "low",
    messages,
    tools,
  });
}

interface ToolCallAcc { name: string; args: string }

interface Attempt {
  status: number;
  requestId: string;
  complete: boolean;
  /** True only when the response was cut short by a reset or premature close. */
  dropped: boolean;
  errorCode: string;
  raw: string;
}

/** One POST of `body` to the chat completions route; never rejects. */
function postOnce(port: number, body: string): Promise<Attempt> {
  return new Promise((resolve) => {
    const out: Attempt = { status: 0, requestId: "", complete: false, dropped: false, errorCode: "", raw: "" };
    let timedOut = false;
    let settled = false;
    let gotResponse = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        method: "POST",
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        },
      },
      (res) => {
        gotResponse = true;
        out.status = res.statusCode ?? 0;
        out.requestId = String(res.headers["x-request-id"] ?? "");
        res.setEncoding("utf8");
        res.on("data", (c: string) => { out.raw += c; });
        res.on("error", (err: NodeJS.ErrnoException) => { out.errorCode = err.code ?? err.message; });
        res.on("close", () => {
          out.complete = res.complete;
          if (!res.complete && !timedOut) out.dropped = true;
          finish();
        });
      },
    );
    // Client-side timer: its own failure is never retried.
    const timer = setTimeout(() => {
      timedOut = true;
      out.errorCode = "CLIENT_TIMEOUT";
      req.destroy(new Error("client timeout"));
      setTimeout(finish, 50);
    }, HTTP_TIMEOUT_MS);
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (!out.errorCode) out.errorCode = err.code ?? err.message;
      if (!timedOut && (err.code === "ECONNRESET" || err.code === "ERR_STREAM_PREMATURE_CLOSE")) {
        out.dropped = true;
      }
      if (!gotResponse) finish();
    });
    req.end(body);
  });
}

interface Parsed {
  sawDone: boolean;
  sseErrors: string[];
  finish: string | null;
  content: string;
  toolCalls: ToolCallAcc[];
}

/** Parse an OpenAI SSE stream into content, tool calls, finish reason and errors. */
function parseSse(raw: string): Parsed {
  const p: Parsed = { sawDone: false, sseErrors: [], finish: null, content: "", toolCalls: [] };
  const calls = new Map<number, ToolCallAcc>();
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { p.sawDone = true; continue; }
    let obj: any;
    try { obj = JSON.parse(data); } catch { continue; }
    if (obj?.error) { p.sseErrors.push(String(obj.error.message ?? obj.error)); continue; }
    const choice = obj?.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) p.finish = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string") p.content += delta.content;
    for (const tc of delta.tool_calls ?? []) {
      const idx = typeof tc.index === "number" ? tc.index : calls.size;
      const acc = calls.get(idx) ?? { name: "", args: "" };
      if (tc.function?.name) acc.name += tc.function.name;
      if (typeof tc.function?.arguments === "string") acc.args += tc.function.arguments;
      calls.set(idx, acc);
    }
  }
  p.toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return p;
}

interface TraceInfo {
  available: boolean;
  /** Non-whitespace Claude text before the first tool_use block; null if unknown. */
  textBefore: boolean | null;
  /** Non-whitespace Claude text between the first and second tool_use blocks; null if unknown. */
  textBetween: boolean | null;
  /** Names of tool_use blocks in raw order (empty string when a block has no name); null if unknown. */
  toolNames: string[] | null;
  toolBlocks: number | null;
  model: string | null;
}

const NO_TRACE: TraceInfo = { available: false, textBefore: null, textBetween: null, toolNames: null, toolBlocks: null, model: null };

/** Read only this request's cli-stdout trace and locate text relative to tool_use blocks. */
function analyseTrace(requestId: string): TraceInfo {
  try {
    if (!requestId || !existsSync(traceRoot)) return NO_TRACE;
    const dirName = readdirSync(traceRoot, { withFileTypes: true })
      .find((e) => e.isDirectory() && e.name.endsWith(`-${requestId}`))?.name;
    if (!dirName) return NO_TRACE;
    const file = join(traceRoot, dirName, TRACE_FILE);
    if (!existsSync(file)) return NO_TRACE;

    let model: string | null = null;
    let toolNames: string[] = [];
    let before = "";
    let between = "";
    const reset = () => { toolNames = []; before = ""; between = ""; };
    const addText = (t: string) => {
      if (toolNames.length === 0) before += t;
      else if (toolNames.length === 1) between += t;
    };
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj?.type === "system" && obj.subtype === "init" && typeof obj.model === "string" && /^[\w.:\-\[\]]{1,80}$/.test(obj.model)) {
        model = obj.model;
      }
      // A retried API call starts the message again; only the final attempt counts.
      if (obj?.type === "system" && obj.subtype === "api_retry") { reset(); continue; }
      const ev = obj?.type === "stream_event" ? obj.event : obj;
      if (!ev) continue;
      if (ev.type === "content_block_start") {
        const block = ev.content_block;
        if (block?.type === "tool_use") toolNames.push(typeof block.name === "string" ? block.name : "");
        else if (block?.type === "text" && typeof block.text === "string") addText(block.text);
      } else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
        addText(ev.delta.text);
      }
    }
    return {
      available: true,
      textBefore: toolNames.length >= 1 ? /\S/.test(before) : null,
      textBetween: toolNames.length >= 2 ? /\S/.test(between) : null,
      toolNames,
      toolBlocks: toolNames.length,
      model,
    };
  } catch {
    return NO_TRACE;
  }
}

interface AttemptResult { attempt: Attempt; sse: Parsed; trace: TraceInfo }

/** One POST with trace analysis and a structured log line; never retries. */
async function postAttempt(label: string, port: number, body: string, retries: number): Promise<AttemptResult> {
  const attempt = await postOnce(port, body);
  const trace = analyseTrace(attempt.requestId);
  console.log(
    `[native-round-trip] ${JSON.stringify({
      test: label,
      retries,
      status: attempt.status,
      complete: attempt.complete,
      dropped: attempt.dropped,
      errorCode: attempt.errorCode || null,
      textBefore: trace.textBefore ?? "unavailable",
      textBetween: trace.textBetween ?? "unavailable",
      toolBlocks: trace.toolBlocks,
      model: trace.model,
    })}`,
  );
  return { attempt, sse: parseSse(attempt.raw), trace };
}

/** POST with at most one retry, and only after a dropped (reset or cut) stream. */
async function postWithRetry(label: string, port: number, body: string): Promise<AttemptResult> {
  let r = await postAttempt(label, port, body, 0);
  if (r.attempt.dropped && (r.attempt.status === 0 || r.attempt.status === 200) && r.sse.sseErrors.length === 0) {
    r = await postAttempt(label, port, body, 1);
  }
  return r;
}

/** Start an ephemeral server in a fresh temp dir, run `fn`, and always clean up. */
async function withServer(fn: (port: number) => Promise<void>): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), "otterly-live-native-work-"));
  let handle: ApiServerHandle | undefined;
  try {
    handle = await startApiServer({
      host: "127.0.0.1",
      port: 0,
      nativeTools: true,
      verifyCli: true,
      workingDir: workDir,
    });
    await fn(handle.port);
  } finally {
    handle?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** Assertions shared by every test: a complete, error-free stream ending in [DONE]. */
function expectCleanStream(r: { attempt: Attempt; sse: Parsed }): void {
  expect(r.attempt.status).toBe(200);
  expect(r.attempt.dropped).toBe(false);
  expect(r.attempt.complete).toBe(true);
  expect(r.sse.sseErrors).toEqual([]);
  expect(r.sse.sawDone).toBe(true);
}

/** The streamed tool call names must equal the trace's tool_use names, minus one leading `mcp__c__`. */
function expectToolCallsMatchTrace(r: { sse: Parsed; trace: TraceInfo }): void {
  expect(r.trace.toolNames).not.toBeNull();
  const traceNames = (r.trace.toolNames ?? []).map((n) => (n.startsWith("mcp__c__") ? n.slice("mcp__c__".length) : n));
  expect(r.sse.toolCalls.map((c) => c.name)).toEqual(traceNames);
}

describe("native client-tool round trips against the installed claude CLI (live)", () => {
  it("emits a single get_weather tool call for Paris", async () => {
    await withServer(async (port) => {
      const body = buildBody(
        [{ role: "user", content: "Call the get_weather tool for Paris. Do not write any text." }],
        [WEATHER_TOOL],
      );
      const r = await postWithRetry("single-tool-call", port, body);
      expectCleanStream(r);
      expect(r.sse.finish).toBe("tool_calls");
      expect(r.sse.toolCalls).toHaveLength(1);
      expect(r.sse.toolCalls[0].name).toBe("get_weather");
      expectToolCallsMatchTrace(r);
      const args = JSON.parse(r.sse.toolCalls[0].args);
      expect(args).not.toBeNull();
      expect(typeof args).toBe("object");
      expect(Array.isArray(args)).toBe(false);
      expect(typeof args.city).toBe("string");
    });
  }, TEST_TIMEOUT_MS);

  it("emits both tool calls when text and calls are interleaved in one response", async () => {
    await withServer(async (port) => {
      const body = buildBody(
        [{
          role: "user",
          content:
            "Call get_weather for Paris and get_time for Tokyo. Make both calls in this same response, without waiting for either result. Before each call, write one short sentence saying what you are about to do.",
        }],
        [WEATHER_TOOL, TIME_TOOL],
      );
      // At most two samples; any stream or trace failure fails immediately without a retry.
      for (let i = 0; i < 2; i++) {
        const r = await postAttempt("interleaved-tool-calls", port, body, i);
        expectCleanStream(r);
        expect(r.sse.finish).toBe("tool_calls");
        expectToolCallsMatchTrace(r);
        // The route buffers tool chunks, so SSE order says nothing about where Claude put its text.
        const names = r.sse.toolCalls.map((c) => c.name).sort();
        if (names.includes("get_weather") && names.includes("get_time")) return;
      }
      throw new Error("Neither valid attempt produced both get_weather and get_time tool calls");
    });
  }, TEST_TIMEOUT_MS);

  it("answers from a tool result in a prior-turn history", async () => {
    await withServer(async (port) => {
      const body = buildBody(
        [
          { role: "user", content: "Call the get_weather tool for Paris. Do not write any text." },
          {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_weather",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Paris"}' },
            }],
          },
          { role: "tool", name: "get_weather", tool_call_id: "call_weather", content: '{"temp_c": 18}' },
          { role: "user", content: "Using the tool result above, tell me the temperature in Paris. Do not call any tool." },
        ],
        [WEATHER_TOOL],
      );
      const r = await postWithRetry("history-answer", port, body);
      expectCleanStream(r);
      expect(r.sse.finish).toBe("stop");
      expect(r.sse.content.trim().length).toBeGreaterThan(0);
    });
  }, TEST_TIMEOUT_MS);
});
