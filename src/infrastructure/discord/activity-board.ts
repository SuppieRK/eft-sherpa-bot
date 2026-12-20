import type { CommunityConfig } from "../../config/community";
import { gameModeFromCode, gameModeLabel } from "../../domain/game-mode";
import { resolveTarkovMap } from "../../domain/maps/catalog";
import type { DiscordInteractionDependencies } from "../../index";
import { logDiagnostic } from "../cloudflare/diagnostics";
import type { CloudflareEnvironment } from "../cloudflare/environment";
import { sendTwitchChatMessage } from "../twitch/twitch-api";
import type {
  DiscordApplicationCommandInteraction,
  DiscordMessageComponentInteraction,
} from "./interactions";
import {
  createDiscordMessage,
  DiscordApiError,
  deleteDiscordMessage,
  discordMessageUrl,
  updateDiscordInteractionResponse,
  updateDiscordMessage,
} from "./messages";
import { executeDiscordMutation } from "./mutation-lifecycle";
import {
  deleteRaidDetailMessage,
  synchronizeCanonicalBoard,
  synchronizeRaidDetails,
} from "./raid-messages";

interface ActivityRow {
  id: number;
  revision: number;
  map_id: string;
  created_at: number;
  twitch_login: string;
  contact: string | null;
  objective: string;
  leader: string | null;
  active: number | null;
}

function safeText(value: string, limit: number) {
  const escaped = value.replaceAll(/\s+/gu, " ").replaceAll(/([\\`*_~|><[\]#])/g, "\\$1");
  return escaped.length > limit
    ? escaped
        .slice(0, limit - 1)
        .toWellFormed()
        .replace(/\\$/, "") + "…"
    : escaped;
}

function button(label: string, custom_id: string, disabled = false, style = 2) {
  return { type: 2, style, label, custom_id, disabled };
}

function modeTitle(mode: number) {
  return gameModeLabel(gameModeFromCode(mode) ?? "pve");
}

function render(
  mode: number,
  version: number,
  rows: ActivityRow[],
  previousPage: boolean,
  nextPage: boolean,
) {
  let previous = "";
  const sections = rows.map((row) => {
    const heading =
      row.map_id === previous ? "" : `### ${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}\n`;
    previous = row.map_id;
    const contact = row.contact ? ` · <@${row.contact}>` : " · Twitch only";
    const status = row.leader
      ? `With <@${row.leader}>`
      : `<t:${Math.floor((row.active ?? row.created_at) / 1000)}:R>`;
    const content = `${heading}**${safeText(row.twitch_login, 55)}**${contact} · ${status}\n${safeText(row.objective, 155)}`;
    return {
      type: 9,
      components: [{ type: 10, content }],
      accessory: button(
        row.leader ? "Manage" : "Take",
        `activity:${row.leader ? "manage" : "take"}:${row.id}:${row.revision}`,
        false,
        row.leader ? 2 : 1,
      ),
    };
  });
  const title = `## ${modeTitle(mode)} · Activity${rows.length ? "" : "\nNo active requests."}`;
  return {
    flags: 32768,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 17,
        components: [
          { type: 10, content: title },
          ...sections,
          {
            type: 1,
            components: [
              button("Previous", `activity:prev:${mode}:${version}`, !previousPage),
              button("Refresh", `activity:refresh:${mode}:${version}`),
              button("Next", `activity:next:${mode}:${version}`, !nextPage),
            ],
          },
        ],
      },
    ],
  };
}

interface Board {
  game_mode: number;
  version: number;
  message_id: string | null;
  anchor_map: string | null;
  anchor_time: number | null;
  anchor_id: number | null;
  direction: number;
}

