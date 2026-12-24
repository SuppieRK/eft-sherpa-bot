import { env } from "cloudflare:workers";
import { gameModeCode, type GameMode } from "../../src/domain/game-mode";

// Reproduce stored rows from before Discord verification became mandatory.
// Only tests for old data should use this. New bookings go through createRequest.
export async function seedLegacyBooking(
  input: {
    sourcePlatform: "discord" | "twitch";
    sourceDeliveryId: string;
    twitchLogin: string;
    twitchUserId?: string;
    discordUserId?: string;
    gameMode: GameMode;
    mapId: string;
    objective: string;
    inGameName?: string;
    observedAt: Date;
  },
  db = env.DB,
) {
  const platform = input.sourcePlatform === "discord" ? 0 : 1;
  const owner = platform === 0 ? input.discordUserId : input.twitchUserId;
  const at = input.observedAt.getTime();
  const [, booking] = await db.batch<{ id: number }>([
    db
      .prepare(`INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,in_game_name,created_at,updated_at,twitch_observed_at)
      VALUES(?1,?2,?3,?4,?5,?5,?6) ON CONFLICT(twitch_login) DO NOTHING`)
      .bind(
        input.twitchLogin,
        input.twitchUserId ?? null,
        input.discordUserId ?? null,
        input.inGameName ?? null,
        at,
        platform === 1 ? at : 0,
      ),
    db
      .prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,twitch_user_id,discord_user_id,in_game_name,
      game_mode,map_id,objective,state,created_at,updated_at,board_visible)
      VALUES(?,?,?,?,?,?,?,?,?,1,?10,?10,1) RETURNING id`)
      .bind(
        platform,
        input.sourceDeliveryId,
        input.twitchLogin,
        input.twitchUserId ?? null,
        input.discordUserId ?? null,
        input.inGameName ?? input.twitchLogin,
        gameModeCode(input.gameMode),
        input.mapId,
        input.objective,
        at,
      ),
    db
      .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(?,?,?)
      ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at,expiry_processed=NULL
      WHERE last_active_at<excluded.last_active_at`)
      .bind(platform, owner, at),
  ]);
  const row = booking?.results[0];
  if (!row) throw new Error("Missing legacy booking");
  return row.id;
}
