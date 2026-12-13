// Request deadlines and maxTurns on the native, Ollama chat and WebSocket
// routes. A fake QueryFn stands in for the claude CLI; nothing is spawned.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "http";
import WebSocket from "ws";
import { setQueryFnForTests, buildCLICommand, type QueryFn } from "../../src/engine.js";
import { Session } from "../../src/session.js";
import { metrics } from "../../src/server/metrics.js";
import { CircuitBreaker } from "../../src/server/circuit-breaker.js";
import { startApiServer, type ApiServerHandle } from "../../src/server/index.js";

// Distinct deadlines, so a forwarded timeoutMs shows which one it came from.
const REQUEST_TIMEOUT_MS = 611;
const STREAM_TIMEOUT_MS = 733;
/** Longest the fake waits for an abort before giving up, so nothing hangs. */
const FAKE_FALLBACK_MS = 5000;

type Mode = "ok" | "slow" | "hang-quiet" | "hang-throw";
let mode: Mode = "ok";
const seen: Array<Record<string, unknown>> = [];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolves when `signal` aborts (at once if it already has), or after a finite fallback. */
function waitAbort(signal: AbortSignal, fallbackMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, fallbackMs);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

const initLine = { type: "system", subtype: "init", session_id: "sess-1", model: "m", cwd: "/tmp", tools: [] };
const partialLine = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const resultLine = {
  type: "result", subtype: "success", is_error: false, result: "final answer",
  total_cost_usd: 0, duration_ms: 1, session_id: "sess-1", usage: { input_tokens: 1, output_tokens: 1 },
};

const fakeQuery: QueryFn = ({ options }) => {
  seen.push(options);
  return {
    async *[Symbol.asyncIterator]() {
      const signal = (options.abortController as AbortController).signal;
      if (mode === "ok") {
        yield initLine; yield partialLine("hello"); yield resultLine;
        return;
      }
      if (mode === "slow") {
        yield initLine;
        for (let i = 0; i < 3; i++) { await sleep(150); yield partialLine(`chunk${i} `); }
        yield resultLine;
        return;
      }
      // Hang modes: a partial reply, then silence until aborted.
      yield initLine;
      yield partialLine("partial");
      await waitAbort(signal, FAKE_FALLBACK_MS);
      if (mode === "hang-throw") {
        const e = new Error("aborted");
        e.name = "AbortError";
        throw e;
      }
      // hang-quiet: end without a result and without an error.
    },
  };
};

interface Reply { status: number; raw: string }

function post(base: string, path: string, body: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), {
      method: "POST", agent: false, headers: { "Content-Type": "application/json" }, timeout: 10_000,
    }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c) => parts.push(c));
      res.on("error", () => { /* surfaces as a short body */ });
      res.on("end", () => resolve({ status: res.statusCode!, raw: Buffer.concat(parts).toString() }));
    });
    req.on("timeout", () => req.destroy(new Error("client timeout")));
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const lines = (raw: string): any[] => raw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
const isErrorLine = (l: any) => l.type === "error" || typeof l.error === "string" || (l.error && typeof l.error === "object");
const isDoneLine = (l: any) => l.done === true || l.type === "result";

let server: ApiServerHandle;
let base: string;
let wsPort: number;
const recordSpy = vi.spyOn(metrics, "record");
const successSpy = vi.spyOn(CircuitBreaker.prototype, "onSuccess");
const failureSpy = vi.spyOn(CircuitBreaker.prototype, "onFailure");

beforeAll(async () => {
  server = await startApiServer({
    port: 0, workingDir: "/tmp", verifyCli: false,
    requestTimeoutMs: REQUEST_TIMEOUT_MS, streamTimeoutMs: STREAM_TIMEOUT_MS,
    idleTimeoutMs: 90_000, requestsPerMinute: 100_000,
  });
  wsPort = (server.server.address() as { port: number }).port;
  base = `http://127.0.0.1:${wsPort}`;
});

afterAll(() => {
  server.close();
  setQueryFnForTests(null);
  recordSpy.mockRestore();
  successSpy.mockRestore();
  failureSpy.mockRestore();
});