async function page(db: D1Database, board: Board) {
  const reverse = board.direction < 0;
  const cmp = reverse ? "<" : ">";
  const dir = reverse ? "DESC" : "ASC";
  const order = ` ORDER BY map_id ${dir},created_at ${dir},id ${dir} LIMIT 11`;
  // Three disjoint seeks keep ties at one timestamp bounded, even on deep pages.
  const ranges =
    board.anchor_id === null
      ? ["1"]
      : [
          `map_id=?2 AND created_at=?3 AND id${cmp}?4`,
          `map_id=?2 AND created_at${cmp}?3`,
          `map_id${cmp}?2`,
        ];
  const ids =
    ranges
      .map(
        (range) => `SELECT * FROM (SELECT id,map_id,created_at FROM help_requests
    WHERE game_mode=?1 AND board_visible=1 AND ${range}${order})`,
      )
      .join(" UNION ALL ") + order;
  const { results } = await db
    .prepare(`SELECT r.id,r.map_id,r.created_at,r.objective,r.twitch_login,
    coalesce(r.action_revision,0) revision,r.taken_by_discord_user_id leader,
    (SELECT user_id FROM open_request_sources WHERE request_id=r.id AND platform=0 LIMIT 1) contact,
    (SELECT max(last_active_at) FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=r.id) active
    FROM (${ids}) p JOIN help_requests r ON r.id=p.id
    ORDER BY p.map_id ${dir},p.created_at ${dir},p.id ${dir}`)
    .bind(
      board.game_mode,
      ...(board.anchor_id === null ? [] : [board.anchor_map, board.anchor_time, board.anchor_id]),
    )
    .all<ActivityRow>();
  const more = results.length > 10;
  const rows = results.slice(0, 10);
  if (reverse) rows.reverse();
  return {
    rows,
    previous: reverse ? more : board.anchor_id !== null,
    next: reverse ? board.anchor_id !== null : more,
  };
}

export async function openActivity(
  environment: CloudflareEnvironment,
  config: CommunityConfig,
  interaction: DiscordApplicationCommandInteraction,
) {
  const db = environment.DB;
  const { staffChannelId, guildId } = config.discord;
  await db
    .prepare("INSERT OR IGNORE INTO activity_board_messages(game_mode) VALUES (2),(1),(0)")
    .run();
  await publishActivity(environment, config);
  const boards = await db
    .prepare(
      "SELECT game_mode,message_id FROM activity_board_messages WHERE message_id IS NOT NULL ORDER BY game_mode DESC",
    )
    .all<{ game_mode: number; message_id: string }>();
  const links = boards.results.map(
    (row) =>
      `[${modeTitle(row.game_mode)}](${discordMessageUrl(guildId, staffChannelId, row.message_id)})`,
  );
  await updateDiscordInteractionResponse(
    environment,
    interaction.applicationId,
    interaction.interactionToken,
    {
      content: links.join(" · ") || "The boards are opening. Try /activity again.",
      allowed_mentions: { parse: [] },
    },
  );
}

export async function publishActivity(environment: CloudflareEnvironment, config: CommunityConfig) {
  const db = environment.DB;
  const channel = config.discord.staffChannelId;
  const token = crypto.randomUUID();
  const { results } = await db
    .prepare(`UPDATE activity_board_messages SET lease_token=?,lease_until=?
    WHERE rendered<version AND (lease_until IS NULL OR lease_until<=?) RETURNING *`)
    .bind(token, Date.now() + 30000, Date.now())
    .all<Board>();
  await Promise.all(
    results.map(async (board) => {
      let created: string | undefined;
      try {
        let current = await page(db, board);
        if (!current.rows.length && board.anchor_id !== null) {
          board.direction *= -1;
          board.anchor_id -= board.direction;
          current = await page(db, board);
          if (!current.rows.length) {
            board.anchor_id = null;
            board.direction = 1;
            current = await page(db, board);
          } else if (board.direction === -1) current.next = false;
          else current.previous = false;
        }
        const payload = render(
          board.game_mode,
          board.version,
          current.rows,
          current.previous,
          current.next,
        );
        if (board.message_id) {
          try {
            await updateDiscordMessage(environment, channel, board.message_id, payload);
          } catch (error) {
            if (!(error instanceof DiscordApiError && error.status === 404)) throw error;
            board.message_id = null;
          }
        }
        if (!board.message_id) {
          created = (await createDiscordMessage(environment, channel, payload)).id;
          board.message_id = created;
        }
        const saved = await db
          .prepare(`UPDATE activity_board_messages SET message_id=?,rendered=?,lease_until=NULL,lease_token=NULL,
        direction=?,anchor_id=? WHERE game_mode=? AND lease_token=?`)
          .bind(
            board.message_id,
            board.version,
            board.direction,
            board.anchor_id,
            board.game_mode,
            token,
          )
          .run();
        if (!saved.meta.changes && created)
          await deleteDiscordMessage(environment, channel, created);
      } catch {
        logDiagnostic("warn", "discord.activity_publish_failed");
        await db
          .prepare(
            "UPDATE activity_board_messages SET lease_token=NULL,lease_until=NULL WHERE game_mode=? AND lease_token=?",
          )
          .bind(board.game_mode, token)
          .run();
      }
    }),
  );
}

