import { gameModeCode, parseGameMode } from "../../domain/game-mode";
import { resolveTarkovMap } from "../../domain/maps/catalog";
import type { DiscordInteractionDependencies } from "../../index";
import { refreshAfterRequestChange } from "./activity-actions";
import { type ActivityRow, button, modeTitle, requestDetails, safeText } from "./activity-board";
import type {
  DiscordApplicationCommandInteraction,
  DiscordMessageComponentInteraction,
} from "./interactions";
import { executeDiscordMutation } from "./mutation-lifecycle";

function reply(
  update: boolean,
  title: string,
  controls: ReturnType<typeof button>[],
  rows: unknown[] = [],
) {
  return Response.json({
    type: update ? 7 : 4,
    data: {
      flags: 32768 | (update ? 0 : 64),
      allowed_mentions: { parse: [] },
      components: [
        {
          type: 17,
          components: [{ type: 10, content: title }, ...rows, { type: 1, components: controls }],
        },
      ],
    },
  });
}
type ReviewRow = ActivityRow & { status: number };
function reviewDetails(keys: string) {
  return `SELECT p.*,iif(p.protected IS NULL,0,(SELECT status FROM open_request_review WHERE id=p.id)) status
    FROM (${requestDetails(keys)}) p`;
}
function describe(row: ReviewRow) {
  const contact = row.contact ? "<@" + row.contact + ">" : "Twitch only";
  const label = row.leader
    ? "With <@" + row.leader + ">"
    : ["", "", "In raid", "In review", "Reserved", "Busy elsewhere"][row.status];
  const status = label ? " · " + label : "";
  const relative = (ms: number) => "<t:" + Math.floor(ms / 1000) + ":R>";
  return `**${safeText(row.twitch_login, 48)}** · ${contact} · **${resolveTarkovMap(row.map_id)?.name ?? "Unknown map"}**${status}\n${safeText(row.objective, 150)}\nRequested ${relative(row.created_at)} · Last active ${row.active === null ? "N/A" : relative(row.active)}`;
}

type Cursor = { direction: "at" | "prev" | "next" | "first"; time: number; id: number };
async function readPage(db: D1Database, mode: number, cursor: Cursor) {
  const { direction, time, id } = cursor;
  const reverse = direction === "prev";
  const cmp = reverse ? "<" : ">";
  const dir = reverse ? "DESC" : "ASC";
  const order = ` ORDER BY created_at ${dir},id ${dir} LIMIT 11`;
  // Separate tied timestamps so even a page deep in a bulk import uses an index seek.
  const ranges = id
    ? [`created_at=?2 AND id${direction === "at" ? ">=" : cmp}?3`, `created_at${cmp}?2`]
    : ["1"];
  const keys =
    ranges
      .map(
        (range) => `SELECT * FROM (SELECT id,created_at FROM help_requests
   WHERE game_mode=?1 AND state IN (0,1) AND ${range}${order})`,
      )
      .join(" UNION ALL ") + order;
  const [counts, page] = await db.batch<
    { open_count: number; protected_count: number } & ReviewRow
  >([
    db
      .prepare("SELECT open_count,protected_count FROM activity_board_messages WHERE game_mode=?")
      .bind(mode),
    db
      .prepare(
        `/* d1:requests.page */ ${reviewDetails(keys)} ORDER BY p.created_at ${dir},p.id ${dir}`,
      )
      .bind(mode, ...(id ? [time, id] : [])),
  ]);
  const totals = counts?.results[0];
  if (!totals || !page) throw new Error("Missing request totals");
  const rows = page.results.slice(0, 10);
  const more = page.results.length > rows.length;
  if (reverse) rows.reverse();
  return { totals, rows, previous: reverse ? more : Boolean(id), next: reverse || more };
}

