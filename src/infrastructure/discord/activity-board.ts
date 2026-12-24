import type { CommunityConfig } from "../../config/community";
import { gameModeFromCode, gameModeLabel } from "../../domain/game-mode";
import { resolveTarkovMap } from "../../domain/maps/catalog";
import { isRetiredLogin, twitchName } from "../../domain/user-identity";
import { logDiagnostic } from "../cloudflare/diagnostics";
import type { CloudflareEnvironment } from "../cloudflare/environment";
import type { DiscordApplicationCommandInteraction } from "./interactions";
import {
  createDiscordMessage,
  DiscordApiError,
  deleteDiscordMessage,
  discordMessageUrl,
  editDiscordMessageWithRetry,
  updateDiscordInteractionResponse,
} from "./messages";
import { discordReceipt } from "./mutation-lifecycle";

export interface ActivityRow {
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

export function safeText(value: string, limit: number) {
  const escaped = value.replaceAll(/\s+/gu, " ").replaceAll(/([\\`*_~|><[\]#])/g, String.raw`\$1`);
  return escaped.length > limit
    ? `${escaped
        .slice(0, limit - 1)
        .toWellFormed()
        .replace(/\\$/, "")}…`
    : escaped;
}

export function button(label: string, custom_id: string, disabled = false, style = 2) {
  return { type: 2, style, label, custom_id, disabled };
}

export function modeTitle(mode: number) {
  return gameModeLabel(gameModeFromCode(mode) ?? "pve");
}

export function requestHeader(row: ActivityRow) {
  const name = safeText(twitchName(row.twitch_login), 55);
  const contact = row.contact ? `**<@${row.contact}>**` : "Twitch only";
  const relative = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;
  return `**${name}** · ${contact} · ${relative(row.created_at)} · Last active ${row.active === null ? "N/A" : relative(row.active)}`;
}

export function openRequests(count: number) {
  return `${count} open sherpa ${count === 1 ? "request" : "requests"}`;
}

function activityTitle(board: Board, empty: boolean) {
  const { game_mode: mode, available_count, open_count } = board;
  let title = `## ${modeTitle(mode)}\n${openRequests(open_count)} · ${available_count} ready to take (requester active in the last hour)`;
  if (empty) {
    if (!open_count) title += "\nNo open requests.";
    else title += "\nNo requesters are currently available.";
  }
  return title;
}

function render(board: Board, rows: ActivityRow[], previousPage: boolean, nextPage: boolean) {
  const sections = [];
  for (const [i, row] of rows.entries()) {
    if (row.map_id !== rows[i - 1]?.map_id) {
      sections.push({
        type: 10,
        content: `### ${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}`,
      });
    }
    const retired = isRetiredLogin(row.twitch_login);
    const status = row.leader ? `With <@${row.leader}> · ` : "";
    const content = `${requestHeader(row)}\n${status}${safeText(row.objective, 155)}`;
    sections.push({
      type: 9,
      components: [{ type: 10, content }],
      accessory: button(
        row.leader ? "Manage" : "Take",
        `activity:${row.leader ? "manage" : "take"}:${row.id}:${row.revision}`,
        retired && !row.contact && !row.leader,
        row.leader ? 2 : 1,
      ),
    });
  }
  const { game_mode: mode, version } = board;
  const title = activityTitle(board, rows.length === 0);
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
  available_count: number;
  open_count: number;
  game_mode: number;
  version: number;
  message_id: string | null;
  anchor_map: string | null;
  anchor_time: number | null;
  anchor_id: number | null;
  direction: number;
  first_page?: string | null;
}

// Select the page rows themselves. D1 bills a second lookup by ID.
const DETAIL_COLUMNS =
  "id,map_id,created_at,objective,twitch_login,action_revision,taken_by_discord_user_id,source_platform,discord_user_id,twitch_user_id";
export const requestRows = (where: string) =>
  `SELECT ${DETAIL_COLUMNS} FROM help_requests WHERE ${where}`;

export function requestDetails(rows: string) {
  return `SELECT r.id,r.map_id,r.created_at,r.objective,coalesce(t.twitch_login,d.twitch_login,r.twitch_login) twitch_login,
    coalesce(r.action_revision,0) revision,r.taken_by_discord_user_id leader,
    iif(r.source_platform=0,r.discord_user_id,t.discord_user_id) contact,
    nullif(max(coalesce(discord.last_active_at,0),coalesce(twitch.last_active_at,0)),0) active
    FROM (${rows}) r
    LEFT JOIN user_mappings t ON r.source_platform=1 AND t.twitch_user_id=r.twitch_user_id AND t.twitch_link_verified_at IS NOT NULL
    LEFT JOIN user_mappings d ON r.source_platform=0 AND d.discord_user_id=r.discord_user_id AND d.twitch_link_verified_at IS NOT NULL
    LEFT JOIN recent_activity discord ON discord.platform=0 AND discord.user_id=iif(r.source_platform=0,r.discord_user_id,t.discord_user_id)
    LEFT JOIN recent_activity twitch ON twitch.platform=1 AND twitch.user_id=iif(r.source_platform=1,r.twitch_user_id,d.twitch_user_id)`;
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
      .map((range) => {
        const where = `game_mode=?1 AND board_visible=1 AND ${range}`;
        return `SELECT * FROM (${requestRows(where)}${order})`;
      })
      .join(" UNION ALL ") + order;
  const { results } = await db
    .prepare(`${requestDetails(ids)}
    ORDER BY r.map_id ${dir},r.created_at ${dir},r.id ${dir}`)
    .bind(
      board.game_mode,
      ...(board.anchor_id === null ? [] : [board.anchor_map, board.anchor_time, board.anchor_id]),
    )
    .all<ActivityRow>();
  return fitPage(board, results);
}

// The lease claim also returns the first page, from the same snapshot as its version.
const firstPageRows =
  requestDetails(`${requestRows("game_mode=activity_board_messages.game_mode AND board_visible=1")}
    ORDER BY map_id,created_at,id LIMIT 11`);
const firstPage = `iif(anchor_id IS NULL,(SELECT json_group_array(json_object('id',id,'map_id',map_id,'created_at',created_at,
  'objective',objective,'twitch_login',twitch_login,'revision',revision,'leader',leader,'contact',contact,'active',active))
  FROM (${firstPageRows} ORDER BY r.map_id,r.created_at,r.id)),NULL) first_page`;

function fitPage(board: Board, results: ActivityRow[]) {
  const reverse = board.direction < 0;
  // Discord counts the container, title, action row and three navigation buttons.
  // Fit each heading and its first request together, including on backwards seeks.
  let remaining = 40 - 6;
  const rows: ActivityRow[] = [];
  for (const row of results) {
    remaining -= row.map_id === rows.at(-1)?.map_id ? 3 : 4;
    if (remaining < 0 || rows.length === 10) break;
    rows.push(row);
  }
  const more = results.length > rows.length;
  if (reverse) rows.reverse();
  return {
    rows,
    previous: reverse ? more : board.anchor_id !== null,
    next: reverse ? board.anchor_id !== null : more,
  };
}

// Discord preserves creation order. Keep the public messages and private links in the same order.
const modeOrder = [2, 0, 1];
function compareModes(a: { game_mode: number }, b: { game_mode: number }) {
  return modeOrder.indexOf(a.game_mode) - modeOrder.indexOf(b.game_mode);
}

// Discord appends replacement posts. Reuse the three positions without moving page cursors.
async function restorePostOrder(db: D1Database) {
  const { results } = await db
    .prepare(`SELECT game_mode,message_id FROM activity_board_messages
 WHERE message_id IS NOT NULL ORDER BY length(message_id),message_id`)
    .all<{ game_mode: number; message_id: string }>();
  if (
    results.length !== modeOrder.length ||
    results.every((row, i) => row.game_mode === modeOrder[i])
  )
    return false;
  const ids = JSON.stringify(results.map((row) => row.message_id));
  // Fence competing repairs and release the unique IDs together before reassigning them.
  const [cleared] = await db.batch([
    db
      .prepare(`UPDATE activity_board_messages SET message_id=NULL,version=version+1
 WHERE (SELECT count(*) FROM activity_board_messages WHERE message_id IN (SELECT value FROM json_each(?))
 AND lease_token IS NULL)=3`)
      .bind(ids),
    db
      .prepare(`UPDATE activity_board_messages SET message_id=(SELECT value FROM json_each(?)
 WHERE key=(SELECT key FROM json_each(?) WHERE value=game_mode)) WHERE changes()=3`)
      .bind(ids, JSON.stringify(modeOrder)),
  ]);
  return cleared?.meta.changes === 3;
}

export async function openActivity(
  environment: CloudflareEnvironment,
  config: CommunityConfig,
  interaction: DiscordApplicationCommandInteraction,
) {
  const db = environment.DB;
  const { staffChannelId, guildId } = config.discord;
  let boards = await publishActivity(environment, config, true, interaction.interactionId);
  if (!boards) return;
  if (boards.length < modeOrder.length) {
    ({ results: boards } = await db
      .prepare(
        "SELECT game_mode,message_id FROM activity_board_messages WHERE message_id IS NOT NULL",
      )
      .all<{ game_mode: number; message_id: string }>());
  }
  const links = boards
    .toSorted(compareModes)
    .map(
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

async function currentPage(db: D1Database, board: Board) {
  let current = board.first_page
    ? fitPage(board, JSON.parse(board.first_page) as ActivityRow[])
    : await page(db, board);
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
  return current;
}

async function writePost(
  environment: CloudflareEnvironment,
  channel: string,
  board: Board,
  leaseUntil: number,
) {
  const db = environment.DB;
  const current = await currentPage(db, board);
  const payload = render(board, current.rows, current.previous, current.next);
  if (board.message_id) {
    try {
      await editDiscordMessageWithRetry(
        environment,
        channel,
        board.message_id,
        payload,
        leaseUntil,
      );
    } catch (error) {
      if (!(error instanceof DiscordApiError && error.status === 404)) throw error;
      board.message_id = null;
    }
  }
  if (board.message_id) return { id: board.message_id, created: false };
  const { id } = await createDiscordMessage(environment, channel, payload);
  return { id, created: true };
}

type Posted = { game_mode: number; message_id: string };

async function claimBoards(db: D1Database, token: string, leaseUntil: number, opened?: string) {
  const claim = db
    .prepare(`/* d1:board.claim */ UPDATE activity_board_messages SET lease_token=?1,lease_until=?2,version=version+(version=rendered)
    WHERE ${opened ? "changes()=1" : "rendered<version"} AND (lease_until IS NULL OR lease_until<=?3) RETURNING *,${firstPage}`)
    .bind(token, leaseUntil, Date.now());
  if (!opened) return (await claim.all<Board>()).results;
  const [receipt, claimed] = await db.batch<Board>([discordReceipt(db, opened, "activity"), claim]);
  if (!receipt?.meta.changes) return undefined;
  return claimed?.results;
}

export async function publishActivity(
  environment: CloudflareEnvironment,
  config: CommunityConfig,
  retry = true,
  opened?: string,
): Promise<Posted[] | undefined> {
  const db = environment.DB;
  const channel = config.discord.staffChannelId;
  const token = crypto.randomUUID();
  const leaseUntil = Date.now() + ACTIVITY_LEASE_MS;
  const results = await claimBoards(db, token, leaseUntil, opened);
  if (!results) return undefined;
  if (!results.length) return [];
  const posted: Posted[] = [];
  let changed = false;
  const firstPublication =
    results.length === modeOrder.length && results.every((board) => !board.message_id);
  let replacement = false;
  const publish = async (board: Board) => {
    let created: string | undefined;
    try {
      const post = await writePost(environment, channel, board, leaseUntil);
      if (post.created) created = post.id;
      const saved = await db
        // Naming message_id rewrites its unique index, so do that only for a new post.
        .prepare(`UPDATE activity_board_messages SET ${post.created ? "message_id=?1," : ""}rendered=iif(rendered=0 AND version<>?2,0,?2),lease_until=NULL,lease_token=NULL,
        direction=CASE WHEN version=?2 THEN ?3 ELSE direction END,anchor_id=CASE WHEN version=?2 THEN ?4 ELSE anchor_id END
        WHERE game_mode=?5 AND lease_token=?6 AND ?1 IS NOT NULL RETURNING version`)
        .bind(post.id, board.version, board.direction, board.anchor_id, board.game_mode, token)
        .first<number>("version");
      if (saved === null) throw new Error("Lost publication lease");
      posted.push({ game_mode: board.game_mode, message_id: post.id });
      if (created && !firstPublication) replacement = true;
      if (saved !== board.version) changed = true;
    } catch (error) {
      logDiagnostic("warn", "discord.activity_publish_failed", {
        mode: board.game_mode,
        status: error instanceof DiscordApiError ? error.status : null,
      });
      const stored = await db
        .prepare(`UPDATE activity_board_messages SET
          lease_token=iif(lease_token=?1,NULL,lease_token),lease_until=iif(lease_token=?1,NULL,lease_until),
          version=version+(version=rendered) WHERE game_mode=?2 RETURNING message_id`)
        .bind(token, board.game_mode)
        .first<{ message_id: string | null }>();
      if (created && stored && stored.message_id !== created)
        await deleteDiscordMessage(environment, channel, created);
    }
  };
  if (results.some((board) => !board.message_id)) {
    for (const board of results.toSorted(compareModes)) {
      // oxlint-disable-next-line no-await-in-loop -- At most three new Discord posts must arrive in mode order.
      await publish(board);
    }
  } else await Promise.all(results.map(publish));
  if (replacement && (await restorePostOrder(db))) {
    posted.length = 0;
    changed = true;
  }
  // Drain one concurrent change. The next scheduled sweep handles further churn.
  if (changed && retry) {
    await publishActivity(environment, config, false);
    return [];
  }
  return posted;
}

export async function navigateActivity(
  db: D1Database,
  action: string,
  mode: number,
  version: number,
  messageId: string,
  interactionId: string,
) {
  const board = await db
    .prepare(
      "SELECT * FROM activity_board_messages WHERE game_mode=? AND message_id=? AND rendered=? AND rendered>0",
    )
    .bind(mode, messageId, version)
    .first<Board>();
  if (!board) return false;
  const direction = action === "prev" ? -1 : 1;
  let anchor: ActivityRow | undefined;
  if (action !== "refresh") {
    const current = await page(db, board);
    if (!(direction === 1 ? current.next : current.previous)) return false;
    anchor = current.rows.at(direction === 1 ? -1 : 0);
  }
  // Activity can queue a redraw without invalidating the displayed controls.
  // Consume the displayed version once so two clicks cannot advance two pages.
  const [, changed] = await db.batch([
    discordReceipt(db, interactionId, "activity:page"),
    db
      .prepare(`UPDATE activity_board_messages SET direction=?,anchor_map=?,anchor_time=?,anchor_id=?,version=version+1,rendered=0
    WHERE game_mode=? AND message_id=? AND rendered=? AND changes()=1`)
      .bind(
        direction,
        anchor?.map_id ?? null,
        anchor?.created_at ?? null,
        anchor?.id ?? null,
        mode,
        messageId,
        version,
      ),
  ]);
  return changed?.meta.changes === 1;
}

export const ACTIVITY_LEASE_MS = 30000;
