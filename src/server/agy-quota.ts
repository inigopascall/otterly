// Usage of the Antigravity (agy) account, for GET /api/quota and the
// blocked-inference gate of the agy transport, in the same response shape as
// quota.ts (five_hour / seven_day aliases plus an `otterly` key).
//
// Every figure comes from `agy usage --json`. Otterly reads none of agy's
// files and contacts no address on its behalf.

// quota.ts imports engine.ts, as this module does. The bindings are used only
// inside methods, never while a module is loading, so the cycle is harmless.
import { spawnWithAbort } from "../engine.js";
import {
  LIMIT_HOLD_MS,
  LIVE_FAILURE_BACKOFF_MS,
  LIVE_REUSE_MS,
  USAGE_MIN_INTERVAL_MS,
  USAGE_TIMEOUT_MS,
  type QuotaRunner,
  type UsageLimit,
} from "./quota.js";

/** One quota bucket of a group, as parsed from `agy usage --json`. */
interface AgyBucket {
  id: string;
  name: string;
  window: string;
  /** Fraction of the bucket still available, clamped to 0-1. */
  remaining: number;
  /** Reset time, epoch ms; null when absent or unparseable. */
  resetMs: number | null;
}

/** One group of buckets, as parsed from `agy usage --json`. */
interface AgyGroup {
  name: string;
  description: string;
  buckets: AgyBucket[];
}

/** One window alias of the response. */
interface AgyWindow {
  utilization: number;
  resets_at: string | null;
}

/** A hold on inference: when it lifts (epoch ms), the bucket behind it, when it started. */
interface AgyHold {
  until: number;
  type: string;
  since: number;
  generation: number;
}

/** Everything AgyQuotaTracker takes from outside. Tests replace any of it. */
export interface AgyQuotaDeps {
  run: QuotaRunner;
  /** Epoch ms. */
  now: () => number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Text trimmed and cut to `max` characters. */
function clip(text: string, max = 300): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** A date string as epoch ms; null when absent or unusable. */
function parseResetMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(ms) ? ms : null;
}

/** Percent used from a remaining fraction: clamped to 0-100, 2 decimals. */
function usedPercent(remaining: number): number {
  const used = (1 - remaining) * 100;
  return Math.round(Math.min(100, Math.max(0, used)) * 100) / 100;
}

/**
 * The stdout of `agy usage --json` as groups. A problem string says why the
 * output is unusable: wrong status or command, or a malformed group or bucket.
 * A missing or unusable reset_time becomes null; a missing description "".
 */
export function parseAgyUsage(stdout: string): { groups: AgyGroup[] } | { problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch {
    return { problem: `agy usage printed no JSON: ${clip(stdout) || "empty output"}` };
  }
  if (!isObject(value)) return { problem: "agy usage output is not a JSON object" };
  if (value.status !== "SUCCESS") return { problem: `agy usage status is ${JSON.stringify(value.status ?? null)}, not SUCCESS` };
  const command = value.command;
  if (!isObject(command) || command.name !== "usage") return { problem: "agy usage output is not from the usage command" };
  const data = command.data;
  if (!isObject(data) || !Array.isArray(data.groups)) return { problem: "agy usage output has no command.data.groups array" };
  if (data.groups.length === 0) return { problem: "agy usage output has no groups" };
  const groups: AgyGroup[] = [];
  for (const [gi, g] of data.groups.entries()) {
    if (!isObject(g) || typeof g.name !== "string" || g.name === "") return { problem: `agy usage group ${gi} has no name` };
    if (!Array.isArray(g.buckets)) return { problem: `agy usage group ${gi} has no buckets array` };
    const buckets: AgyBucket[] = [];
    for (const [bi, b] of g.buckets.entries()) {
      if (!isObject(b)) return { problem: `agy usage group ${gi} bucket ${bi} is not an object` };
      if (typeof b.id !== "string" || typeof b.name !== "string" || typeof b.window !== "string") {
        return { problem: `agy usage group ${gi} bucket ${bi} lacks id, name or window` };
      }
      const fraction = b.remaining_fraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) {
        return { problem: `agy usage group ${gi} bucket ${bi} has no numeric remaining_fraction` };
      }
      buckets.push({
        id: b.id,
        name: b.name,
        window: b.window,
        remaining: Math.min(1, Math.max(0, fraction)),
        resetMs: parseResetMs(b.reset_time),
      });
    }
    groups.push({ name: g.name, description: typeof g.description === "string" ? g.description : "", buckets });
  }
  return { groups };
}