export async function navigateActivity(
  db: D1Database,
  action: string,
  mode: number,
  version: number,
  messageId: string,
) {
  const board = await db
    .prepare(
      "SELECT * FROM activity_board_messages WHERE game_mode=? AND message_id=? AND rendered=? AND version=?",
    )
    .bind(mode, messageId, version, version)
    .first<Board>();
  if (!board) return false;
  const direction = action === "prev" ? -1 : 1;
  let anchor: ActivityRow | undefined;
  if (action !== "refresh") {
    const current = await page(db, board);
    if (!(direction === 1 ? current.next : current.previous)) return false;
    anchor = current.rows.at(direction === 1 ? -1 : 0);
  }
  const changed = await db
    .prepare(`UPDATE activity_board_messages SET direction=?,anchor_map=?,anchor_time=?,anchor_id=?,version=version+1
    WHERE game_mode=? AND message_id=? AND version=?`)
    .bind(
      direction,
      anchor?.map_id ?? null,
      anchor?.created_at ?? null,
      anchor?.id ?? null,
      mode,
      messageId,
      version,
    )
    .run();
  return changed.meta.changes === 1;
}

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

export async function activityAction(
  interaction: DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
) {
  const { environment, communityConfig, repository, context, changedAt } = dependencies;
  const [, verb, id, version, confirmation, panel] = interaction.customId.split(":");
  const requestId = Number(id),
    revision = Number(version);
  const stale = "This request changed. Use the current activity board.";
  if (!Number.isSafeInteger(requestId) || !Number.isSafeInteger(revision))
    return privateReply(stale);
  const row =
    await environment.DB.prepare(`SELECT r.game_mode,r.map_id,r.twitch_login,r.objective,r.notes,r.in_game_name,
    r.taken_by_discord_user_id leader,b.message_id,
    (SELECT user_id FROM open_request_sources WHERE request_id=r.id AND platform=0 LIMIT 1) contact
    FROM help_requests r JOIN activity_board_messages b USING(game_mode)
    WHERE r.id=? AND coalesce(r.action_revision,0)=? AND r.state IN (0,1)`)
      .bind(requestId, revision)
      .first<
        ActivityRow & {
          game_mode: number;
          message_id: string;
          notes: string | null;
          in_game_name: string;
        }
      >();
  if (!row || ((verb === "take" || verb === "manage") && interaction.messageId !== row.message_id))
    return privateReply(stale);
  const actor = interaction.discordUserId;
  const streamer = actor === communityConfig.discord.streamerUserId;
  const override = row.leader !== null && row.leader !== actor;
  const title = `**${safeText(row.twitch_login, 55)}** · ${modeTitle(row.game_mode)} · ${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}`;
  if (override && !streamer) return privateReply(`${title} is with <@${row.leader}>.`);
  const control = (name: string) => `activity:${name}:${requestId}:${revision}`;
  if (verb !== "take" && !row.leader) return privateReply(stale);
  if (verb === "manage" || verb === "back") {
    const details = [
      title,
      `Sherpa <@${row.leader}> · EFT ${safeText(row.in_game_name, 130)}`,
      safeText(row.objective, 300),
      safeText(row.notes ?? "", 500),
      streamer ? "Ping sends to Discord and Twitch." : "Ping sends to Discord.",
    ]
      .filter(Boolean)
      .join("\n");
    return privateReply(
      details,
      [
        button(
          "Ping",
          control("ping") + ":send:" + interaction.interactionId,
          !row.contact && !streamer,
        ),
        button("Complete", control("complete"), false, 3),
        button("Release", control("release")),
        button("Cancel request", control("cancel"), false, 4),
      ],
      verb === "back",
    );
  }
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
  if (verb === "ping") {
    if (!panel || (!row.contact && !streamer)) return privateReply(stale);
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
      const discord = createDiscordMessage(background, communityConfig.discord.requestChannelId, {
        content: `${row.contact ? `<@${row.contact}>` : safeText(row.twitch_login, 55)} · ${call}`,
        allowed_mentions: { parse: [], users: row.contact ? [row.contact] : [] },
      });
      const twitch = streamer
        ? sendTwitchChatMessage(background, communityConfig.twitch, {
            broadcasterId: communityConfig.twitch.broadcasterUserId,
            message: `@${row.twitch_login} Your sherpa (Discord ${row.leader}) is ready for ${map}. Check Discord.`,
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
              components: [
                button("Ping", interaction.customId, true),
                button("Complete", control("complete"), false, 3),
                button("Release", control("release")),
                button("Cancel request", control("cancel"), false, 4),
              ],
            },
          ],
        },
      );
    });
    return Response.json({ type: 6 });
  }
  const result = await executeDiscordMutation(
    { ...dependencies, deliveryId: interaction.interactionId, eventType: "activity:" + verb },
    () =>
      repository.changeAssignment({
        action: verb,
        requestId,
        revision,
        actor,
        streamer,
        now: changedAt.getTime(),
        recipientLimit: communityConfig.policies.recipientLimit,
      }),
  );
  if (result.outcome === "duplicate" || !result.value) return privateReply(stale);
  context.waitUntilTask("discord.activity_update", async (background) => {
    await Promise.all([
      publishActivity(background, communityConfig),
      synchronizeCanonicalBoard({
        environment: background,
        communityConfig,
        changedAt,
        context,
        createIfMissing: false,
      }),
    ]);
  });
  return verb === "take"
    ? Response.json({ type: 6 })
    : privateReply(
        `${title} · ${verb === "complete" ? "Completed" : verb === "release" ? "Released" : "Canceled"}`,
        [],
        true,
      );
}

