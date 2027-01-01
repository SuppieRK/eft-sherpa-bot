import { discoverActivityChannels, readChannelActivity } from "../discord/messages";
import { logDiagnostic } from "./diagnostics";
import type { CloudflareEnvironment } from "./environment";

const ACTIVITY_WINDOW_MS = 60 * 60_000;
// Each renewal writes the user, its indexes and the staff lists. Limit an active chatter to one
// write per interval. Activity can expire early by less than this interval.
const ACTIVITY_RENEWAL_MS = 5 * 60_000;

export async function recordActivity(
  db: D1Database,
  platform: 0 | 1,
  observations: Map<string, number>,
  login?: string,
): Promise<boolean> {
  if (!observations.size) return false;
  const key = platform === 0 ? "discord_user_id" : "twitch_user_id";
  const result = await db
    .prepare(`/* d1:activity.observe */ UPDATE users SET last_active_at=item.value,expiry_processed=NULL
${platform === 1 ? ",twitch_login=coalesce(?2,twitch_login)" : ""}
FROM json_each(?1) item WHERE users.${key}=item.key AND coalesce(last_active_at,0)<=item.value-${ACTIVITY_RENEWAL_MS}
AND EXISTS(SELECT 1 FROM help_requests r WHERE r.discord_user_id=users.discord_user_id AND state=1)`)
    .bind(
      JSON.stringify(Object.fromEntries(observations)),
      ...(platform === 1 ? [login ?? null] : []),
    )
    .run();
  return result.meta.changes > 0;
}

export async function sweepActivity(
  environment: CloudflareEnvironment,
  now: number,
  guildId: string,
) {
  const cutoff = now - ACTIVITY_WINDOW_MS;
  const channels = new Set(await discoverActivityChannels(environment, guildId));
  // Bound message parsing on the Free plan. Rotate large servers without storing a cursor.
  const channelLimit = 18;
  const sorted = [...channels].sort((a, b) => a.localeCompare(b));
  const start = (Math.floor(now / 60_000) * channelLimit) % Math.max(sorted.length, 1);
  // Each run reads the same recent messages again. Look up only the authors since the last turn of
  // a channel, with a few minutes for late runs. Older messages were already observed.
  const turn = Math.ceil(sorted.length / channelLimit) * 60_000;
  const since = Math.max(cutoff, now - turn - ACTIVITY_RENEWAL_MS);
  const observations = new Map<string, number>();
  const selected = sorted.slice(start).concat(sorted.slice(0, start)).slice(0, channelLimit);
  for (let i = 0; i < selected.length; i += 5)
    // oxlint-disable-next-line no-await-in-loop -- Keep at most five message bodies in flight.
    await Promise.all(
      selected.slice(i, i + 5).map(async (channel) => {
        try {
          for (const { author, type, timestamp, webhook_id } of await readChannelActivity(
            environment,
            channel,
          )) {
            const at = Date.parse(timestamp);
            if (
              !author?.id ||
              author.bot ||
              author.system ||
              webhook_id ||
              (type !== 0 && type !== 19)
            )
              continue;
            if (at <= now && at > Math.max(since, observations.get(author.id) ?? 0))
              observations.set(author.id, at);
          }
        } catch {
          logDiagnostic("warn", "discord.activity_channel_failed");
        }
      }),
    );
  const db = environment.DB;
  await recordActivity(db, 0, observations);
  const expire = db
    .prepare(`UPDATE users SET expiry_processed=1 WHERE discord_user_id IN
      (SELECT discord_user_id FROM users WHERE expiry_processed IS NULL
       AND last_active_at<=? ORDER BY last_active_at LIMIT 100) RETURNING discord_user_id`)
    .bind(cutoff);
  const [expired] = await db.batch([
    expire,
    db
      .prepare(`DELETE FROM twitch_link_attempts WHERE discord_user_id IN
      (SELECT discord_user_id FROM twitch_link_attempts WHERE expires_at<=? ORDER BY expires_at LIMIT 100)`)
      .bind(now),
  ]);
  let count = expired?.results.length;
  for (let i = 1; i < 10 && count === 100; i++) {
    // oxlint-disable-next-line no-await-in-loop -- Drain only full batches, at most 1,000 observations per sweep.
    count = (await expire.all()).results.length;
  }
}
