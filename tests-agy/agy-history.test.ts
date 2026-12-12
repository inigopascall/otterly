import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import type { ApiServerHandle } from "../src/server/index.js";

const model = "gemini-4-hydrogen-low";
const turnCount = 40;
const filler = "The harbour clock struck noon while gulls wheeled over the quiet fishing boats and the baker carried warm loaves along the cobbled lane. ";
let handle: ApiServerHandle;
let base: string;

/** Returns the total historical byte size, honouring the test-only override. */
function totalBytes(): number {
  const raw = process.env.OTTERLY_AGY_HISTORY_PROBE_BYTES;
  if (raw === undefined || raw === "") return 1_000_000;
  if (raw !== "600000" && raw !== "400000") {
    throw new Error("OTTERLY_AGY_HISTORY_PROBE_BYTES must be 600000 or 400000 when set");
  }
  return Number(raw);
}

/** Builds an ASCII turn of exactly `size` bytes with optional head and tail text around filler prose. */
function turn(size: number, head: string, tail: string): string {
  const middleSize = size - head.length - tail.length;
  if (middleSize < 0) throw new Error("Turn size too small");
  const middle = filler.repeat(Math.ceil(middleSize / filler.length)).slice(0, middleSize);
  return head + middle + tail;
}

beforeAll(async () => {
  vi.stubEnv("OTTERLY_API_KEY", "");
  const { startApiServer } = await import("../src/server/index.js");
  handle = await startApiServer({
    engine: "agy", verifyCli: false, port: 0, host: "127.0.0.1",
    idleTimeoutMs: 180_000, requestTimeoutMs: 180_000,
  });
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
    vi.unstubAllEnvs();
  }
});

describe.sequential("agy long history", () => {
  it("recovers the latest codeword and three markers from long agy history", async () => {
    const turnSize = Math.floor(totalBytes() / turnCount);
    const token = (prefix: string) => `${prefix}-${randomBytes(8).toString("hex")}`;
    const start = token("MKSTART");
    const middle = token("MKMIDDLE");
    const end = token("MKEND");
    const codeword = token("CODEWORD");

    const messages: { role: string; content: string }[] = [];
    for (let i = 0; i < turnCount; i++) {
      const role = i % 2 === 0 ? "user" : "assistant";
      let head = "";
      let tail = "";
      if (i === 0) head = `HISTORY_START recorded marker: ${start}. `;
      if (i === turnCount / 2) head = `HISTORY_MIDDLE recorded marker: ${middle}. `;
      if (i === turnCount - 1) tail = ` HISTORY_END recorded marker: ${end}`;
      messages.push({ role, content: turn(turnSize, head, tail) });
    }
    messages.push({
      role: "user",
      content: `Your codeword for this message is ${codeword}. Reply with that codeword, and also with the recorded marker that followed each of the labels HISTORY_START, HISTORY_MIDDLE and HISTORY_END in the earlier conversation. Give one line per value.`,
    });

    const controller = new AbortController();
    let status = 0;
    let reply = "";
    let tokens = 0;
    let rawText = "";
    try {
      const response = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages, stream: false }),
        signal: controller.signal,
      });
      status = response.status;
      rawText = await response.text();
      try {
        const body = JSON.parse(rawText);
        reply = body?.choices?.[0]?.message?.content ?? "";
        tokens = Number(body?.usage?.prompt_tokens ?? 0);
      } catch {
        reply = rawText;
      }
    } finally {
      controller.abort();
      console.log("AGY_HISTORY_REPLY_BEGIN");
      console.log(reply);
      console.log("AGY_HISTORY_REPLY_END");
      console.log(`AGY_HISTORY_INPUT_TOKENS=${tokens}`);
    }

    expect(status, rawText).toBe(200);
    expect(tokens).toBeGreaterThan(0);
    expect(reply).toContain(codeword);
    expect(reply).toContain(start);
    expect(reply).toContain(middle);
    expect(reply).toContain(end);
  }, 240_000);
});
