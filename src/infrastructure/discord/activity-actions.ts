import { resolveTarkovMap } from "../../domain/maps/catalog";
import { isRetiredLogin, twitchName } from "../../domain/user-identity";
import type { DiscordInteractionDependencies } from "../../index";
import { recordActivity } from "../cloudflare/activity";
import { sendTwitchChatMessage } from "../twitch/twitch-api";
import { button, modeTitle, publishActivity, safeText } from "./activity-board";
import type {
  DiscordApplicationCommandInteraction,
  DiscordMessageComponentInteraction,
} from "./interactions";
import { createDiscordMessage, updateDiscordInteractionResponse } from "./messages";
import { executeDiscordMutation } from "./mutation-lifecycle";
import {
  deleteRaidDetailMessage,
  synchronizeCanonicalBoard,
  synchronizeRaidDetails,
} from "./raid-messages";

function privateReply(content: string, buttons: ReturnType<typeof button>[] = [], update = false) {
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
  twitch_login: string;
  twitch_contact: number;
  objective: string;
  leader: string | null;
  leader_login: string | null;
  contact: string | null;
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
    manageButtons(
      control,
      control("ping") + ":send:" + interaction.interactionId,
      !row.contact && !streamer,
    ),
    back,
  );
}

function confirmAction({ row, title, control }: Panel, verb: string, panel?: string) {
  return privateReply(
    `${title}\nConfirm ${verb} for <@${row.leader}>?`,
    [
      button(
        "Confirm",
        control(verb) + ":confirm" + (panel ? ":" + panel : ""),
        false,
        verb === "cancel" ? 4 : 1,
      ),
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
        AND r.taken_by_discord_user_id=? AND (SELECT user_id FROM open_request_sources WHERE request_id=r.id AND platform=0 LIMIT 1) IS ?`)
    .bind("ping:" + panel, changedAt.getTime(), requestId, revision, row.leader, row.contact)
    .run();
  if (!consumed.meta.changes)
    return privateReply("This Ping was already sent or the request changed.");
  context.waitUntilTask("discord.activity_ping", async (background) => {
    const leader = `<@${row.leader}>`;
    const map = resolveTarkovMap(row.map_id)?.name ?? "raid";
    const call = `Your sherpa ${leader} is ready for ${map}.`;
    const contact = row.contact ? "<@" + row.contact + ">" : safeText(row.twitch_login, 55);
    const discord = createDiscordMessage(background, communityConfig.discord.requestChannelId, {
      content: `${contact} · ${call}`,
      allowed_mentions: { parse: [], users: row.contact ? [row.contact] : [] },
    });
    const twitch =
      streamer && row.twitch_contact
        ? sendTwitchChatMessage(background, communityConfig.twitch, {
            broadcasterId: communityConfig.twitch.broadcasterUserId,
            message: `@${row.twitch_login} ${row.leader_login ?? "Your sherpa"} is ready for ${map}. Check Discord.`,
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
  const row =
    await environment.DB.prepare(`SELECT r.game_mode,r.map_id,coalesce(u.twitch_login,r.twitch_login) twitch_login,r.objective,r.notes,
    coalesce(iif(r.source_platform=1,u.in_game_name,NULL),r.in_game_name) in_game_name,
    (r.source_platform=1 OR u.twitch_link_verified_at IS NOT NULL) AND coalesce(u.twitch_login,r.twitch_login) NOT GLOB 'retired-*' twitch_contact,
    r.taken_by_discord_user_id leader,b.message_id,
    (SELECT twitch_login FROM user_mappings WHERE discord_user_id=r.taken_by_discord_user_id AND twitch_link_verified_at IS NOT NULL AND twitch_login NOT GLOB 'retired-*') leader_login,
    (SELECT user_id FROM open_request_sources WHERE request_id=r.id AND platform=0 LIMIT 1) contact
    FROM help_requests r JOIN activity_board_messages b USING(game_mode)
    LEFT JOIN user_mappings u ON (r.source_platform=1 AND u.twitch_user_id=r.twitch_user_id)
       OR (r.source_platform=0 AND u.discord_user_id=r.discord_user_id AND u.twitch_link_verified_at IS NOT NULL)
    WHERE r.id=? AND coalesce(r.action_revision,0)=? AND r.state IN (0,1)`)
      .bind(requestId, revision)
      .first<AssignmentDetails>();
  if (!row || ((verb === "take" || verb === "manage") && interaction.messageId !== row.message_id))
    return privateReply(stale);
  const actor = interaction.discordUserId;
  const streamer = actor === communityConfig.discord.streamerUserId;
  if (isRetiredLogin(row.twitch_login)) {
    row.twitch_login = twitchName(row.twitch_login);
    if (!row.contact && (verb === "take" || verb === "ping"))
      return privateReply("This Twitch account is retired. Use /requests to review the booking.");
  }
  const override = row.leader !== null && row.leader !== actor;
  const title = `**${safeText(row.twitch_login, 55)}** · ${modeTitle(row.game_mode)} · ${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}`;
  if (override && !streamer) return privateReply(`${title} is with <@${row.leader}>.`);
  const control = (name: string) => `activity:${name}:${requestId}:${revision}`;
  if (verb !== "take" && !row.leader) return privateReply(stale);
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
  const { row, streamer, override } = details;
  const stale = staleAssignment;
  if (
    verb !== "take" &&
    verb !== "complete" &&
    verb !== "cancel" &&
    verb !== "release" &&
    verb !== "ping"
  )
    return privateReply(stale);
  if (verb === "take" && !row.contact && !streamer)
    return privateReply("Only the streamer can take a Twitch-only request.");
  if ((override || verb === "complete" || verb === "cancel") && confirmation !== "confirm") {
    return confirmAction(details, verb, panel);
  }
  if (verb === "ping") {
    if (!panel || (!row.contact && !streamer)) return privateReply(stale);
    return pingRequester(details, dependencies, panel);
  }
  return saveAssignment(details, dependencies, verb);
}

async function saveAssignment(
  details: Panel,
  dependencies: DiscordInteractionDependencies,
  verb: "take" | "complete" | "cancel" | "release",
) {
  const { row, interaction, streamer, title } = details;
  const { repository, changedAt, communityConfig } = dependencies;
  const actor = interaction.discordUserId;
  const stale = staleAssignment;
  const { requestId, revision } = details;
  const result = await executeDiscordMutation(
    { ...dependencies, deliveryId: interaction.interactionId, eventType: "activity:" + verb },
    () =>
      repository.changeAssignment({
        action: verb,
        mapId: row.map_id,
        requestId,
        revision,
        actor,
        streamer,
        now: changedAt.getTime(),
        recipientLimit: communityConfig.policies.recipientLimit,
      }),
  );
  if (result.outcome === "duplicate" || !result.value) return privateReply(stale);
  if (result.value === "at_capacity")
    return privateReply(
      "You already have four active requests across all modes. Complete or release one before taking another.",
    );
  refreshAfterRequestChange(dependencies);
  if (verb === "take") return Response.json({ type: 6 });
  const label = { complete: "Completed", release: "Released", cancel: "Canceled" }[verb];
  return privateReply(title + " · " + label, [], true);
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

interface Withdrawal {
  id: number;
  game_mode: number;
  map_id: string;
  objective: string;
  revision: number;
  group_id: number | null;
  staff_message_id: string | null;
}
function withdrawalTitle(row: Withdrawal) {
  return `${modeTitle(row.game_mode)} · ${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}`;
}
function withdrawalPage(results: Withdrawal[], start: number, update: boolean) {
  const buttons = results
    .slice(start, start + 10)
    .map((row) => button(withdrawalTitle(row), `withdraw:select:${row.id}:${row.revision}`));
  const components = [];
  for (let i = 0; i < buttons.length; i += 3)
    components.push({ type: 1, components: buttons.slice(i, i + 3) });
  if (results.length > 10)
    components.push({
      type: 1,
      components: [
        button("Previous", "withdraw:page:" + Math.max(0, start - 10), !start),
        button("Next", "withdraw:page:" + (start + 10), start + 10 >= results.length),
      ],
    });
  return Response.json({
    type: update ? 7 : 4,
    data: {
      content: "Which request do you want to cancel?",
      ...(update ? {} : { flags: 64 }),
      allowed_mentions: { parse: [] },
      components,
    },
  });
}

export function refreshAfterRequestChange(
  { context, communityConfig, changedAt, repository }: DiscordInteractionDependencies,
  row?: Pick<Withdrawal, "group_id" | "staff_message_id">,
) {
  context.waitUntilTask("discord.activity_update", async (background) => {
    const input = { environment: background, communityConfig, changedAt, context };
    const deliveries = await Promise.allSettled([
      publishActivity(background, communityConfig),
      synchronizeCanonicalBoard({ ...input, createIfMissing: false }),
    ]);
    if (row?.group_id && row.staff_message_id) {
      const raid = await repository.getRaid(row.group_id);
      if (!raid || raid.state === "canceled")
        await deleteRaidDetailMessage(input, row.staff_message_id);
      else await synchronizeRaidDetails({ ...input, repository, raid, reason: "refresh" });
    }
    const failed = deliveries.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  });
}

export async function withdrawRequest(
  interaction: DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
) {
  const { communityConfig, environment, changedAt, repository } = dependencies;
  if (interaction.channelId !== communityConfig.discord.requestChannelId)
    return privateReply("Use /cancel in the request channel.");
  const actor = interaction.discordUserId;
  const update = interaction.type === "message_component";
  const [, verb, id, version] = update ? interaction.customId.split(":") : [];
  const { results } =
    await environment.DB.prepare(`SELECT r.id,r.game_mode,r.map_id,r.objective,coalesce(r.action_revision,0) revision,
    m.group_id,g.staff_message_id FROM help_requests r LEFT JOIN raid_group_members m ON m.request_id=r.id AND m.state=0
    LEFT JOIN raid_groups g ON g.id=m.group_id WHERE r.id IN
      (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=?) ORDER BY r.id LIMIT 39`)
      .bind(actor)
      .all<Withdrawal>();
  if (!results.length) return privateReply("You have no open requests.", [], update);
  if (!update) observeViewerCommand(actor, dependencies);
  const single = !verb && results.length === 1;
  if ((!verb && !single) || verb === "page")
    return withdrawalPage(results, Number(id ?? 0), update);
  const row = single
    ? results[0]
    : results.find((item) => item.id === Number(id) && item.revision === Number(version));
  const stale = "Your requests changed. Open /cancel again.";
  if (!row) return privateReply(stale, [], true);
  if (single || verb === "select")
    return privateReply(
      `Permanently cancel **${withdrawalTitle(row)}**?\n${safeText(row.objective, 300)}`,
      [
        button("Confirm", `withdraw:confirm:${row.id}:${row.revision}`, false, 4),
        ...(single ? [] : [button("Back", "withdraw:page:0")]),
      ],
      update,
    );
  if (verb !== "confirm") return privateReply(stale, [], true);
  const result = await executeDiscordMutation(
    { ...dependencies, deliveryId: interaction.interactionId, eventType: "activity:withdraw" },
    () =>
      repository.changeAssignment({
        action: "withdraw",
        requestId: row.id,
        revision: row.revision,
        actor,
        streamer: false,
        now: changedAt.getTime(),
        recipientLimit: communityConfig.policies.recipientLimit,
      }),
  );
  if (result.outcome === "duplicate" || !result.value) return privateReply(stale, [], true);
  refreshAfterRequestChange(dependencies, row);
  return privateReply(`Canceled ${withdrawalTitle(row)}.`, [], true);
}