beforeEach(() => {
  seen.length = 0;
  mode = "ok";
  setQueryFnForTests(fakeQuery);
  recordSpy.mockClear();
  successSpy.mockClear();
  failureSpy.mockClear();
});

const chatBody = (stream: boolean) => ({ model: "claude-test", stream, messages: [{ role: "user", content: "hi" }] });
const settle = () => sleep(150);

describe("buffered deadlines answer 504 JSON", () => {
  const routes: Array<[string, string, () => unknown]> = [
    ["/api/chat (stream false)", "/api/chat", () => chatBody(false)],
    ["/api/run", "/api/run", () => ({ prompt: "hi" })],
  ];
  const modes: Mode[] = ["hang-quiet", "hang-throw"];

  for (const [label, path, mk] of routes) {
    for (const m of modes) {
      it(`${label}, fake ${m}`, async () => {
        mode = m;
        const r = await post(base, path, mk());
        expect(r.status).toBe(504);
        const parsed = JSON.parse(r.raw);
        expect(parsed.error).toBeTruthy();
        await settle();
        expect(successSpy).not.toHaveBeenCalled();
        expect(recordSpy.mock.calls.some((c) => (c[0] as any).status === 200)).toBe(false);
      }, 15_000);
    }
  }
});

describe("streamed deadlines end with one error line", () => {
  const routes: Array<[string, string, () => unknown, string]> = [
    ["/api/chat (stream true)", "/api/chat", () => chatBody(true), "chat"],
    ["/api/stream", "/api/stream", () => ({ prompt: "hi" }), "stream"],
  ];
  const modes: Mode[] = ["hang-quiet", "hang-throw"];

  for (const [label, path, mk, endpoint] of routes) {
    for (const m of modes) {
      it(`${label}, fake ${m}`, async () => {
        mode = m;
        const r = await post(base, path, mk());
        const parsedLines = lines(r.raw);
        expect(parsedLines.length).toBeGreaterThan(0);
        const errors = parsedLines.filter(isErrorLine);
        expect(errors).toHaveLength(1);
        expect(isErrorLine(parsedLines[parsedLines.length - 1])).toBe(true);
        expect(parsedLines.some(isDoneLine)).toBe(false);

        await vi.waitFor(() => {
          expect(recordSpy.mock.calls.some((c) => (c[0] as any).endpoint === endpoint && (c[0] as any).status === 504)).toBe(true);
        });
        expect(recordSpy.mock.calls.some((c) => (c[0] as any).endpoint === endpoint && (c[0] as any).status === 200)).toBe(false);
        await settle();
        expect(successSpy).not.toHaveBeenCalled();
        expect(failureSpy).not.toHaveBeenCalled();
      }, 15_000);
    }
  }
});

describe("the deadline is forwarded to the engine", () => {
  it("/api/run forwards the request timeout", async () => {
    const r = await post(base, "/api/run", { prompt: "hi" });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(REQUEST_TIMEOUT_MS);
  });
  it("/api/stream forwards the stream timeout", async () => {
    await post(base, "/api/stream", { prompt: "hi" });
    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(STREAM_TIMEOUT_MS);
  });
  it("/api/chat (stream false) forwards the request timeout", async () => {
    await post(base, "/api/chat", chatBody(false));
    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(REQUEST_TIMEOUT_MS);
  });
  it("/api/chat (stream true) forwards the stream timeout", async () => {
    await post(base, "/api/chat", chatBody(true));
    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(STREAM_TIMEOUT_MS);
  });
});