/** The primary group: the first named Gemini..., else the first. */
function primaryGroup(groups: AgyGroup[]): AgyGroup | null {
  return groups.find((g) => /^Gemini/i.test(g.name)) ?? groups[0] ?? null;
}

/** Whether a bucket's reset time has passed (or is now). */
function isExpired(bucket: AgyBucket, now: number): boolean {
  return bucket.resetMs !== null && bucket.resetMs <= now;
}

/** A bucket as the response shows it: an expired one carries no usage. */
function bucketWindow(bucket: AgyBucket, now: number): AgyWindow {
  if (isExpired(bucket, now)) return { utilization: 0, resets_at: null };
  return {
    utilization: usedPercent(bucket.remaining),
    resets_at: bucket.resetMs === null ? null : new Date(bucket.resetMs).toISOString(),
  };
}

/** Buckets with nothing remaining whose reset has not yet passed. */
function activeExhausted(group: AgyGroup | null, now: number): AgyBucket[] {
  return (group?.buckets ?? []).filter((b) => b.remaining <= 0 && !isExpired(b, now));
}

/** The hold implied by exhausted buckets: the latest future reset, else LIMIT_HOLD_MS from now. */
function holdFromBuckets(exhausted: AgyBucket[], now: number): { until: number; type: string } {
  let best: AgyBucket | null = null;
  for (const b of exhausted) {
    if (b.resetMs !== null && b.resetMs > now && (best === null || b.resetMs > (best.resetMs ?? 0))) best = b;
  }
  if (best && best.resetMs !== null) return { until: best.resetMs, type: best.name };
  return { until: now + LIMIT_HOLD_MS, type: exhausted[0]?.name ?? "unknown" };
}

export class AgyQuotaTracker {
  private readonly agyBin: string | null;
  private readonly deps: AgyQuotaDeps;
  /** The last good result and when it arrived. */
  private live: { groups: AgyGroup[]; at: number } | null = null;
  /** Why the last probe was skipped or failed; null after a success. */
  private liveError: string | null = null;
  /** When the last probe started (epoch ms). */
  private lastRunAt: number | null = null;
  /** No probe before this time (epoch ms): the hold after a failure. */
  private noRunBefore = 0;
  /** The probe in flight. Concurrent callers wait for it. */
  private pending: Promise<void> | null = null;
  /** The current hold, if any. */
  private hold: AgyHold | null = null;
  /** Counts hold starts, so a stale probe cannot touch a newer hold. */
  private generation = 0;

  constructor(agyBin: string | null, deps: { run?: QuotaRunner; now?: () => number } = {}) {
    this.agyBin = agyBin;
    this.deps = {
      run: deps.run ?? ((argv, o) => spawnWithAbort(argv, { cwd: o.cwd, timeoutMs: o.timeoutMs, programName: "agy" })),
      now: deps.now ?? (() => Date.now()),
    };
  }

  /**
   * The body of GET /api/quota. Probes `agy usage --json` first when due;
   * `refresh` skips the reuse of the last good result. Never throws.
   */
  async snapshot(opts: { refresh?: boolean; cwd?: string } = {}): Promise<Record<string, unknown>> {
    await this.maybeProbe(opts.refresh === true, opts.cwd).catch((err) => {
      this.liveError = `agy usage failed: ${clip(errorMessage(err))}`;
    });
    return this.compose();
  }

  /** Refresh an active hold from `agy usage --json`; probes only while held. */
  async refreshLimit(cwd?: string): Promise<UsageLimit | null> {
    if (this.usageLimit()) {
      await this.maybeProbe(false, cwd).catch((err) => {
        this.liveError = `agy usage failed: ${clip(errorMessage(err))}`;
      });
    }
    return this.usageLimit();
  }

  /** The usage limit while a hold lasts; null otherwise. */
  usageLimit(): UsageLimit | null {
    const now = this.deps.now();
    if (!this.hold || now >= this.hold.until) return null;
    return {
      until: this.hold.until,
      type: this.hold.type,
      retryAfterS: Math.max(1, Math.ceil((this.hold.until - now) / 1000)),
    };
  }

