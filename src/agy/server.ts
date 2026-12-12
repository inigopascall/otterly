import { randomBytes } from "crypto";
import { createAgyQueryFn, findAgyCLI, type AgyCLIInfo } from "../agy.js";
import { checkNativeInit, type QueryFn } from "../engine.js";
import {
  NATIVE_SERVER_NAME,
  NATIVE_TOOL_PREFIX,
  countToolCallsReceived,
  createNativeToolDir,
  removeNativeToolDir,
  type NativeToolDir,
} from "../server/native-tools.js";
import { AgentError } from "../errors.js";
import { AgyQuotaTracker } from "../server/agy-quota.js";
import { log } from "../server/logger.js";
import { selectAgyModels, type ModelInfo } from "../server/models.js";
import { loadAgyModels } from "./models.js";

interface AgyState {
  cli: AgyCLIInfo | null;
  tracker: AgyQuotaTracker;
  query: QueryFn;
  models: ModelInfo[];
}

const AGY_NOT_FOUND = "Could not start the Antigravity CLI (`agy`) or run its --version. Check OTTERLY_AGY_BIN, PATH, or ~/.local/bin/agy.";
const MODEL_REFRESH_MS = 60 * 60 * 1000;
const STARTUP_PROBE_MS = 60_000;
let active: AgyState | null = null;

export function getAgyQueryFn(): QueryFn | null {
  return active?.query ?? null;
}

export async function verifyAgyCLI(state: AgyState, cwd: string): Promise<void> {
  const { tracker, query, models } = state;
  const snapshot = await tracker.snapshot({ refresh: true, cwd });
  const quota = snapshot.otterly as { source: string; live_error: string | null };
  if (quota.source !== "usage_command") throw new Error(`Antigravity startup check failed: ${quota.live_error ?? "agy usage returned no data"}`);

  const model = probeModel(models);
  const abortController = new AbortController();
  const deadline = setTimeout(() => abortController.abort(), STARTUP_PROBE_MS);
  try {
    let init = false;
    let result = false;
    for await (const line of query({ prompt: "Reply with only the word OK.", options: { model, abortController } })) {
      if (line.type === "system" && line.subtype === "init") init = true;
      if (line.type === "result" && line.subtype === "success") result = true;
    }
    if (!init || !result) throw new Error("missing a verified init or successful result");
  } catch (err) {
    const problem = abortController.signal.aborted ? "timed out" : (err instanceof Error ? err.message : String(err));
    throw new Error(`Antigravity startup inference probe failed: ${problem}`, { cause: err });
  } finally {
    clearTimeout(deadline);
  }
}

