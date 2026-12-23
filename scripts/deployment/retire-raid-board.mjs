import { pathToFileURL } from "node:url";
import { checkedJson } from "./fetch-json.mjs";

function requireValue(environment, name) {
  const value = environment[name]?.trim();
  if (value === undefined || value.length === 0) throw new Error(`Missing ${name}`);
  return value;
}

// DELETE_AFTER_RETIREMENT (#67) — remove with the Worker route.
export async function retireRaidBoard({ workerBaseUrl, diagnosticsToken, fetcher = fetch }) {
  const baseUrl = new URL(workerBaseUrl);
  if (baseUrl.protocol !== "https:") throw new Error("WORKER_BASE_URL must use HTTPS");
  const result = await checkedJson(
    new URL("/internal/retire-raid-board", baseUrl),
    { method: "POST", headers: { Authorization: `Bearer ${diagnosticsToken}` } },
    fetcher,
  );
  if (typeof result.released !== "boolean") throw new Error("Unexpected retirement response");
  return result.released;
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await retireRaidBoard({
    workerBaseUrl: requireValue(process.env, "WORKER_BASE_URL"),
    diagnosticsToken: requireValue(process.env, "SPIKE_DIAGNOSTICS_TOKEN"),
  });
  console.log(result ? "Released old raid groups." : "No old raid groups to release.");
}
