import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
  MIGRATION_DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};
it("can take a waiting booking while the new Worker still runs on 0019", async () => {
  await applyD1Migrations(db, migrations.slice(0, 19));
  await db
    .prepare(
      "INSERT INTO user_mappings(twitch_login,discord_user_id,twitch_user_id,twitch_link_verified_at,created_at,updated_at) VALUES('viewer','d','t',1,1,1)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,discord_user_id,twitch_user_id,in_game_name,map_id,objective,state,created_at,updated_at) VALUES(0,'first','viewer','d','t','PMC','woods','Extract',0,1,1)",
    )
    .run();
  const repo = new D1MvpRepository(db);
  expect(
    await repo.changeAssignment({
      action: "take",
      requestId: 1,
      revision: 0,
      actor: "sherpa",
      streamer: false,
      now: 2,
    }),
  ).toBe(true);
  await applyD1Migrations(db, migrations.slice(19, 20));
  expect(
    await db
      .prepare(
        "SELECT state,taken_by_discord_user_id,action_revision,board_visible FROM help_requests",
      )
      .raw(),
  ).toEqual([[1, "sherpa", 1, 1]]);
});
