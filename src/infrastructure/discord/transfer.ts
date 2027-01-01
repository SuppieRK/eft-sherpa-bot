import type { DiscordInteractionDependencies } from "../../index";
import { refreshAfterRequestChange, privateReply as reply } from "./activity-actions";
import { button, safeText } from "./activity-board";
import type {
  DiscordApplicationCommandInteraction,
  DiscordMessageComponentInteraction,
} from "./interactions";

type Interaction = DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction;
const stale = "The accounts changed. Start /transfer again.";
// Prefix searches are limited to five candidates. Never resolve a name directly into a transfer.
async function search(db: D1Database, query: string, to: string) {
  const prefix = `${query.replaceAll(/[!%_]/g, "!$&")}%`;
  const { results } = await db
    .prepare(`SELECT discord_user_id id,discord_display_name name,twitch_login login FROM users
 WHERE discord_user_id IN (
 SELECT discord_user_id FROM users WHERE discord_user_id=?1
 UNION SELECT discord_user_id FROM (SELECT discord_user_id FROM users WHERE discord_display_name LIKE ?2 ESCAPE '!' LIMIT 6)
 UNION SELECT discord_user_id FROM (SELECT discord_user_id FROM users WHERE twitch_login LIKE ?2 ESCAPE '!' LIMIT 6)
 UNION SELECT discord_user_id FROM (SELECT DISTINCT discord_user_id FROM help_requests WHERE in_game_name LIKE ?2 ESCAPE '!' LIMIT 6)
 ) AND discord_user_id<>?3 ORDER BY discord_user_id=?1 DESC,discord_user_id LIMIT 6`)
    .bind(query, prefix, to)
    .all<{ id: string; name: string | null; login: string | null }>();
  if (!results.length)
    return reply(
      "No matching old account. Try another Discord ID, name, Twitch login or EFT name.",
    );
  const first = results[0];
  if (first && (first.id === query || results.length === 1)) return preview(db, first.id, to);
  const choices = results.slice(0, 5);
  return reply(
    [
      "Select the old account. For more precise results, use its Discord ID.",
      ...choices.map(
        (row, i) =>
          `${i + 1}. <@${row.id}> · ${row.id} · ${safeText(row.name ?? "Unknown", 90)} · ${safeText(row.login ?? "No Twitch", 55)}`,
      ),
    ].join("\n"),
    choices.map((row, i) => button(String(i + 1), `transfer:pick:${row.id}:${to}`)),
  );
}
const snapshot = `SELECT u.discord_user_id id,u.twitch_user_id twitch,count(*) total,max(r.id) latest,
 sum(r.action_revision) revisions,sum(r.state=1) opened,max(iif(r.state=1,r.taken_by_discord_user_id,NULL)) leader
 FROM users u JOIN help_requests r USING(discord_user_id)
 WHERE u.discord_user_id IN (?1,?2) GROUP BY u.discord_user_id ORDER BY u.discord_user_id`;
const fingerprint = `SELECT json_group_array(json_object('id',id,'twitch',twitch,'total',total,
 'latest',latest,'revisions',revisions,'opened',opened,'leader',leader)) AS snapshot FROM (${snapshot})`;
interface Account {
  id: string;
  total: number;
  opened: number;
  leader: string | null;
}
async function inspect(db: D1Database, from: string, to: string) {
  const data = await db.prepare(fingerprint).bind(from, to).first<string>("snapshot");
  const accounts = JSON.parse(data ?? "[]") as Account[];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data ?? ""));
  const token = Array.from(new Uint8Array(digest, 0, 12), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    source: accounts.find((a) => a.id === from),
    target: accounts.find((a) => a.id === to),
    data,
    token,
  };
}
async function preview(db: D1Database, from: string, to: string) {
  const { source, target, token } = await inspect(db, from, to);
  if (!source) return reply(stale);
  const conflict = source.leader && target?.leader;
  return reply(
    `Move **${source.total} requests** (${source.opened} open) from <@${from}> (${from}) to <@${to}> (${to})?
The new account has ${target?.opened ?? 0} open requests. Its Twitch link and activity stay unchanged. This deletes the old profile and disconnects its Twitch account.${conflict ? " Both have a sherpa. This releases the old account’s assignment." : ""}`,
    [
      button("Confirm", `transfer:move:${from}:${to}:${token}`, false, 4),
      button("Back", "transfer:back"),
    ],
  );
}
async function move(
  deps: DiscordInteractionDependencies,
  interaction: Interaction,
  from: string,
  to: string,
  expected: string,
) {
  const db = deps.environment.DB;
  const { data, token, source, target } = await inspect(db, from, to);
  if (!source || expected !== token) return reply(stale);
  const now = deps.changedAt.getTime();
  // Check the preview again in the write transaction. Only the winning receipt
  // can create the new account and move history. Its delete trigger cleans up OAuth.
  const [receipt] = await db.batch([
    db
      .prepare(`INSERT OR IGNORE INTO event_receipts(platform,delivery_id,event_type,received_at,discord_mutation_status)
 SELECT 0,?3,'transfer',?4,1 WHERE (${fingerprint})=?5`)
      .bind(from, to, interaction.interactionId, now, data),
    // If the preview already includes the recipient, the next statement
    // consumes the receipt guard directly. Otherwise it consumes this insert.
    ...(target
      ? []
      : [
          db
            .prepare("INSERT OR IGNORE INTO users(discord_user_id) SELECT ? WHERE changes()=1")
            .bind(to),
        ]),
    db
      .prepare(`WITH busy AS MATERIALIZED (SELECT EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=?2 AND state=1 AND taken_by_discord_user_id IS NOT NULL) taken)
 UPDATE help_requests SET discord_user_id=?2,action_revision=action_revision+1,
 taken_by_discord_user_id=iif(state=1 AND (SELECT taken FROM busy),NULL,taken_by_discord_user_id),
 board_visible=CASE WHEN state=1 AND (SELECT taken FROM busy)=0 AND taken_by_discord_user_id IS NOT NULL THEN 1 END
 WHERE discord_user_id=?1 AND changes()=1`)
      .bind(from, to),
    db.prepare("DELETE FROM users WHERE discord_user_id=? AND changes()>0").bind(from),
    db
      .prepare(`INSERT INTO visibility SELECT ?1,
 (coalesce(last_active_at,0)>?2-3600000 AND NOT EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=?1 AND state=1 AND taken_by_discord_user_id IS NOT NULL)),0
 FROM users WHERE discord_user_id=?1 AND changes()=1`)
      .bind(to, now),
  ]);
  if (!receipt?.meta.changes) return reply(stale);
  refreshAfterRequestChange(deps);
  return reply(
    `Moved ${source.total} requests to <@${to}>. The old account is disconnected.`,
    [],
    true,
  );
}
export function transferRequests(interaction: Interaction, deps: DiscordInteractionDependencies) {
  const db = deps.environment.DB;
  if (interaction.type === "application_command") {
    const from = interaction.options.from?.trim().replace(/^@/, "");
    const to = interaction.memberId;
    if (!from || !to || from === to)
      return reply("Choose a different server member and enter the old account’s name or ID.");
    return search(db, from, to);
  }
  const [, action, from, to, token] = interaction.customId.split(":");
  if (!from || !to || from === to)
    return reply("No requests moved. Start /transfer again.", [], true);
  if (action === "pick") return preview(db, from, to);
  return action === "move" && token ? move(deps, interaction, from, to, token) : reply(stale);
}
