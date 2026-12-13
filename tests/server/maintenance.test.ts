import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startApiServer, type ApiServerHandle } from "../../src/server/index.js";
import { quota } from "../../src/server/quota.js";
import { apiSessions } from "../../src/server/session-store.js";

// The engine behind /api/run is replaced by a stub, so no claude CLI is started.
const runMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/server/engine-factory.js", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, makeEngine: () => ({ run: runMock }) };
});

const SENTINEL = "process.exit called";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Import src/cli.ts afresh with the given argv; returns what it printed and the exit code. */
async function runCli(args: string[]): Promise<{ out: string; exitCode: number | undefined }> {
  const savedArgv = process.argv;
  let exitCode: number | undefined;
  const lines: string[] = [];
  vi.resetModules();
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error(SENTINEL);
  }) as never);
  const logSpy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
  process.argv = ["node", "otterly", ...args];
  try {
    await import("../../src/cli.js");
  } catch (err) {
    if (!(err instanceof Error) || err.message !== SENTINEL) throw err;
  } finally {
    process.argv = savedArgv;
    exitSpy.mockRestore();
    logSpy.mockRestore();
  }
  return { out: lines.join("\n"), exitCode };
}

describe("CLI --version and --help", () => {
  it("--version prints the version in package.json and exits 0", async () => {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    const { out, exitCode } = await runCli(["--version"]);
    expect(out.trim()).toBe(pkg.version);
    expect(exitCode).toBe(0);
  });

  it("--help documents engines, API key, native tools, trust proxy, trace, scratch, Ollama routes and quota", async () => {
    const { out, exitCode } = await runCli(["--help"]);
    expect(exitCode).toBe(0);
    expect(out).toMatch(/OTTERLY_ENGINE/);
    expect(out).toMatch(/OTTERLY_API_KEY/);
    expect(out).toMatch(/OTTERLY_NATIVE_TOOLS/);
    expect(out).toMatch(/OTTERLY_TRUST_PROXY|trust.proxy/i);
    expect(out).toMatch(/OTTERLY_TRACE/);
    expect(out).toMatch(/OTTERLY_TRACE_DIR/);
    expect(out).toMatch(/scratch/i);
    expect(out).toMatch(/\/api\/chat/);
    expect(out).toMatch(/\/api\/generate/);
    expect(out).toMatch(/\/api\/quota/);
  });
});

describe("trace pruning", () => {
  const scratchBase = "/home/inigo/shared/scratch/2026-12-12-otterly-defect-fixes/";
  const savedTraceDir = process.env.OTTERLY_TRACE_DIR;
  let root = "";

  beforeEach(() => {
    // A unique disposable root; only this mkdtemp-created directory is ever deleted.
    root = mkdtempSync(join(scratchBase, "trace-prune-"));
  });

  afterEach(() => {
    if (savedTraceDir === undefined) delete process.env.OTTERLY_TRACE_DIR;
    else process.env.OTTERLY_TRACE_DIR = savedTraceDir;
    vi.resetModules();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("removes only the old generated trace directory", async () => {
    process.env.OTTERLY_TRACE_DIR = root;
    vi.resetModules();
    const trace = await import("../../src/server/trace.js");
    expect(trace.traceRoot()).toBe(root);

    const oldDir = trace.traceDir("oldreq");
    const freshDir = trace.traceDir("freshreq");
    expect(oldDir).not.toBe("");
    expect(freshDir).not.toBe("");

    const oldTime = new Date(Date.now() - 30 * DAY_MS);
    utimesSync(oldDir, oldTime, oldTime);

    const unrelatedDir = join(root, "unrelated-old-dir");
    mkdirSync(unrelatedDir);
    utimesSync(unrelatedDir, oldTime, oldTime);

    const matchingFile = join(root, "2020-01-01T00-00-00-000Z-file");
    writeFileSync(matchingFile, "keep");
    utimesSync(matchingFile, oldTime, oldTime);

    expect(trace.pruneTraces(7)).toBe(1);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(existsSync(matchingFile)).toBe(true);
  });
});

function post(base: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      new URL(path, base),
      { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString();
          let parsed: any;
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
          resolve({ status: res.statusCode!, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

describe("Fable-only usage hold", () => {
  let handle: ApiServerHandle;
  let base = "";
  let workDir = "";

  beforeEach(async () => {
    quota.reset();
    runMock.mockReset();
    runMock.mockResolvedValue({ text: "ok", cost: 0, sessionId: "s1" });
    workDir = mkdtempSync(join(tmpdir(), "otterly-maintenance-"));
    // A Fable-only hold, as a spent Fable window would leave it.
    vi.spyOn(quota, "refreshLimit").mockResolvedValue({
      until: Date.now() + 3_600_000,
      type: "seven_day_overage_included",
      retryAfterS: 3600,
      modelFamily: "fable",
    });
    // A fake top-level session exists for one id, so a session-based exemption would apply.
    vi.spyOn(apiSessions, "get").mockImplementation(((id: string) =>
      id === "fake-session" ? { session: {} } : undefined) as never);
    handle = await startApiServer({ port: 0, workingDir: workDir, verifyCli: false });
    const { port } = handle.server.address() as { port: number };
    base = `http://localhost:${port}`;
  });

  afterEach(() => {
    handle.close();
    vi.restoreAllMocks();
    quota.reset();
    rmSync(workDir, { recursive: true, force: true });
  });

  it("answers a Fable /api/run with 429 and starts no run, even with a session id", async () => {
    const res = await post(
      base,
      "/api/run",
      { prompt: "hi", options: { model: "claude-fable-5" } },
      { "X-Session-Id": "fake-session" },
    );
    expect(res.status).toBe(429);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("lets a non-Fable /api/run succeed without a session", async () => {
    const res = await post(base, "/api/run", { prompt: "hi", options: { model: "claude-sonnet-4-5" } });
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(1);
  });
});
