import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const db = env.DB;
async function book(taken: string | null) {
  await db.batch([
    db.prepare(
      "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,twitch_link_verified_at,created_at,updated_at) VALUES('v','t','d',1,1,1)",
    ),
    db.prepare(
      "INSERT INTO help_requests(source_platform,source_delivery_id,discord_user_id,twitch_user_id,twitch_login,in_game_name,game_mode,map_id,objective,state,created_at,updated_at) VALUES(0,'x','d','t','v','P',2,'woods','x',1,1,1)",
    ),
  ]);
  if (taken)
    await db
      .prepare("UPDATE help_requests SET taken_by_discord_user_id=?,action_revision=1")
      .bind(taken)
      .run();
}
const state = () =>
  db
    .prepare("SELECT state,taken_by_discord_user_id,action_revision,updated_at FROM help_requests")
    .first();

it.each(["take", "release", "complete", "cancel", "withdraw", "remove"] as const)(
  "applies a repeated %s once without a receipt",
  async (action) => {
    await book(action === "take" || action === "withdraw" ? null : "s");
    const repo = new D1MvpRepository(db);
    const revision = action === "take" || action === "withdraw" ? 0 : 1;
    const run = (now: number) =>
      action === "remove"
        ? repo.removeOpenRequest({ streamer: true, requestId: 1, mode: 2, revision, now })
        : repo.changeAssignment({
            action,
            requestId: 1,
            revision,
            actor: action === "withdraw" ? "d" : "s",
            streamer: false,
            now,
          });
    const overlapping = await Promise.all([run(10), run(10), run(10)]);
    expect(overlapping.filter(Boolean)).toEqual([true]);
    const after = await state();
    expect(await run(20)).toBe(false);
    expect(await state()).toEqual(after);
    expect((await repo.getStaffStatistics()).leaders).toEqual(
      action === "complete" ? [{ discordUserId: "s", helpedRequests: 1 }] : [],
    );
  },
);
