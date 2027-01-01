import { resolveTarkovMap } from "../../domain/maps/catalog";
import { appendRaidBringSuffix } from "../../domain/raid-call";
import type { DiscordInteractionDependencies } from "../../index";
import { recordActivity } from "../cloudflare/activity";
import { currentTwitchContacts, sendTwitchChatMessage } from "../twitch/twitch-api";
import { button, modeTitle, publishActivity, safeText } from "./activity-board";
import type { DiscordMessageComponentInteraction } from "./interactions";
import { createDiscordMessage, updateDiscordInteractionResponse } from "./messages";

export function privateReply(
  content: string,
  buttons: ReturnType<typeof button>[] = [],
  update = false,
) {
  return Response.json({
    type: update ? 7 : 4,
    data: {
      content,
      allowed_mentions: { parse: [] },
      ...(update ? {} : { flags: 64 }),
      components: buttons.length ? [{ type: 1, components: buttons }] : [],
    },
  });
}

interface AssignmentDetails {
  map_id: string;
  twitch_contact: string | null;
  leader_twitch: string | null;
  objective: string;
  leader: string | null;
  contact: string;
  game_mode: number;
  message_id: string;
  notes: string | null;
  in_game_name: string;
}
const staleAssignment = "This request changed. Use the current activity board.";

function manageButtons(control: (name: string) => string, pingId: string, disabled: boolean) {
  return [
    button("Ping", pingId, disabled),
    button("Complete", control("complete"), false, 3),
    button("Release", control("release")),
    button("Cancel request", control("cancel"), false, 4),
  ];
}

type Panel = {
  requestId: number;
  revision: number;
  override: boolean;
  interaction: DiscordMessageComponentInteraction;
  row: AssignmentDetails;
  title: string;
  streamer: boolean;
  control: (name: string) => string;
};
function showPanel({ interaction, row, title, streamer, control }: Panel, back: boolean) {
  const details = [
    title,
    `Sherpa <@${row.leader}> · EFT ${safeText(row.in_game_name, 130)}`,
    safeText(row.objective, 300),
    safeText(row.notes ?? "", 500),
    streamer && row.twitch_contact ? "Ping sends to Discord and Twitch." : "Ping sends to Discord.",
  ]
    .filter(Boolean)
    .join("\n");
  return privateReply(
    details,
    manageButtons(control, `${control("ping")}:send:${interaction.interactionId}`, false),
    back,
  );
}

function confirmAction({ row, title, control }: Panel, verb: string, panel?: string) {
  const panelSuffix = panel ? `:${panel}` : "";
  return privateReply(
    `${title}\nConfirm ${verb} for <@${row.leader}>?`,
    [
      button("Confirm", `${control(verb)}:confirm${panelSuffix}`, false, verb === "cancel" ? 4 : 1),
      button("Back", control("back")),
    ],
    true,
  );
}

async function pingRequester(
  { row, interaction, streamer, title, control, requestId, revision }: Panel,
  dependencies: DiscordInteractionDependencies,
  panel: string,
) {
  const { environment, communityConfig, changedAt, context } = dependencies;
  // Consume this panel before delivery. Reopening Manage gives an intentional repeat a new ID.
  const consumed = await environment.DB.prepare(`INSERT OR IGNORE INTO event_receipts
      (platform,delivery_id,event_type,received_at,discord_mutation_status)
      SELECT 0,?,'activity:ping',?,1 FROM help_requests r WHERE r.id=? AND r.state=1 AND r.action_revision=?
        AND r.taken_by_discord_user_id=? AND r.discord_user_id=? AND (SELECT twitch_user_id FROM users WHERE discord_user_id=r.discord_user_id) IS ?`)
    .bind(
      `ping:${panel}`,
      changedAt.getTime(),
      requestId,
      revision,
      row.leader,
      row.contact,
      row.twitch_contact,
    )
    .run();
  if (!consumed.meta.changes)
    return privateReply("This Ping was already sent or the request changed.");
  context.waitUntilTask("discord.activity_ping", async (background) => {
    const leader = `<@${row.leader}>`;
    const map = resolveTarkovMap(row.map_id);
    const destination = appendRaidBringSuffix(
      `${modeTitle(row.game_mode)} · ${map?.name ?? row.map_id}.`,
      map,
    );
    const call = `Your sherpa ${leader} is ready for ${destination}`;
    const contact = `<@${row.contact}>`;
    const discord = createDiscordMessage(background, communityConfig.discord.requestChannelId, {
      content: `${contact} · ${call}`,
      allowed_mentions: { parse: [], users: [row.contact] },
    });
    const twitch =
      streamer && row.twitch_contact
        ? currentTwitchContacts(
            background,
            communityConfig.twitch.clientId,
            row.twitch_contact,
            row.leader_twitch,
          ).then((login) => {
            if (!login) throw new Error("Twitch contact unavailable");
            return sendTwitchChatMessage(background, communityConfig.twitch, {
              broadcasterId: communityConfig.twitch.broadcasterUserId,
              message: `@${login.viewer} ${login.leader} is ready for ${destination} Check Discord.`,
            });
          })
        : undefined;
    const outcomes = await Promise.allSettled(twitch ? [discord, twitch] : [discord]);
    const status = outcomes
      .map(
        (item, index) =>
          `${index ? "Twitch" : "Discord"} ${item.status === "fulfilled" ? "sent" : "failed"}`,
      )
      .join(" · ");
    await updateDiscordInteractionResponse(
      background,
      interaction.applicationId,
      interaction.interactionToken,
      {
        content: `${title}\n${status}. Reopen Manage to ping again.`,
        allowed_mentions: { parse: [] },
        components: [
          {
            type: 1,
            components: manageButtons(control, interaction.customId, true),
          },
        ],
      },
    );
  });
  return Response.json({ type: 6 });
}

