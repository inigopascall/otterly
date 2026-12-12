import { expect, it, vi } from "vitest";
import { AgyQuotaTracker } from "../../src/server/agy-quota.js";

const start = Date.parse("2026-12-10T06:00:00Z");
const short = new Date(start + 120_000).toISOString();
const long = new Date(start + 600_000).toISOString();
const makeBucket = (reset_time: string, remaining_fraction: number, window: string, name = window) => ({ id: window, name, window, reset_time, remaining_fraction });
const response = (...buckets: unknown[]) => JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini", buckets }] } } });

it("shares concurrent calls, reuses good data, and enforces minimum interval and failure backoff", async () => {
  let now = start;
  let finish!: (value: string) => void;
  const run = vi.fn().mockImplementationOnce(() => new Promise<string>((res) => { finish = res; }))
    .mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(response(makeBucket(long, .5, "weekly")));
  const tracker = new AgyQuotaTracker("/fake/agy", { run, now: () => now });
  const a = tracker.snapshot({ cwd: "/isolated" });
  const b = tracker.snapshot({ refresh: true });
  expect(run).toHaveBeenCalledExactlyOnceWith(["/fake/agy", "usage", "--json"], { cwd: "/isolated", timeoutMs: 60_000 });
  finish(response(makeBucket(long, .75, "weekly")));
  expect(await a).toEqual(await b);
  now += 59_999;
  await tracker.snapshot({ refresh: true });
  expect(run).toHaveBeenCalledTimes(1);
  now++;
  await tracker.snapshot();
  expect(run).toHaveBeenCalledTimes(1);
  expect(await tracker.snapshot({ refresh: true })).toMatchObject({ seven_day: { utilization: 25 }, otterly: { live_error: "agy usage failed: unavailable" } });
  now += 59_999;
  await tracker.snapshot({ refresh: true });
  expect(run).toHaveBeenCalledTimes(2);
  now++;
  expect(await tracker.snapshot({ refresh: true })).toMatchObject({ seven_day: { utilization: 50 }, otterly: { live_error: null } });
  expect(run).toHaveBeenCalledTimes(3);
});

it("takes the latest exhausted primary reset and lifts on a newer affirmative report", async () => {
  let now = start;
  const run = vi.fn().mockResolvedValueOnce(response(makeBucket(short, 0, "5h", "Five Hour Limit Remaining"), makeBucket(long, 0, "weekly", "Weekly Limit Remaining")))
    .mockResolvedValueOnce(response(makeBucket(short, .1, "5h"), makeBucket(long, .9, "weekly")));
  const tracker = new AgyQuotaTracker("/fake/agy", { run, now: () => now });
  expect(await tracker.snapshot()).toMatchObject({ five_hour: { utilization: 100, resets_at: short }, seven_day: { utilization: 100, resets_at: long } });
  expect(tracker.usageLimit()).toEqual({ until: start + 600_000, type: "Weekly Limit Remaining", retryAfterS: 600 });
  now += 59_999;
  expect(await tracker.refreshLimit()).not.toBeNull();
  now++;
  expect(await tracker.refreshLimit()).toBeNull();
});

it("does not let a probe already underway clear a new run-driven hold", async () => {
  let now = start;
  let finish!: (value: string) => void;
  const run = vi.fn().mockImplementation(() => new Promise<string>((res) => { finish = res; }));
  const tracker = new AgyQuotaTracker("/fake/agy", { run, now: () => now });
  const pending = tracker.snapshot();
  now++;
  tracker.recordExhaustion();
  finish(response(makeBucket(long, .25, "weekly")));
  expect(await pending).toMatchObject({ otterly: { limited_until: new Date(now + 300_000).toISOString() } });
  expect(tracker.usageLimit()).toEqual({ until: now + 300_000, type: "unknown", retryAfterS: 300 });
});
