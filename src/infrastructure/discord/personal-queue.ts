import { resolveTarkovMap } from "../../domain/maps/catalog";
import type { DiscordInteractionDependencies } from "../../index";
import { observeViewerCommand, refreshAfterRequestChange } from "./activity-actions";
import { button, modeTitle, safeText } from "./activity-board";
import type {
  DiscordApplicationCommandInteraction,
  DiscordMessageComponentInteraction,
} from "./interactions";

interface Booking {
  id: number;
  action_revision: number;
  created_at: number;
  taken_by_discord_user_id: string | null;
  map_id: string;
  game_mode: number;
  objective: string;
  in_game_name: string;
}
function describe(row: Booking) {
  const leader = row.taken_by_discord_user_id ? ` · With <@${row.taken_by_discord_user_id}>` : "";
  return `**${modeTitle(row.game_mode)}** · EFT **${safeText(row.in_game_name, 128)}** · <t:${Math.floor(row.created_at / 1000)}:R>${leader}\n${safeText(row.objective, 150)}`;
}
function reply(
  update: boolean,
  content: string,
  items: unknown[],
  controls: ReturnType<typeof button>[],
) {
  const components: unknown[] = [{ type: 10, content }, ...items];
  if (controls.length) components.push({ type: 1, components: controls });
  return Response.json({
    type: update ? 7 : 4,
    data: {
      flags: 32768 | (update ? 0 : 64),
      allowed_mentions: { parse: [] },
      components: [{ type: 17, components }],
    },
  });
}
function mapLabel(row: Booking) {
  return resolveTarkovMap(row.map_id)?.name ?? row.map_id;
}
function fitQueue(rows: Booking[], editable: boolean) {
  const visible: Booking[] = [];
  let space = 3800,
    components = 34;
  for (const row of rows) {
    const newMap = row.map_id !== visible.at(-1)?.map_id;
    components -= (editable ? 3 : 1) + Number(newMap);
    space -= describe(row).length + (newMap ? mapLabel(row).length + 4 : 0);
    if (space < 0 || components < 0 || visible.length === 10) break;
    visible.push(row);
  }
  return visible;
}
function render(
  rows: Booking[],
  update: boolean,
  editable: boolean,
  previous: boolean,
  reverse: boolean,
  notice: string,
) {
  const visible = fitQueue(rows, editable);
  const more = visible.length < rows.length;
  if (reverse) visible.reverse();
  const items: unknown[] = [];
  for (const [i, row] of visible.entries()) {
    if (row.map_id !== visible[i - 1]?.map_id)
      items.push({ type: 10, content: `### ${mapLabel(row)}` });
    const text = { type: 10, content: describe(row) };
    items.push(
      editable
        ? {
            type: 9,
            components: [text],
            accessory: button("Cancel", `queue:ask:${row.id}:${row.action_revision}`, false, 4),
          }
        : text,
    );
  }
  const nav = (label: string, dir: string, row: Booking | undefined, enabled: boolean) =>
    button(label, `queue:${dir}:${row?.id ?? 0}`, !enabled);
  const controls =
    previous || more
      ? [
          nav("Previous", "prev", visible[0], reverse ? more : previous),
          button("Refresh", "queue:first"),
          nav("Next", "next", visible.at(-1), reverse || more),
        ]
      : [];
  return reply(
    update,
    `## Your open requests${notice}${items.length ? "" : "\nUse /request to book."}`,
    items,
    controls,
  );
}
async function cancel(
  db: D1Database,
  deps: DiscordInteractionDependencies,
  owner: string,
  action: string,
  id: number,
  revision: number,
) {
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(revision))
    return reply(true, "Open /queue again.", [], []);
  if (action === "ask") {
    const row = await db
      .prepare(
        "SELECT * FROM help_requests WHERE id=? AND discord_user_id=? AND action_revision=? AND state=1",
      )
      .bind(id, owner, revision)
      .first<Booking>();
    if (row)
      return reply(
        true,
        `Cancel your request for **${mapLabel(row)}**?\n${describe(row)}`,
        [],
        [
          button("Confirm", `queue:cancel:${id}:${revision}`, false, 4),
          button("Back", "queue:first"),
        ],
      );
    return "\nThat request changed.";
  }
  const changed = await deps.repository.changeAssignment({
    action: "withdraw",
    actor: owner,
    requestId: id,
    revision,
    now: deps.changedAt.getTime(),
    streamer: false,
  });
  if (changed) refreshAfterRequestChange(deps);
  return changed ? "\nRequest canceled." : "\nThat request changed.";
}
export async function personalQueue(
  interaction: DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction,
  deps: DiscordInteractionDependencies,
) {
  const update = interaction.type === "message_component";
  const editable = interaction.channelId === deps.communityConfig.discord.requestChannelId;
  const owner = interaction.discordUserId;
  const db = deps.environment.DB;
  const [, action, key, rev] = update ? interaction.customId.split(":") : [];
  const id = Number(key),
    revision = Number(rev);
  let notice = "";
  if (action === "ask" || action === "cancel") {
    if (!editable) return reply(true, "Use /queue in the request channel.", [], []);
    const result = await cancel(db, deps, owner, action, id, revision);
    if (typeof result !== "string") return result;
    notice = result;
  }
  const reverse = action === "prev";
  const page = reverse || action === "next";
  const results = await queueRows(db, owner, page ? id : undefined, reverse);
  if (!results.length && page)
    return reply(true, "Your queue changed.", [], [button("Refresh", "queue:first")]);
  if (!update && results.length) observeViewerCommand(owner, deps);
  return render(results, update, editable, page, reverse, notice);
}

async function queueRows(
  db: D1Database,
  owner: string,
  anchor: number | undefined,
  reverse: boolean,
) {
  const base = "FROM help_requests WHERE discord_user_id=?1 AND state=1";
  const order = "taken_by_discord_user_id IS NULL,map_id,created_at,id";
  if (!anchor)
    return (
      await db.prepare(`SELECT * ${base} ORDER BY ${order} LIMIT 11`).bind(owner).all<Booking>()
    ).results;
  const row = await db
    .prepare(`SELECT map_id,created_at,taken_by_discord_user_id ${base} AND id=?2`)
    .bind(owner, anchor)
    .first<Booking>();
  if (!row || row.taken_by_discord_user_id) return [];
  // A row-value comparison seeks by owner only on SQLite. Split ties into
  // disjoint ranges so imported queues cost the same near either end.
  const cmp = reverse ? "<" : ">";
  const dir = reverse ? " DESC" : " ASC";
  const sort = `map_id${dir},created_at${dir},id${dir} LIMIT 11`;
  const parts = [
    `map_id=?2 AND created_at=?3 AND id${cmp}?4`,
    `map_id=?2 AND created_at${cmp}?3`,
    `map_id${cmp}?2`,
  ].map(
    (range) =>
      `SELECT * FROM (SELECT * ${base} AND (taken_by_discord_user_id IS NULL)=1 AND ${range} ORDER BY ${sort})`,
  );
  if (reverse) parts.push(`SELECT * ${base} AND taken_by_discord_user_id IS NOT NULL`);
  const query = `SELECT * FROM (${parts.join(" UNION ALL ")}) ORDER BY taken_by_discord_user_id IS NULL${dir},${sort}`;
  return (await db.prepare(query).bind(owner, row.map_id, row.created_at, anchor).all<Booking>())
    .results;
}
