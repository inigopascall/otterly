// Regression tests for WebSocket auth, proxy-aware rate-limit keys and server
// startup (port reporting, agy banner, agy/Claude exclusion). Fixtures only.

import { describe, it, expect, afterEach, vi } from "vitest";
import WebSocket from "ws";
import type { IncomingMessage } from "http";
import { startApiServer, type ApiServerHandle, type ApiServerOptions } from "../../src/server/index.js";
import { RateLimiter, type RateLimiterOptions } from "../../src/server/middleware.js";
import { getPlaygroundHtml } from "../../src/server/playground.js";

const FICTIONAL_KEY = "test+key&x";

const handles: ApiServerHandle[] = [];
const limiters: RateLimiter[] = [];

/** Start a loopback server on an ephemeral port; tracked for cleanup. */
async function start(extra: ApiServerOptions = {}): Promise<ApiServerHandle> {
  const handle = await startApiServer({ port: 0, host: "127.0.0.1", verifyCli: false, workingDir: "/tmp", ...extra });
  handles.push(handle);
  return handle;
}

/** Start a server, returning the error instead of throwing. Any unexpected success is tracked for cleanup. */
async function attempt(extra: ApiServerOptions = {}): Promise<{ handle?: ApiServerHandle; error?: unknown }> {
  try {
    return { handle: await start(extra) };
  } catch (error) {
    return { error };
  }
}

function portOf(handle: ApiServerHandle): number {
  return (handle.server.address() as { port: number }).port;
}

/** HTTP status of a WebSocket upgrade: 101 when it opens, else the response status. */
function wsStatus(port: number, query = "", headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", reject);
  });
}

function fakeReq(headers: Record<string, string>, remoteAddress: string): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

afterEach(() => {
  for (const h of handles.splice(0)) {
    try { h.close(); } catch { /* already closed */ }
  }
  for (const l of limiters.splice(0)) l.destroy();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("WebSocket auth", () => {
  it("accepts a correct Authorization Bearer header", async () => {
    vi.stubEnv("OTTERLY_API_KEY", FICTIONAL_KEY);
    const handle = await start();
    expect(await wsStatus(portOf(handle), "", { Authorization: `Bearer ${FICTIONAL_KEY}` })).toBe(101);
  });

  it("accepts a valid URL-encoded api_key query", async () => {
    vi.stubEnv("OTTERLY_API_KEY", FICTIONAL_KEY);
    const handle = await start();
    const query = `?api_key=${encodeURIComponent(FICTIONAL_KEY)}`;
    expect(await wsStatus(portOf(handle), query)).toBe(101);
  });

  it("rejects an incorrect key with 401", async () => {
    vi.stubEnv("OTTERLY_API_KEY", FICTIONAL_KEY);
    const handle = await start();
    const port = portOf(handle);
    expect(await wsStatus(port, "", { Authorization: `Bearer ${FICTIONAL_KEY}` })).toBe(101);
    expect(await wsStatus(port, "", { Authorization: "Bearer wrong-key" })).toBe(401);
    expect(await wsStatus(port, `?api_key=${encodeURIComponent("wrong-key")}`)).toBe(401);
  });

  it("rejects a missing key with 401", async () => {
    vi.stubEnv("OTTERLY_API_KEY", FICTIONAL_KEY);
    const handle = await start();
    const port = portOf(handle);
    expect(await wsStatus(port, "", { Authorization: `Bearer ${FICTIONAL_KEY}` })).toBe(101);
    expect(await wsStatus(port)).toBe(401);
  });

  it("accepts any connection when no key is configured", async () => {
    vi.stubEnv("OTTERLY_API_KEY", "");
    const handle = await start();
    expect(await wsStatus(portOf(handle))).toBe(101);
  });
});

describe("playground WebSocket template", () => {
  it("defaults the WebSocket message to the chat template", () => {
    const html = getPlaygroundHtml(1234, "0.0.0");
    const expected = "JSON.stringify({ type:'chat', text:'Hello from WebSocket' }, null, 2)";
    expect(html).toContain(expected);
    expect(html).not.toContain("type:'start', prompt:'Hello from WebSocket'");
  });
});

describe("RateLimiter.keyFor", () => {
  it("uses the peer address by default and ignores X-Forwarded-For", () => {
    const limiter = new RateLimiter();
    limiters.push(limiter);
    const req = fakeReq({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }, "10.0.0.5");
    expect(limiter.keyFor(req)).toBe("10.0.0.5");
  });

  it("uses the first X-Forwarded-For entry when the proxy is trusted", () => {
    const options = { trustProxy: true } as RateLimiterOptions;
    const limiter = new RateLimiter(options);
    limiters.push(limiter);
    const req = fakeReq({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }, "10.0.0.5");
    expect(limiter.keyFor(req)).toBe("203.0.113.9");
  });
});

describe("server startup", () => {
  it("reports the ephemeral Claude port on the handle", async () => {
    const handle = await start();
    const port = portOf(handle);
    expect(port).toBeGreaterThan(0);
    expect(handle.port).toBe(port);
  });

  it("prints the ephemeral Claude port in the banner URLs", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const handle = await start();
    const banner = log.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(banner).toContain(`http://localhost:${portOf(handle)}/api/status`);
    expect(banner).not.toContain("localhost:0/");
  });

  it("describes the agy engine's usage command and fresh temporary directory in the banner", async () => {
    vi.stubEnv("OTTERLY_DISABLE_AGY_CLI", "1");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await attempt({ engine: "agy" });
    const banner = log.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(result.error).toBeUndefined();
    expect(banner).toContain("usage command only");
    expect(banner).toContain("fresh temporary directory");
  });

  it("refuses agy while a Claude server is listening", async () => {
    vi.stubEnv("OTTERLY_DISABLE_AGY_CLI", "1");
    await start();
    const result = await attempt({ engine: "agy" });
    expect(result.error).toBeInstanceOf(Error);
    expect(result.handle).toBeUndefined();
  });

  it("still refuses agy when one of two Claude servers is closed, and starts it after both close", async () => {
    vi.stubEnv("OTTERLY_DISABLE_AGY_CLI", "1");
    const first = await start();
    const second = await start();
    // Two Claude servers are counted independently, so closing one must not free the agy slot.
    first.close();
    const refused = await attempt({ engine: "agy" });
    expect(refused.error).toBeInstanceOf(Error);
    expect(refused.handle).toBeUndefined();
    await second.shutdown();
    const started = await attempt({ engine: "agy" });
    expect(started.error).toBeUndefined();
    expect(started.handle).toBeDefined();
  });
});