async function tryTake(
  dependencies: DiscordInteractionDependencies,
  requestId: number,
  revision: number,
  actor: string,
  streamer: boolean,
  messageId: string | undefined,
) {
  // Read details on refusal only. Never retry a failed Take without the message guard.
  if (!messageId) return privateReply(staleAssignment);
  const taken = await dependencies.repository.changeAssignment({
    action: "take",
    requestId,
    revision,
    actor,
    streamer,
    now: dependencies.changedAt.getTime(),
    messageId,
  });
  if (taken === "at_capacity")
    return privateReply(
      "You already have four active requests across all modes. Complete or release one before taking another.",
    );
  if (taken) {
    refreshAfterRequestChange(dependencies);
    return Response.json({ type: 6 });
  }
  return undefined;
}

export async function activityAction(
  interaction: DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
) {
  const { environment, communityConfig } = dependencies;
  const [, verb, id, version, confirmation, panel] = interaction.customId.split(":");
  const requestId = Number(id),
    revision = Number(version);
  const stale = staleAssignment;
  if (!Number.isSafeInteger(requestId) || !Number.isSafeInteger(revision))
    return privateReply(stale);
  const actor = interaction.discordUserId;
  const streamer = actor === communityConfig.discord.streamerUserId;
  if (verb === "take") {
    const response = await tryTake(
      dependencies,
      requestId,
      revision,
      actor,
      streamer,
      interaction.messageId,
    );
    if (response) return response;
  }
  const row =
    await environment.DB.prepare(`SELECT r.game_mode,r.map_id,r.objective,r.notes,r.in_game_name,u.twitch_user_id twitch_contact,
(SELECT twitch_user_id FROM users WHERE discord_user_id=r.taken_by_discord_user_id) leader_twitch,r.taken_by_discord_user_id leader,b.message_id,r.discord_user_id contact
FROM help_requests r JOIN activity_board_messages b USING(game_mode) JOIN users u USING(discord_user_id)
WHERE r.id=? AND r.action_revision=? AND r.state=1`)
      .bind(requestId, revision)
      .first<AssignmentDetails>();
  if (!row || ((verb === "take" || verb === "manage") && interaction.messageId !== row.message_id))
    return privateReply(stale);
  const override = row.leader !== null && row.leader !== actor;
  const title = `**<@${row.contact}>** · ${modeTitle(row.game_mode)} · ${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}`;
  if (override && !streamer) return privateReply(`${title} is with <@${row.leader}>.`);
  const control = (name: string) => `activity:${name}:${requestId}:${revision}`;
  if (!row.leader || verb === "take") return privateReply(stale);
  const details = { interaction, row, title, streamer, control, requestId, revision, override };
  if (verb === "manage" || verb === "back") return showPanel(details, verb === "back");
  return applyAssignment(details, dependencies, verb, confirmation, panel);
}

async function applyAssignment(
  details: Panel,
  dependencies: DiscordInteractionDependencies,
  verb: string | undefined,
  confirmation: string | undefined,
  panel: string | undefined,
) {
  const { override } = details;
  const stale = staleAssignment;
  if (verb !== "complete" && verb !== "cancel" && verb !== "release" && verb !== "ping")
    return privateReply(stale);
  if ((override || verb === "complete" || verb === "cancel") && confirmation !== "confirm") {
    return confirmAction(details, verb, panel);
  }
  if (verb === "ping") {
    if (!panel) return privateReply(stale);
    return pingRequester(details, dependencies, panel);
  }
  return saveAssignment(details, dependencies, verb);
}

async function saveAssignment(
  details: Panel,
  dependencies: DiscordInteractionDependencies,
  verb: "complete" | "cancel" | "release",
) {
  const { interaction, streamer, title } = details;
  const { repository, changedAt } = dependencies;
  const actor = interaction.discordUserId;
  const stale = staleAssignment;
  const { requestId, revision } = details;
  // Every change consumes action_revision. A replay cannot match it again.
  const result = await repository.changeAssignment({
    action: verb,
    requestId,
    revision,
    actor,
    streamer,
    now: changedAt.getTime(),
  });
  if (!result) return privateReply(stale);
  refreshAfterRequestChange(dependencies);
  const label = { complete: "Completed", release: "Released", cancel: "Canceled" }[verb];
  return privateReply(`${title} · ${label}`, [], true);
}

export function observeViewerCommand(
  actor: string,
  { context, changedAt, communityConfig }: DiscordInteractionDependencies,
) {
  context.waitUntilTask("discord.viewer_activity", async (background) => {
    const changed = await recordActivity(background.DB, 0, new Map([[actor, changedAt.getTime()]]));
    if (changed) await publishActivity(background, communityConfig);
  });
}

export function refreshAfterRequestChange({
  context,
  communityConfig,
}: DiscordInteractionDependencies) {
  context.waitUntilTask("discord.activity_update", (background) =>
    publishActivity(background, communityConfig),
  );
}
