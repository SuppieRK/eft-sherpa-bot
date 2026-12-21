import type { StaffStatistics } from "../../domain/staff-statistics";
import type {
  StaffUserDirectoryEntry,
  StaffUserDirectoryPage,
} from "../../domain/staff-user-directory";
import { directoryKey, twitchName } from "../../domain/user-identity";
import { safeText } from "./activity-board";

export const DISCORD_STAFF_STATS_COMMAND = "stats";
export const DISCORD_STAFF_USERS_COMMAND = "users";
export const USER_DIRECTORY_EFT_FIELD = "users:eft-name";
const USERS_PREFIX = "users:v1";

interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

interface DiscordEmbed {
  title: string;
  description?: string;
  fields: DiscordEmbedField[];
}

interface DiscordButton {
  type: 2;
  style: 1 | 2;
  custom_id: string;
  label: string;
  disabled?: boolean;
}

interface DiscordStringSelect {
  type: 3;
  custom_id: string;
  placeholder: string;
  min_values: 1;
  max_values: 1;
  options: Array<{ label: string; value: string; description?: string }>;
  disabled?: boolean;
}

type DiscordComponent = DiscordButton | DiscordStringSelect;

export interface StaffInsightsMessage {
  embeds: DiscordEmbed[];
  components: Array<{ type: 1; components: DiscordComponent[] }>;
  allowed_mentions: { parse: [] };
}

export type UserDirectoryAction =
  | { action: "next" | "previous" | "at"; cursor: string }
  | { action: "detail"; pageFirst: string }
  | {
      action: "add_eft";
      twitchLogin: string;
      pageFirst: string;
      expectedTwitchId: string | null;
      correct: boolean;
    };

function validLogin(value: string): boolean {
  return directoryKey(value) === value;
}

function encode(action: string, ...values: string[]): string {
  return [USERS_PREFIX, action, ...values].join(":");
}

export function parseUserDirectoryAction(customId: string): UserDirectoryAction | undefined {
  const parts = customId.split(":");
  if (parts[0] !== "users" || parts[1] !== "v1") return undefined;
  if (["next", "previous", "at"].includes(parts[2] ?? "") && parts.length === 4) {
    const cursor = parts[3] as string;
    return validLogin(cursor)
      ? { action: parts[2] as "next" | "previous" | "at", cursor }
      : undefined;
  }
  if (parts[2] === "detail" && parts.length === 4 && validLogin(parts[3] ?? "")) {
    return { action: "detail", pageFirst: parts[3] as string };
  }
  if (
    parts[2] === "add_eft" &&
    parts.length === 7 &&
    /^[a-zA-Z0-9_-]{0,25}$/.test(parts[5] ?? "") &&
    (parts[6] === "0" || parts[6] === "1") &&
    validLogin(parts[3] ?? "") &&
    validLogin(parts[4] ?? "")
  ) {
    return {
      action: "add_eft",
      expectedTwitchId: parts[5] || null,
      correct: parts[6] === "1",
      twitchLogin: parts[3] as string,
      pageFirst: parts[4] as string,
    };
  }
  return undefined;
}

export function renderStaffStatistics(statistics: StaffStatistics): StaffInsightsMessage {
  const totals = [
    `- Submitted: ${statistics.submittedRequests}`,
    `- Helped: ${statistics.helpedRequests}`,
    `- Open: ${statistics.openRequests}`,
    `- Canceled: ${statistics.canceledRequests}`,
    `- Successful raids: ${statistics.successfulRaids}`,
  ].join("\n");
  const leaders = statistics.leaders.map(
    (leader, index) =>
      `${index + 1}. <@${leader.discordUserId}> — ${leader.helpedRequests} requests (${leader.successfulRaids} raids)`,
  );
  if (statistics.omittedLeaderCount > 0) {
    leaders.push(`- ${statistics.omittedLeaderCount} more leaders`);
  }
  return {
    embeds: [
      {
        title: "All-time sherpa statistics",
        fields: [
          { name: "Requests and raids", value: totals },
          { name: "Leaders", value: leaders.join("\n") || "No helped raids yet." },
        ],
      },
    ],
    components: [],
    allowed_mentions: { parse: [] },
  };
}