export async function withdrawRequest(
  interaction: DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
) {
  const { communityConfig, environment, context, changedAt, repository } = dependencies;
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
      .all<{
        id: number;
        game_mode: number;
        map_id: string;
        objective: string;
        revision: number;
        group_id: number | null;
        staff_message_id: string | null;
      }>();
  if (!results.length) return privateReply("You have no open requests.", [], update);
  const title = (row: (typeof results)[number]) =>
    `${modeTitle(row.game_mode)} · ${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}`;
  if (!verb || verb === "page") {
    const start = Number(id ?? 0);
    const buttons = results
      .slice(start, start + 10)
      .map((row) => button(title(row), `withdraw:select:${row.id}:${row.revision}`));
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
  const row = results.find((item) => item.id === Number(id) && item.revision === Number(version));
  const stale = "Your requests changed. Open /cancel again.";
  if (!row) return privateReply(stale, [], true);
  if (verb === "select")
    return privateReply(
      `Permanently cancel **${title(row)}**?\n${safeText(row.objective, 300)}`,
      [
        button("Confirm", `withdraw:confirm:${id}:${version}`, false, 4),
        button("Back", "withdraw:page:0"),
      ],
      true,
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
  context.waitUntilTask("discord.withdraw", async (background) => {
    const input = { environment: background, communityConfig, changedAt, context };
    await Promise.all([
      publishActivity(background, communityConfig),
      synchronizeCanonicalBoard({ ...input, createIfMissing: false }),
    ]);
    if (row.group_id && row.staff_message_id) {
      const raid = await repository.getRaid(row.group_id);
      if (!raid || raid.state === "canceled")
        await deleteRaidDetailMessage(input, row.staff_message_id);
      else await synchronizeRaidDetails({ ...input, repository, raid, reason: "refresh" });
    }
  });
  return privateReply(`Canceled ${title(row)}.`, [], true);
}
