// Shared auth check and token-bucket rate limiter.

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "http";
import type { ServerContext } from "./routes-native.js";

// ── Auth ──

/** Constant-time comparison of a candidate against the configured key. */
function matchesKey(candidate: string, key: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(key, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Checks the request against the configured API key. Accepts a valid
 * Authorization Bearer token or a valid query token (WebSocket callers).
 */
export function checkAuth(
  req: IncomingMessage,
  ctx: ServerContext,
  queryToken?: string | null,
): boolean {
  if (!ctx.apiKey) return true;
  const header = req.headers["authorization"];
  const authHeader = Array.isArray(header) ? header[0] : header;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(.*)$/i.exec(authHeader);
    if (match && matchesKey(match[1], ctx.apiKey)) return true;
  }
  if (typeof queryToken === "string" && queryToken.length > 0) {
    return matchesKey(queryToken, ctx.apiKey);
  }
  return false;
}

// ── Rate Limiting ──

interface TokenBucket {
  tokens: number;
  lastRefill: number;
}

export interface RateLimiterOptions {
  requestsPerMinute?: number;
  /** Trust the X-Forwarded-For header when identifying clients. Default false. */
  trustProxy?: boolean;
}

export class RateLimiter {
  private requestsPerMinute: number;
  private trustProxy: boolean;
  private buckets = new Map<string, TokenBucket>();
  private cleanupInterval: ReturnType<typeof setInterval>;

  constructor(opts: RateLimiterOptions = {}) {
    this.requestsPerMinute = opts.requestsPerMinute ?? 60;
    this.trustProxy = opts.trustProxy === true;
    // Sweep stale buckets every 5 minutes
    this.cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000);
    this.cleanupInterval.unref();
  }

  /** Returns true if allowed, false if rate-limited. */
  allow(key: string): boolean {
    const now = Date.now();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      bucket = { tokens: this.requestsPerMinute, lastRefill: now };
      this.buckets.set(key, bucket);
    }

    // Refill tokens based on elapsed time
    const elapsed = now - bucket.lastRefill;
    const refill = (elapsed / 60_000) * this.requestsPerMinute;
    bucket.tokens = Math.min(this.requestsPerMinute, bucket.tokens + refill);
    bucket.lastRefill = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }

    return false;
  }

  /** Get the client key from a request (IP-based). */
  keyFor(req: IncomingMessage): string {
    if (this.trustProxy) {
      const header = req.headers["x-forwarded-for"];
      const raw = Array.isArray(header) ? header[0] : header;
      const forwarded = typeof raw === "string" ? raw.split(",")[0]?.trim() : "";
      if (forwarded) return forwarded;
    }
    return req.socket.remoteAddress || "unknown";
  }

  destroy(): void {
    clearInterval(this.cleanupInterval);
  }

  private cleanup(): void {
    const now = Date.now();
    const staleMs = 10 * 60 * 1000; // 10 minutes
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.lastRefill > staleMs) {
        this.buckets.delete(key);
      }
    }
  }
}

// ── Middleware helpers ──

export function sendAuthError(res: ServerResponse, format: "openai" | "native"): void {
  res.writeHead(401, { "Content-Type": "application/json" });
  if (format === "openai") {
    res.end(JSON.stringify({
      error: { message: "Invalid API key", type: "authentication_error", code: 401 },
    }));
  } else {
    res.end(JSON.stringify({ error: "Invalid API key" }));
  }
}

export function sendRateLimitError(res: ServerResponse, format: "openai" | "native"): void {
  res.writeHead(429, { "Content-Type": "application/json" });
  if (format === "openai") {
    res.end(JSON.stringify({
      error: { message: "Rate limit exceeded. Try again later.", type: "rate_limit_error", code: 429 },
    }));
  } else {
    res.end(JSON.stringify({ error: "Rate limit exceeded. Try again later." }));
  }
}