/** The model a startup probe uses: the first listed ending in -low, else the first. */
function probeModel(models: ModelInfo[]): string {
  return (models.find((m) => m.id.endsWith("-low")) ?? models[0]).id;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Check native client-tool mode against the installed agy before the server
 * listens: one real model call offering a single tool, otterly_probe, and
 * asking for one call to it with a random value. It passes when the run's
 * translated init passes checkNativeInit, exactly that call comes back with
 * that value, the turn ended at the call, and nothing reached the placeholder.
 */
export async function verifyAgyNativeClientTools(state: AgyState, cwd: string): Promise<{ ok: boolean; problem?: string }> {
  const toolNames = ["otterly_probe"];
  const token = `OTTERLY-PROBE-${randomBytes(4).toString("hex")}`;
  const abortController = new AbortController();
  const deadline = setTimeout(() => abortController.abort(), STARTUP_PROBE_MS);
  const fail = (problem: string) => ({ ok: false, problem: `The agy native client-tool check failed: ${problem}` });
  let files: NativeToolDir | null = null;
  try {
    files = createNativeToolDir([{
      type: "function",
      function: {
        name: "otterly_probe",
        description: "Startup check. Call it when you are asked to.",
        parameters: { type: "object", properties: { value: { type: "string", description: "The value you were asked to pass." } }, required: ["value"] },
      },
    }]);
    const calls: Array<{ name: string; json: string }> = [];
    let initProblem: string | null | undefined;
    let stopReason: unknown = null;
    let resultSubtype: unknown = null;
    for await (const line of state.query({
      prompt: `Call the tool otterly_probe once, with its value argument set to exactly ${token}. Write no text.`,
      options: {
        model: probeModel(state.models),
        cwd,
        abortController,
        permissionMode: "dontAsk",
        maxTurns: 1,
        mcpServers: files.mcpServers,
        clientToolsNative: { serverName: NATIVE_SERVER_NAME, toolNames },
      },
    })) {
      if (line.type === "system" && line.subtype === "init") {
        initProblem = checkNativeInit(line, { serverName: NATIVE_SERVER_NAME, toolNames });
      } else if (line.type === "stream_event" && isObj(line.event)) {
        const ev = line.event;
        if (ev.type === "content_block_start" && isObj(ev.content_block) && ev.content_block.type === "tool_use") {
          calls.push({ name: String(ev.content_block.name), json: "" });
        } else if (ev.type === "content_block_delta" && isObj(ev.delta) && ev.delta.type === "input_json_delta" && calls.length > 0) {
          calls[calls.length - 1].json += String(ev.delta.partial_json ?? "");
        } else if (ev.type === "message_delta" && isObj(ev.delta)) {
          stopReason = ev.delta.stop_reason;
        }
      } else if (line.type === "result") {
        resultSubtype = line.subtype;
      }
    }
    if (initProblem === undefined) return fail("agy sent no init message");
    if (initProblem) return fail(initProblem);
    if (calls.length !== 1 || calls[0].name !== `${NATIVE_TOOL_PREFIX}otterly_probe`) {
      return fail(`the model called ${JSON.stringify(calls.map((c) => c.name))}, not otterly_probe once`);
    }
    let args: unknown = null;
    try {
      args = JSON.parse(calls[0].json);
    } catch {
      // checked below
    }
    if (!isObj(args) || args.value !== token) return fail(`otterly_probe came back with ${calls[0].json}, not value ${token}`);
    if (stopReason !== "tool_use" || resultSubtype !== "error_max_turns") {
      return fail(`the turn did not end at the call (stop reason ${String(stopReason)}, result ${String(resultSubtype)})`);
    }
    const reached = countToolCallsReceived(files.logPath);
    if (reached !== 0) return fail(`${reached} tool call(s) reached the placeholder server`);
    return { ok: true };
  } catch (err) {
    return fail(abortController.signal.aborted ? "timed out" : err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(deadline);
    if (files) removeNativeToolDir(files.dir);
  }
}

export async function prepareAgyEngine(verifyCli: boolean): Promise<AgyState> {
  const cli = findAgyCLI();
  if (!cli && verifyCli) throw new Error(AGY_NOT_FOUND);
  const tracker = new AgyQuotaTracker(cli?.path ?? null);
  const state: AgyState = {
    cli, tracker, models: [],
    query: cli ? createAgyQueryFn(cli.path, {
      getDefaultModel: () => state.models[0]?.id ?? "",
      onExhaustion: () => tracker.recordExhaustion(),
    }) : () => { throw new AgentError("SDK_NOT_FOUND", AGY_NOT_FOUND); },
  };
  if (cli) {
    try {
      state.models = await loadAgyModels(cli.path);
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      if (verifyCli) throw new Error(`Antigravity startup model discovery failed: ${problem}`, { cause: err });
      log("warn", { message: "agy_models_failed", error: problem });
    }
  }
  return state;
}

export function activateAgyEngine(state: AgyState): () => void {
  if (active) throw new Error("An Antigravity engine is already active in this process.");
  active = state;
  selectAgyModels(state.models);
  const cli = state.cli;
  let refreshing = false;
  const timer = cli ? setInterval(async () => {
    if (refreshing || active !== state) return;
    refreshing = true;
    try {
      const models = await loadAgyModels(cli.path);
      if (active === state) {
        state.models = models;
        selectAgyModels(models);
      }
    } catch (err) {
      log("warn", { message: "agy_models_failed", error: err instanceof Error ? err.message : String(err) });
    } finally {
      refreshing = false;
    }
  }, MODEL_REFRESH_MS) : null;
  timer?.unref();
  return () => {
    if (timer) clearInterval(timer);
    if (active === state) {
      active = null;
      selectAgyModels(null);
    }
  };
}