async function renderPage(
  db: D1Database,
  mode: number,
  cursor: Cursor,
  update: boolean,
  streamer: boolean,
  notice: string,
) {
  const prefix = "requests:" + mode + ":";
  const refresh = button("Refresh", prefix + "first");
  let page = await readPage(db, mode, cursor);
  if (!page.rows.length && cursor.id) {
    if (cursor.direction === "at") {
      page = await readPage(db, mode, { ...cursor, direction: "prev" });
      page.next = false;
    }
    if (!page.rows.length) page = await readPage(db, mode, { direction: "first", time: 0, id: 0 });
  }
  const { totals, rows } = page;
  const key = (row?: ActivityRow) => (row ? row.created_at + ":" + row.id : "0:0");
  const start = page.previous ? key(rows[0]) : "0:0";
  const items = rows.map((row) => {
    const text = { type: 10, content: describe(row) };
    return streamer
      ? {
          type: 9,
          components: [text],
          accessory: button(
            "Remove",
            prefix + "ask:" + start + ":" + row.id + ":" + row.revision,
            false,
            4,
          ),
        }
      : text;
  });
  return reply(
    update,
    `## ${modeTitle(mode)} · Requests\n${totals.open_count} open · ${totals.protected_count} reserved or in progress${notice}`,
    [
      button("Previous", prefix + "prev:" + key(rows[0]), !page.previous),
      refresh,
      button("Next", prefix + "next:" + key(rows.at(-1)), !page.next),
    ],
    items,
  );
}

function parseControl(control: string) {
  const valid =
    /^requests:[012]:(?:first|(?:prev|next|at):\d+:\d+|ask:\d+:\d+:\d+:\d+|remove:\d+:\d+:\d+:\d+:[0-5])$/.test(
      control,
    );
  if (!valid) return undefined;
  const [, modeCode, action, stamp = "0", anchor = "0", target = "0", version = "0", status] =
    control.split(":");
  const mode = Number(modeCode);
  const direction = action === "prev" || action === "next" || action === "first" ? action : "at";
  const cursor: Cursor = { direction, time: Number(stamp), id: Number(anchor) };
  const requestId = Number(target),
    revision = Number(version);
  if (![cursor.time, cursor.id, requestId, revision].every(Number.isSafeInteger)) return undefined;
  return { mode, cursor, requestId, revision, action, status: Number(status) };
}

export async function reviewRequests(
  interaction: DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
) {
  const {
    environment: { DB: db },
    communityConfig,
    changedAt,
    repository,
  } = dependencies;
  const actor = interaction.discordUserId;
  const streamer = actor === communityConfig.discord.streamerUserId;
  const update = "customId" in interaction;
  const invalid = () =>
    Response.json({ type: 4, data: { flags: 64, content: "Open /requests again." } });
  const control = update
    ? interaction.customId
    : "requests:" + gameModeCode(parseGameMode(interaction.options.mode) ?? "pve") + ":first";
  const selected = parseControl(control);
  if (!selected) return invalid();
  const { mode, cursor, action, requestId, revision } = selected;
  if (action !== "ask" && action !== "remove")
    return renderPage(db, mode, cursor, update, streamer, "");
  if (!streamer || !requestId) return invalid();
  let notice = "\nThe request changed. Nothing was removed.";
  if (action === "ask") {
    const back = button("Back", "requests:" + mode + ":at:" + cursor.time + ":" + cursor.id);
    const row = await db
      .prepare(
        reviewDetails(
          "SELECT id FROM help_requests WHERE id=? AND game_mode=? AND coalesce(action_revision,0)=? AND state IN (0,1)",
        ),
      )
      .bind(requestId, mode, revision)
      .first<ReviewRow>();
    if (row)
      return reply(
        true,
        `## Remove this ${modeTitle(mode)} request?\n${describe(row)}\nThis permanently cancels the request without notifying the requester.`,
        [button("Remove", control.replace(":ask:", ":remove:") + ":" + row.status, false, 4), back],
      );
  } else {
    const result = await executeDiscordMutation(
      { ...dependencies, deliveryId: interaction.interactionId, eventType: "requests:remove" },
      () =>
        repository.removeOpenRequest({
          status: selected.status,
          mode,
          requestId,
          revision,
          streamer,
          now: changedAt.getTime(),
        }),
    );
    if (result.outcome === "duplicate") return invalid();
    if (result.value) {
      refreshAfterRequestChange(dependencies, result.value);
      notice = "\nRequest removed.";
    }
  }

  return renderPage(db, mode, cursor, update, streamer, notice);
}