describe("a stream that keeps producing output is not dropped", () => {
  it("/api/stream with spaced chunks completes with a result and no error", async () => {
    mode = "slow";
    const r = await post(base, "/api/stream", { prompt: "hi" });
    expect(r.status).toBe(200);
    const parsedLines = lines(r.raw);
    expect(parsedLines.some((l) => l.type === "result")).toBe(true);
    expect(parsedLines.some(isErrorLine)).toBe(false);
    await vi.waitFor(() => {
      expect(recordSpy.mock.calls.some((c) => (c[0] as any).endpoint === "stream" && (c[0] as any).status === 200)).toBe(true);
    });
  }, 15_000);

  it("/api/chat (stream true) with spaced chunks completes with done and no error", async () => {
    mode = "slow";
    const r = await post(base, "/api/chat", chatBody(true));
    expect(r.status).toBe(200);
    const parsedLines = lines(r.raw);
    expect(parsedLines.some((l) => l.done === true)).toBe(true);
    expect(parsedLines.some(isErrorLine)).toBe(false);
  }, 15_000);
});

describe("maxTurns on /api/run and /api/stream", () => {
  const invalid: unknown[] = [0, -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1];

  for (const path of ["/api/run", "/api/stream"]) {
    it.each(invalid.map((v) => [String(v), v]))(`${path} rejects maxTurns %s with 400 before the engine starts`, async (_label, value) => {
      const r = await post(base, path, { prompt: "hi", options: { maxTurns: value } });
      expect(r.status).toBe(400);
      const parsed = JSON.parse(r.raw);
      expect(typeof parsed.error).toBe("string");
      expect(seen).toHaveLength(0);
    });
  }

  it("/api/run forwards a valid maxTurns", async () => {
    const r = await post(base, "/api/run", { prompt: "hi", options: { maxTurns: 3 } });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].maxTurns).toBe(3);
  });

  it("/api/stream forwards a valid maxTurns", async () => {
    const r = await post(base, "/api/stream", { prompt: "hi", options: { maxTurns: 3 } });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].maxTurns).toBe(3);
  });
});

/** Sends one chat message over /ws and collects packets until "ready" (or a cap). */
function wsChat(msg: unknown): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const packets: any[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      resolve(packets);
    };
    const timer = setTimeout(finish, 4000);
    ws.on("open", () => ws.send(JSON.stringify(msg)));
    ws.on("message", (data) => {
      const p = JSON.parse(data.toString());
      packets.push(p);
      if (p.kind === "status" && p.status === "ready") finish();
    });
    ws.on("error", (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

describe("WebSocket chat options", () => {
  it("forwards a valid maxTurns and the model to the session", async () => {
    const packets = await wsChat({ type: "chat", text: "hi", options: { maxTurns: 4, model: "m-ws" } });
    expect(packets.some((p) => p.kind === "error")).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0].maxTurns).toBe(4);
    expect(seen[0].model).toBe("m-ws");
  }, 15_000);

  it.each([0, -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1].map((v) => [String(v), v]))(
    "answers an error packet for invalid maxTurns %s and starts nothing",
    async (_label, value) => {
      const packets = await wsChat({ type: "chat", text: "hi", options: { maxTurns: value } });
      const err = packets.find((p) => p.kind === "error");
      expect(err).toBeDefined();
      expect(typeof err.message).toBe("string");
      expect(seen).toHaveLength(0);
    },
    15_000,
  );
});

describe("Session maxTurns", () => {
  /** A query function that builds the CLI argv from the options, as the real one does. */
  const argvs: string[][] = [];
  const buildingQuery: QueryFn = ({ options }) => {
    argvs.push(buildCLICommand("claude-fake", options));
    return { async *[Symbol.asyncIterator]() { /* no output */ } };
  };

  it.each([0, -1, 1.5])("rejects maxTurns %s, at construction or when the CLI command is built", async (value) => {
    let rejected = false;
    try {
      const session = new Session(buildingQuery, { maxTurns: value });
      try { await session.send("hi"); } finally { session.close(); }
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
  });

  it("accepts a valid maxTurns and passes --max-turns to the CLI command", async () => {
    argvs.length = 0;
    const session = new Session(buildingQuery, { maxTurns: 2 });
    try { await session.send("hi"); } finally { session.close(); }
    expect(argvs).toHaveLength(1);
    const i = argvs[0].indexOf("--max-turns");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(argvs[0][i + 1]).toBe("2");
  });
});
