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
function render(
  rows: Booking[],
  update: boolean,
  editable: boolean,
  previous: boolean,
  reverse: boolean,
  notice: string,
) {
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
      notice = "\nThat request changed.";
    } else {
      const changed = await deps.repository.changeAssignment({
        action: "withdraw",
        actor: owner,
        requestId: id,
        revision,
        now: deps.changedAt.getTime(),
        streamer: false,
      });
      if (changed) refreshAfterRequestChange(deps);
      notice = changed ? "\nRequest canceled." : "\nThat request changed.";
    }
  }
  const reverse = action === "prev";
  const direction = reverse ? "DESC" : "ASC";
  const page = reverse || action === "next";
  const order = "taken_by_discord_user_id IS NULL,map_id,created_at,id";
  const sort = order
    .split(",")
    .map((key) => `${key} ${direction}`)
    .join(",");
  const boundary = page
    ? `AND (${order}) ${reverse ? "<" : ">"} (SELECT ${order} FROM help_requests WHERE id=? AND discord_user_id=?1 AND state=1)`
    : "";
  const { results } = await db
    .prepare(
      `SELECT * FROM help_requests WHERE discord_user_id=?1 AND state=1 ${boundary} ORDER BY ${sort} LIMIT 11`,
    )
    .bind(owner, ...(page ? [id] : []))
    .all<Booking>();
  if (!results.length && page)
    return reply(true, "Your queue changed.", [], [button("Refresh", "queue:first")]);
  if (!update && results.length) observeViewerCommand(owner, deps);
  return render(results, update, editable, page, reverse, notice);
}
