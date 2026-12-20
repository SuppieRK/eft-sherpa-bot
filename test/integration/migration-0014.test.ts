import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("preserves a manual link and active raid without treating either as verified or recently active", async () => {
  const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
    MIGRATION_DB: D1Database;
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  };
  await applyD1Migrations(db, migrations.slice(0, 13));
  await db.batch([
    db.prepare(
      "INSERT INTO user_mappings (twitch_login,twitch_user_id,discord_user_id,created_at,updated_at) VALUES ('viewer','t1','d1',1,1)",
    ),
    db.prepare(
      "INSERT INTO help_requests (source_platform,source_delivery_id,twitch_login,discord_user_id,in_game_name,map_id,objective,created_at,updated_at) VALUES (0,'old','viewer','d1','Viewer','woods','Extract',1,1)",
    ),
    db.prepare(
      "INSERT INTO raid_groups (sort_key,map_id,requester_capacity,state,automatic_fill,leader_discord_user_id,leader_type,started_at,created_at,updated_at) VALUES (1,'woods',4,1,0,'leader',1,2,1,2)",
    ),
    db.prepare(
      "INSERT INTO raid_group_members (group_id,request_id,position,created_at,updated_at) VALUES (1,1,1,1,1)",
    ),
  ]);
  await db
    .prepare("INSERT INTO user_mappings(twitch_login,created_at,updated_at) VALUES('fresh',1,1)")
    .run();
  await db
    .prepare(
      "INSERT INTO help_requests (source_platform,source_delivery_id,twitch_login,discord_user_id,in_game_name,map_id,objective,created_at,updated_at) VALUES (0,'fresh','fresh','fresh','Fresh','woods','Extract',?,?)",
    )
    .bind(Date.now() - 1000, Date.now())
    .run();
  await applyD1Migrations(db, migrations.slice(13, 14));
  expect(
    await db
      .prepare("SELECT board_visible v FROM help_requests WHERE source_delivery_id='fresh'")
      .first("v"),
  ).toBe(1);
  expect(
    await db
      .prepare(`SELECT u.discord_user_id, u.twitch_link_verified_at, r.board_visible, r.action_revision,
    r.taken_by_discord_user_id, r.created_at, g.leader_discord_user_id, g.state, g.current_member_count
    FROM help_requests r JOIN user_mappings u USING(twitch_login)
    JOIN raid_group_members m ON m.request_id=r.id AND m.state=0 JOIN raid_groups g ON g.id=m.group_id`)
      .first(),
  ).toEqual({
    discord_user_id: "d1",
    twitch_link_verified_at: null,
    board_visible: null,
    action_revision: null,
    taken_by_discord_user_id: null,
    created_at: 1,
    leader_discord_user_id: "leader",
    state: 1,
    current_member_count: 1,
  });
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
