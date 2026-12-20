import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("extends activity without resetting timestamps, assignments or page positions", async () => {
  const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
    MIGRATION_DB: D1Database;
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  };
  await applyD1Migrations(db, migrations.slice(0, 15));
  const now = Date.now();
  const old = now - 50 * 60_000;
  await db.batch([
    db.prepare(
      "INSERT INTO user_mappings(twitch_login,discord_user_id,created_at,updated_at) SELECT 'user'||value,'user'||value,1,1 FROM json_each('[1,2,3,4,5,6,7,8]')",
    ),
    db.prepare(
      "INSERT INTO activity_board_messages(game_mode,message_id,anchor_id,rendered) VALUES(2,'board',9,1)",
    ),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((id) =>
      db
        .prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,discord_user_id,twitch_login,in_game_name,map_id,objective,state,created_at,updated_at,taken_by_discord_user_id,board_visible)
    VALUES(0,?1,?1,?1,'Player','woods','Help',1,?2,?2,?3,?4)`)
        .bind(
          "user" + id,
          id === 2 ? now - 61 * 60_000 : old,
          id >= 4 ? "leader" : null,
          id >= 4 ? 1 : null,
        ),
    ),
    db.prepare("INSERT INTO recent_activity VALUES(0,'user3',?)").bind(now),
  ]);
  await applyD1Migrations(db, migrations.slice(15, 16));
  expect(
    await db
      .prepare("SELECT last_active_at FROM recent_activity WHERE user_id='user1'")
      .first("last_active_at"),
  ).toBe(old);
  expect(
    await db.prepare("SELECT board_visible FROM help_requests WHERE id=1").first("board_visible"),
  ).toBe(1);
  expect(
    await db.prepare("SELECT board_visible FROM help_requests WHERE id=2").first("board_visible"),
  ).toBeNull();
  expect(
    await db
      .prepare("SELECT last_active_at FROM recent_activity WHERE user_id='user3'")
      .first("last_active_at"),
  ).toBe(now);
  expect(
    await db
      .prepare("SELECT count(*) n FROM help_requests WHERE taken_by_discord_user_id='leader'")
      .first("n"),
  ).toBe(5);
  await expect(
    db.prepare("UPDATE help_requests SET taken_by_discord_user_id='leader' WHERE id=1").run(),
  ).rejects.toThrow("sherpa at capacity");
  expect(
    await db
      .prepare("SELECT message_id,anchor_id FROM activity_board_messages WHERE version>rendered")
      .first(),
  ).toEqual({ message_id: "board", anchor_id: 9 });
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
