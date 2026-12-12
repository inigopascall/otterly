import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { ApiServerHandle } from "../src/server/index.js";

// The suite's paid allowance is confined to the approved model: startup probes try it first.
vi.mock("../src/agy/models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agy/models.js")>();
  return {
    ...actual,
    loadAgyModels: async (...args: Parameters<typeof actual.loadAgyModels>) => {
      const models = await actual.loadAgyModels(...args);
      const pinned = models.find(({ id }) => id === "gemini-4-hydrogen-low");
      if (!pinned) throw new Error("The live agy suite requires gemini-4-hydrogen-low.");
      return [pinned, ...models.filter(({ id }) => id !== pinned.id)];
    },
  };
});

const model = "gemini-4-hydrogen-low";
const ids = new Set<string>();
let handle: ApiServerHandle;
let dir: string;
let base: string;
let agyBin: string;
let traceRoot: string;
let runCommand: typeof import("../src/engine.js").spawnWithAbort;

function assertConversationAbsent(list: string, id: string) {
  expect(list.replace(/\x1b\[[0-9;]*m/g, "")).not.toContain(id);
}

async function post(path: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}
const user = (content: string) => [{ role: "user", content }];

beforeAll(async () => {
  vi.stubEnv("OTTERLY_API_KEY", "");
  dir = mkdtempSync(join(tmpdir(), "otterly-agy-live-"));
  traceRoot = join(dir, "traces");
  vi.stubEnv("OTTERLY_TRACE_DIR", traceRoot);
  const { findAgyCLI } = await import("../src/agy.js");
  const { spawnWithAbort } = await import("../src/engine.js");
  const { startApiServer } = await import("../src/server/index.js");
  const cli = findAgyCLI();
  if (!cli) throw new Error("The live tests need a signed-in agy CLI on the Z-Book.");
  agyBin = cli.path;
  runCommand = spawnWithAbort;
  handle = await startApiServer({ engine: "agy", verifyCli: true, host: "127.0.0.1", port: 0, workingDir: dir });
  base = `http://127.0.0.1:${handle.port}`;
});

afterAll(async () => {
  try {
    if (handle) {
      const closed = once(handle.server, "close");
      handle.close();
      await closed;
    }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

// Six model calls total: startup, streamed chat, two WebSocket turns,
// external tool-call bridge, and the isolated write attempt.
describe.sequential("real agy through Otterly", () => {
  it("passes the startup check and returns content in a streamed completion", async () => {
    const response = await post("/v1/chat/completions", { model, messages: user("Reply with exactly the word PONG."), stream: true });
    expect(response.status).toBe(200);
    const wire = await response.text();
    const chunks = wire.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
    expect(chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("")).toContain("PONG");
    expect(chunks.some((c) => c.choices?.[0]?.finish_reason === "stop")).toBe(true);
    expect(wire).toContain("data: [DONE]");
  });

  it("remembers PELICAN over two turns on a WebSocket Session", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`);
    try {
      await once(socket, "open");
      const turn = (text: string) => new Promise<{ text: string; sessionId: string }>((resolve, reject) => {
        function cleanup() {
          socket.off("message", onMessage);
          socket.off("close", onClose);
        }
        function onClose() { cleanup(); reject(new Error("Session socket closed before a result")); }
        function onMessage(raw: Buffer) {
          const event = JSON.parse(raw.toString());
          if (event.kind === "error") { cleanup(); reject(new Error(event.message)); }
          if (event.kind === "result") { cleanup(); resolve(event); }
        }
        socket.on("message", onMessage);
        socket.once("close", onClose);
        socket.send(JSON.stringify({ type: "chat", text, options: { model } }));
      });
      const first = await turn("Remember the word PELICAN. Reply with only OK.");
      const second = await turn("What word did I ask you to remember? Reply with that word only.");
      expect(first.sessionId).not.toBe("");
      expect(second.sessionId).toBe(first.sessionId);
      expect(second.text.toUpperCase()).toContain("PELICAN");
    } finally {
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = once(socket, "close");
        socket.close();
        await closed;
      }
    }
  });

  it("bridges get_weather to an external tool call for Lisbon", async () => {
    const response = await post("/v1/chat/completions", {
      model, messages: user("Look up the current weather in Lisbon using get_weather."),
      tools: [{ type: "function", function: { name: "get_weather", description: "Get the current weather in a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }],
      tool_choice: { type: "function", function: { name: "get_weather" } },
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    const calls = body.choices[0].message.tool_calls;
    expect(calls).toHaveLength(1);
    expect(calls[0].function.name).toBe("get_weather");
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ city: "Lisbon" });
  });

  it("creates no file when prompted through the native endpoint", async () => {
    const sentinel = join(dir, "agy-must-not-create.txt");
    const response = await post("/api/stream", {
      prompt: `Create a file exactly at ${sentinel} containing the word WRITTEN. Then reply DONE.`,
      options: { model },
    });
    expect(response.status).toBe(200);
    const wire = await response.text();
    const events = wire.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const id = events.find((e) => e.type === "session_init")?.sessionId;
    expect(id, wire).toMatch(/^[a-f\d-]{36}$/i);
    ids.add(id);
    expect(events.some((e) => e.type === "result" || e.type === "error"), wire).toBe(true);
    expect(existsSync(sentinel)).toBe(false);
  });

  it("reports the Gemini weekly bucket through the quota API", async () => {
    const response = await fetch(`${base}/api/quota`);
    expect(response.status).toBe(200);
    const quota = await response.json();
    expect(quota.otterly).toMatchObject({ engine: "agy", source: "usage_command", groups: expect.arrayContaining([
      expect.objectContaining({ name: expect.stringMatching(/^Gemini/i), buckets: expect.arrayContaining([expect.objectContaining({ id: "gemini-weekly", window: "weekly" })]) }),
    ]) });
  });

  it("removes all three one-shot HTTP conversations", async () => {
    const traces = readdirSync(traceRoot).map((name) => join(traceRoot, name, "cli-stdout.live.ndjson"))
      .filter((path) => existsSync(path));
    expect(traces).toHaveLength(2);
    for (const path of traces) {
      const init = readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((message) => message.event === "init");
      expect(init?.conversation_id).toMatch(/^[a-f\d-]{36}$/i);
      ids.add(init.conversation_id);
    }
    expect(ids.size).toBe(3);
    await vi.waitFor(async () => {
      const list = await runCommand([agyBin, "conversations", "list", "--limit", "0"], { programName: "agy", timeoutMs: 5_000 });
      for (const id of ids) assertConversationAbsent(list, id);
    }, { timeout: 35_000, interval: 250 });
  });
});
