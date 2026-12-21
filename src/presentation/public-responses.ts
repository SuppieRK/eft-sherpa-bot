import { formatModeMap, gameModeLabel } from "../domain/game-mode";
import type { QueueFacts } from "../domain/queue-queries";

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function ordinal(value: number): string {
  const remainder = value % 100;
  if (remainder >= 11 && remainder <= 13) return `${value}th`;
  switch (value % 10) {
    case 1:
      return `${value}st`;
    case 2:
      return `${value}nd`;
    case 3:
      return `${value}rd`;
    default:
      return `${value}th`;
  }
}

function queueSummary(caller: NonNullable<QueueFacts["caller"]>, platform: "discord" | "twitch") {
  const raidName = formatModeMap(caller.gameMode, caller.mapName);
  let primary: string;
  if ("leaderDiscordUserId" in caller) {
    primary =
      platform === "discord"
        ? `${raidName} · Your sherpa is <@${caller.leaderDiscordUserId}>.`
        : `${raidName} · ${caller.leaderLogin ?? "A sherpa"} has taken your request. Check Discord for details.`;
  } else {
    let ahead: string;
    if (caller.raidsAhead.kind === "more_than") {
      ahead = `more than ${caller.raidsAhead.count} raids ahead`;
    } else if (caller.raidsAhead.count === 0) {
      ahead = "no raids ahead";
    } else {
      ahead = `${plural(caller.raidsAhead.count, "raid")} ahead`;
    }
    const position =
      caller.queuePosition.kind === "more_than"
        ? `${raidName}: More than ${caller.queuePosition.requestsAhead} requests ahead in this mode`
        : `${raidName}: ${ordinal(caller.queuePosition.ordinal)} in the ${gameModeLabel(caller.gameMode)} queue`;
    primary = `${position}, ${ahead}.`;
  }
  return primary;
}

export function renderQueueFacts(facts: QueueFacts, platform: "discord" | "twitch"): string {
  if (facts.caller === undefined) {
    return platform === "discord" ? "Use `/request` to join." : "Use !request [mode] [map] [goal].";
  }
  const primary = queueSummary(facts.caller, platform);
  const other =
    facts.caller.otherActiveModeMapNames.length === 0
      ? ""
      : ` Also queued: ${facts.caller.otherActiveModeMapNames.join(", ")}.`;
  if (platform === "discord" || primary.length + other.length <= 500) return primary + other;
  let additional = "";
  let included = 0;
  const names = facts.caller.otherActiveModeMapNames;
  for (const name of names) {
    const candidate = additional + (included === 0 ? " Also queued: " : ", ") + name;
    const remaining = names.length - included - 1;
    if (primary.length + candidate.length + `; ${remaining} more.`.length > 500) break;
    additional = candidate;
    included++;
  }
  return `${primary}${additional}; ${names.length - included} more.`;
}
