import { spawnWithAbort } from "../engine.js";
import type { ModelInfo } from "../server/models.js";

export function parseAgyModels(stdout: string): ModelInfo[] {
  const models = new Map<string, ModelInfo>();
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const id = line.slice(0, tab).trim();
    const label = line.slice(tab + 1).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) || !label || models.has(id)) continue;
    models.set(id, { id, label, contextWindow: 1_048_576 });
  }
  return [...models.values()];
}

export async function loadAgyModels(agyBin: string): Promise<ModelInfo[]> {
  const stdout = await spawnWithAbort([agyBin, "models"], { programName: "agy", timeoutMs: 60_000 });
  const models = parseAgyModels(stdout);
  if (!models.length) throw new Error("agy models listed no models.");
  return models;
}
