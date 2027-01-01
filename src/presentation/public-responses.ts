import { formatModeMap } from "../domain/game-mode";
import type { QueueFacts } from "../domain/queue-queries";

function queueSummary(caller: NonNullable<QueueFacts["caller"]>, platform: "discord" | "twitch") {
  const raidName = formatModeMap(caller.gameMode, caller.mapName);
  let primary: string;
  if (caller.leaderDiscordUserId) {
    primary =
      platform === "discord"
        ? `${raidName} · Your sherpa is <@${caller.leaderDiscordUserId}>.`
        : `${raidName} · ${caller.leaderLogin ?? "A sherpa"} has taken your request. Check Discord for details.`;
  } else {
    primary = `Open request: ${raidName}.`;
  }
  return primary;
}

export function renderQueueFacts(facts: QueueFacts, platform: "discord" | "twitch"): string {
  if (facts.caller === undefined) {
    return platform === "discord"
      ? "Use `/request` to join."
      : "Use /request in Discord to book or /link-twitch to connect.";
  }
  const primary = queueSummary(facts.caller, platform);
  const other =
    facts.caller.otherActiveModeMapNames.length === 0
      ? ""
      : ` Also open: ${facts.caller.otherActiveModeMapNames.join(", ")}.`;
  if (platform === "discord" || primary.length + other.length <= 500) return primary + other;
  let additional = "";
  let included = 0;
  const names = facts.caller.otherActiveModeMapNames;
  for (const name of names) {
    const candidate = additional + (included === 0 ? " Also open: " : ", ") + name;
    const remaining = names.length - included - 1;
    if (primary.length + candidate.length + `; ${remaining} more.`.length > 500) break;
    additional = candidate;
    included++;
  }
  return `${primary}${additional}; ${names.length - included} more.`;
}
