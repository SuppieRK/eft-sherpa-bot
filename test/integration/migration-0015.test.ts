import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("reuses the three staff posts in display order and restores hidden recent bookings without touching reservations", async () => {
  const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
    MIGRATION_DB: D1Database;
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  };
  await applyD1Migrations(db, migrations.slice(0, 14));
  await db.batch([
    db.prepare(
      "INSERT INTO activity_board_messages(game_mode,message_id,rendered) VALUES(1,'101',1),(2,'102',1),(0,'103',1)",
    ),
    db.prepare(
      "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,twitch_link_verified_at,created_at,updated_at) VALUES('viewer','t','d',1,1,1)",
    ),
    db.prepare(
      "INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,discord_user_id,twitch_user_id,in_game_name,map_id,objective,state,created_at,updated_at) VALUES(1,'old','viewer','d','t','Viewer','woods','Help',1,1,1),(0,'new','viewer','d','t','Viewer','customs','Help',1,2,2)",
    ),
    db.prepare(
      "INSERT INTO raid_groups(sort_key,map_id,requester_capacity,automatic_fill,leader_discord_user_id,leader_type,created_at,updated_at) VALUES(1,'woods',4,0,'guide',1,1,1)",
    ),
    db.prepare(
      "INSERT INTO raid_group_members(group_id,request_id,position,created_at,updated_at) VALUES(1,1,1,1,1)",
    ),
    db.prepare("INSERT INTO recent_activity VALUES(1,'t',?)").bind(Date.now() - 1000),
  ]);
  expect(
    await db.prepare("SELECT count(*) n FROM help_requests WHERE board_visible=1").first("n"),
  ).toBe(0);
  await applyD1Migrations(db, migrations.slice(14, 15));
  expect(
    (
      await db
        .prepare(
          "SELECT game_mode,message_id FROM activity_board_messages WHERE version>rendered ORDER BY message_id",
        )
        .all()
    ).results,
  ).toEqual([
    { game_mode: 2, message_id: "101" },
    { game_mode: 0, message_id: "102" },
    { game_mode: 1, message_id: "103" },
  ]);
  expect(
    (await db.prepare("SELECT id,board_visible,state FROM help_requests ORDER BY id").all())
      .results,
  ).toEqual([
    { id: 1, board_visible: null, state: 1 },
    { id: 2, board_visible: 1, state: 1 },
  ]);
  expect(
    await db.prepare("SELECT leader_discord_user_id leader FROM raid_groups").first("leader"),
  ).toBe("guide");
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
