/**
 * Returns the engine every HTTP route uses. Tests replace this module to
 * script engine output.
 */
import { ClaudeEngine } from "../engine.js";
import { getAgyQueryFn } from "../agy/server.js";

export function makeEngine(): ClaudeEngine {
  const agyQueryFn = getAgyQueryFn();
  return agyQueryFn ? new ClaudeEngine(undefined, agyQueryFn) : new ClaudeEngine();
}
