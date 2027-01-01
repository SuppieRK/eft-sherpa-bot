import { env } from "cloudflare:workers";
import { type GameMode, gameModeCode } from "../../src/domain/game-mode";
export async function seedBooking(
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
  const owner = input.discordUserId ?? input.twitchUserId ?? input.twitchLogin;
  const at = input.observedAt.getTime();
  const [, booking] = await db.batch<{ id: number }>([
    db
      .prepare(`INSERT INTO users(discord_user_id,twitch_login,twitch_user_id,twitch_prompted,last_active_at)
 VALUES(?1,?2,?3,1,?4) ON CONFLICT(discord_user_id) DO UPDATE SET last_active_at=max(last_active_at,?4),expiry_processed=NULL`)
      .bind(owner, input.twitchUserId ? input.twitchLogin : null, input.twitchUserId ?? null, at),
    db
      .prepare(`INSERT INTO help_requests(discord_user_id,source_delivery_id,in_game_name,game_mode,map_id,objective,created_at,updated_at,board_visible)
 VALUES(?,?,?,?,?,?,?7,?7,1) RETURNING id`)
      .bind(
        owner,
        input.sourceDeliveryId,
        input.inGameName ?? input.twitchLogin,
        gameModeCode(input.gameMode),
        input.mapId,
        input.objective,
        at,
      ),
  ]);
  const row = booking?.results[0];
  if (!row) throw new Error("Missing booking");
  return row.id;
}