  /**
   * An agy run reported exhausted quota. Holds from the latest future reset of
   * an exhausted primary bucket in the last good report; with none, for
   * LIMIT_HOLD_MS (type "unknown", or a known exhausted bucket's name when it
   * has no reset). Never throws.
   */
  recordExhaustion(): void {
    const now = this.deps.now();
    const known = activeExhausted(this.live ? primaryGroup(this.live.groups) : null, now);
    const next = known.length > 0 ? holdFromBuckets(known, now) : { until: now + LIMIT_HOLD_MS, type: "unknown" };
    const current = this.usageLimit();
    this.generation++;
    this.hold = { until: Math.max(next.until, current?.until ?? 0), type: next.type, since: now, generation: this.generation };
  }

  /**
   * Probe unless one is in flight (shared), the failure backoff runs, the last
   * probe started under USAGE_MIN_INTERVAL_MS ago, or the last good result is
   * under LIVE_REUSE_MS old (`refresh` or a hold skips only this last check).
   */
  private async maybeProbe(refresh: boolean, cwd?: string): Promise<void> {
    if (this.pending) {
      await this.pending;
      return;
    }
    const now = this.deps.now();
    if (now < this.noRunBefore) return;
    if (this.lastRunAt !== null && now - this.lastRunAt < USAGE_MIN_INTERVAL_MS) return;
    if (!refresh && !this.usageLimit() && this.live && now - this.live.at < LIVE_REUSE_MS) return;
    this.lastRunAt = now;
    this.pending = this.probe(cwd, this.generation).finally(() => {
      this.pending = null;
    });
    await this.pending;
  }

  /** One run of `agy usage --json`. */
  private async probe(cwd: string | undefined, generation: number): Promise<void> {
    const startedAt = this.deps.now();
    if (!this.agyBin) {
      this.fail("agy CLI not found");
      return;
    }
    let stdout: string;
    try {
      stdout = await this.deps.run([this.agyBin, "usage", "--json"], { cwd, timeoutMs: USAGE_TIMEOUT_MS });
    } catch (err) {
      this.fail(`agy usage failed: ${clip(errorMessage(err))}`);
      return;
    }
    const parsed = parseAgyUsage(stdout);
    if ("problem" in parsed) {
      this.fail(parsed.problem);
      return;
    }
    const now = this.deps.now();
    this.live = { groups: parsed.groups, at: now };
    this.liveError = null;
    this.noRunBefore = 0;
    // A hold started after this probe began is newer than its report.
    if (this.hold && this.hold.generation !== generation) return;
    const primary = primaryGroup(parsed.groups);
    const exhausted = activeExhausted(primary, now);
    if (exhausted.length > 0) {
      this.generation++;
      this.hold = { ...holdFromBuckets(exhausted, now), since: now, generation: this.generation };
      return;
    }
    // A hold lifts once a probe that started after the refusal shows room in
    // every primary bucket; an empty primary set shows none.
    if (this.hold && startedAt > this.hold.since && primary && primary.buckets.length > 0
      && primary.buckets.every((b) => b.remaining > 0)) {
      this.hold = null;
    }
  }

  private fail(reason: string): void {
    this.noRunBefore = this.deps.now() + LIVE_FAILURE_BACKOFF_MS;
    this.liveError = reason;
  }

  private compose(): Record<string, unknown> {
    const now = this.deps.now();
    const limit = this.usageLimit();
    const groups = (this.live?.groups ?? []).map((g) => ({
      name: g.name,
      description: g.description,
      buckets: g.buckets.map((b) => {
        const w = bucketWindow(b, now);
        return { id: b.id, name: b.name, window: b.window, utilization: w.utilization, resets_at: w.resets_at };
      }),
    }));
    const body: Record<string, unknown> = {};
    const primary = this.live ? primaryGroup(this.live.groups) : null;
    if (primary) {
      const five = primary.buckets.find((b) => /five|5h|hour/i.test(b.window) || /five hour/i.test(b.name));
      const week = primary.buckets.find((b) => b.window === "weekly");
      if (five) body.five_hour = bucketWindow(five, now);
      if (week) body.seven_day = bucketWindow(week, now);
    }
    body.otterly = {
      engine: "agy",
      source: this.live ? "usage_command" : "none",
      observed_at: this.live ? new Date(this.live.at).toISOString() : null,
      status: null,
      limited_until: limit ? new Date(limit.until).toISOString() : null,
      live_error: this.liveError,
      config_dir: null,
      account: null,
      groups,
    };
    return body;
  }
}
