import { env } from "cloudflare:workers";
import type { UserMapping } from "../../src/domain/sherpa-repository";

export async function seedUserMapping(input: UserMapping & { observedAt: Date }) {
  await env.DB.prepare(`INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,discord_display_name,in_game_name,created_at,updated_at)
    VALUES(?,?,?,?,?,?6,?6)`)
    .bind(
      input.twitchLogin,
      input.twitchUserId ?? null,
      input.discordUserId ?? null,
      input.discordDisplayName ?? null,
      input.inGameName ?? null,
      input.observedAt.getTime(),
    )
    .run();
}
