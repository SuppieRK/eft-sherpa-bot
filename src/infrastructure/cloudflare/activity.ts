import { discoverActivityChannels, readChannelActivity } from "../discord/messages";
import { logDiagnostic } from "./diagnostics";
import type { CloudflareEnvironment } from "./environment";

export const ACTIVITY_WINDOW_MS = 60 * 60_000;

export async function recordActivity(
  db: D1Database,
  platform: 0 | 1,
  observations: Map<string, number>,
): Promise<boolean> {
  if (!observations.size) return false;
  const result = await db
    .prepare(`/* d1:activity.observe */ INSERT INTO recent_activity(platform,user_id,last_active_at)
    SELECT ?1, item.key, item.value FROM json_each(?2) item
    WHERE EXISTS (SELECT 1 FROM open_request_sources WHERE platform=?1 AND user_id=item.key)
    ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at
    WHERE last_active_at<excluded.last_active_at`)
    .bind(platform, JSON.stringify(Object.fromEntries(observations)))
    .run();
  return result.meta.changes > 0;
}

export async function sweepActivity(
  environment: CloudflareEnvironment,
  now: number,
  guildId: string,
) {
  const cutoff = now - ACTIVITY_WINDOW_MS;
  const channels = new Set(
    environment.DISCORD_ACTIVITY_CHANNEL_IDS === "*"
      ? await discoverActivityChannels(environment, guildId)
      : environment.DISCORD_ACTIVITY_CHANNEL_IDS?.split(",")
          .map((id) => id.trim())
          .filter((id) => /^\d{5,25}$/.test(id)),
  );
  const observations = new Map<string, number>();
  // Reserve subrequests for discovery and publication on the Free plan. Rotate large servers without storing a cursor.
  const sorted = [...channels].sort();
  const start = (Math.floor(now / 60_000) * 36) % Math.max(sorted.length, 1);
  const selected = sorted.slice(start).concat(sorted.slice(0, start)).slice(0, 36);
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
            if (at <= now && at > Math.max(cutoff, observations.get(author.id) ?? 0))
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
    .prepare(`DELETE FROM recent_activity WHERE (platform,user_id) IN
      (SELECT platform,user_id FROM recent_activity WHERE last_active_at<=? ORDER BY last_active_at LIMIT 100) RETURNING platform`)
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
