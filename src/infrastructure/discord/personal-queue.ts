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
// Discord allows 40 components and 4,000 characters in one message. A requester can book ten runs.
// Only a transferred or imported queue can be longer.
const SHOWN = 25;
const WITH_BUTTON = 12;
function heading(row: Booking) {
  const leader = row.taken_by_discord_user_id ? ` · With <@${row.taken_by_discord_user_id}>` : "";
  return `**${mapLabel(row)}** · ${modeTitle(row.game_mode)} · EFT **${safeText(row.in_game_name, 64)}** · <t:${Math.floor(row.created_at / 1000)}:R>${leader}`;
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
function render(rows: Booking[], update: boolean, editable: boolean, notice: string) {
  const visible = rows.slice(0, SHOWN);
  const empty = rows.length ? "" : "\nUse /request to book.";
  const hidden = rows.length > SHOWN ? `\nThis list shows the first ${SHOWN}.` : "";
  const title = `## Your open requests${notice}${empty}${hidden}`;
  const headings = visible.map(heading);
  // Reserve two line breaks per run, then share the remaining space between goals.
  const remaining = 4000 - title.length - headings.join("").length;
  const goal = Math.min(150, Math.floor(remaining / Math.max(1, visible.length)) - 2);
  const descriptions = visible.map((row, i) => `${headings[i]}\n${safeText(row.objective, goal)}`);
  const buttons = editable ? WITH_BUTTON : 0;
  const items: unknown[] = visible.slice(0, buttons).map((row, i) => ({
    type: 9,
    components: [{ type: 10, content: descriptions[i] }],
    accessory: button("Cancel", `queue:ask:${row.id}:${row.action_revision}`, false, 4),
  }));
  const others = descriptions.slice(buttons);
  if (others.length) items.push({ type: 10, content: others.join("\n") });
  return reply(update, title, items, []);
}
async function cancel(
  deps: DiscordInteractionDependencies,
  owner: string,
  action: string,
  id: number,
  revision: number,
) {
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(revision))
    return reply(true, "Open /queue again.", [], []);
  if (action === "ask") {
    const row = await deps.environment.DB.prepare(
      "SELECT * FROM help_requests WHERE id=? AND discord_user_id=? AND action_revision=? AND state=1",
    )
      .bind(id, owner, revision)
      .first<Booking>();
    if (row)
      return reply(
        true,
        `Cancel this request?\n${heading(row)}\n${safeText(row.objective, 150)}`,
        [],
        [
          button("Confirm", `queue:cancel:${id}:${revision}`, false, 4),
          button("Back", "queue:list"),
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
  const [, action, key, rev] = update ? interaction.customId.split(":") : [];
  const id = Number(key),
    revision = Number(rev);
  let notice = "";
  if (action === "ask" || action === "cancel") {
    if (!editable) return reply(true, "Use /queue in the request channel.", [], []);
    const result = await cancel(deps, owner, action, id, revision);
    if (typeof result !== "string") return result;
    notice = result;
  }
  const { results } = await deps.environment.DB.prepare(
    `SELECT * FROM help_requests WHERE discord_user_id=?1 AND state=1 AND taken_by_discord_user_id IS NOT NULL
 UNION ALL SELECT * FROM help_requests WHERE discord_user_id=?1 AND state=1 AND taken_by_discord_user_id IS NULL
 LIMIT ${SHOWN + 1}`,
  )
    .bind(owner)
    .all<Booking>();
  // The limit keeps the read small for a long transferred queue, so sort only the returned rows.
  results.sort(
    (a, b) =>
      Number(!a.taken_by_discord_user_id) - Number(!b.taken_by_discord_user_id) ||
      a.map_id.localeCompare(b.map_id) ||
      a.created_at - b.created_at ||
      a.id - b.id,
  );
  if (!update && results.length) observeViewerCommand(owner, deps);
  return render(results, update, editable, notice);
}