function directoryEntry(entry: StaffUserDirectoryEntry): string {
  const verification = entry.linkVerified ? "verified" : "unverified";
  const discordIdentity =
    entry.discordUserId === undefined
      ? "Not linked"
      : `<@${entry.discordUserId}> (${verification})`;
  const inGameName = entry.inGameName === undefined ? "Missing" : safeText(entry.inGameName, 128);
  return [
    `Twitch: ${twitchName(entry.twitchLogin, "@")} (${entry.twitchIdentityObserved ? "ID observed" : "ID not observed"})`,
    `Discord: ${discordIdentity}`,
    `EFT: ${inGameName}`,
  ].join("\n");
}

export function renderUserDirectory(page: StaffUserDirectoryPage): StaffInsightsMessage {
  const first = page.entries[0]?.twitchLogin;
  const last = page.entries.at(-1)?.twitchLogin;

  const fields = page.entries.map((entry) => ({
    name: twitchName(entry.twitchLogin, "@"),
    value: directoryEntry(entry),
  }));
  if (fields.length === 0) fields.push({ name: "No users", value: "No user records exist yet." });
  const navigation: DiscordButton[] = [
    {
      type: 2,
      style: 2,
      custom_id: encode("previous", first ?? "none"),
      label: "Previous",
      disabled: !page.hasPrevious || first === undefined,
    },
    {
      type: 2,
      style: 2,
      custom_id: encode("next", last ?? "none"),
      label: "Next",
      disabled: !page.hasNext || last === undefined,
    },
  ];
  const components: StaffInsightsMessage["components"] = [{ type: 1, components: navigation }];
  if (first !== undefined) {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: encode("detail", first),
          placeholder: "View user details",
          min_values: 1,
          max_values: 1,
          options: page.entries.map((entry) => ({
            label: twitchName(entry.twitchLogin, "@"),
            value: entry.twitchLogin,
          })),
        },
      ],
    });
  }
  return {
    embeds: [
      {
        title: "Sherpa users",
        description: "Viewers can connect their accounts with `/link-twitch`.",
        fields,
      },
    ],
    components,
    allowed_mentions: { parse: [] },
  };
}

export function renderUserDetail(
  entry: StaffUserDirectoryEntry,
  pageFirst: string,
  streamer = false,
): StaffInsightsMessage {
  const components: StaffInsightsMessage["components"] = [];
  const buttons: DiscordButton[] = [];
  if (streamer && entry.discordUserId)
    buttons.push({
      type: 2,
      style: 2,
      label: "Reset Twitch link",
      custom_id: encode("reset", entry.twitchLogin, entry.discordUserId),
    });
  if (entry.inGameName === undefined || entry.inGameName === entry.twitchLogin) {
    buttons.push({
      type: 2,
      style: 1,
      custom_id: encode(
        "add_eft",
        entry.twitchLogin,
        pageFirst,
        entry.twitchUserId ?? "",
        entry.inGameName === undefined ? "0" : "1",
      ),
      label: entry.inGameName === undefined ? "Add EFT name" : "Correct EFT name",
    });
  }
  buttons.push({
    type: 2,
    style: 2,
    custom_id: encode("at", pageFirst),
    label: "Back to users",
  });
  components.push({ type: 1, components: buttons });
  return {
    embeds: [
      {
        title: `User ${twitchName(entry.twitchLogin, "@")}`,
        description: "Viewers can connect their accounts with `/link-twitch`.",
        fields: [{ name: "Identity", value: directoryEntry(entry) }],
      },
    ],
    components,
    allowed_mentions: { parse: [] },
  };
}

export function buildEftNameModal(customId: string) {
  return {
    custom_id: customId,
    title: "Set EFT name",
    components: [
      {
        type: 18,
        label: "Escape from Tarkov name (1–64 characters)",
        component: {
          type: 4,
          custom_id: USER_DIRECTORY_EFT_FIELD,
          style: 1,
          min_length: 1,
          max_length: 64,
          required: true,
        },
      },
    ],
  };
}
