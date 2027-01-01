import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
  MIGRATION_DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};

it("rolls back interrupted cutover and keeps only owned history, credit and verified activity", async () => {
  await applyD1Migrations(db, migrations.slice(0, 20));
  await db.batch([
    db.prepare(`INSERT INTO user_mappings(twitch_login,discord_user_id,twitch_user_id,twitch_link_verified_at,created_at,updated_at)
VALUES ('a','1','11',1,1,1),('b','2','22',NULL,2,2),('c',NULL,'33',NULL,3,3),('empty','4','44',1,1,1)`),
    db.prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,discord_user_id,twitch_user_id,in_game_name,map_id,objective,state,created_at,updated_at,taken_by_discord_user_id)
VALUES (0,'a','a','1','11','First','woods','Extract',1,1,1,'lead'),
(1,'b','a',NULL,'11','Second','labs','Extract',1,2,2,NULL),
(0,'c','b','2','22','Third','woods','Loot',1,3,3,NULL),
(1,'d','b',NULL,'22','Old','woods','Loot',2,4,4,'gone'),
(1,'e','c',NULL,'33','Old','factory','Loot',1,5,5,NULL),
(0,'f','b','3',NULL,'Other','customs','Loot',3,6,6,NULL)`),
    // The migration deletes request 4, but not the credit its sherpa earned.
    db.prepare("INSERT INTO staff_leader_statistics VALUES('gone',1)"),
    db.prepare(
      "INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES (0,'1',5),(1,'11',unixepoch()*1000),(1,'22',unixepoch()*1000)",
    ),
    db.prepare(
      "INSERT INTO event_receipts(platform,delivery_id,event_type,received_at,reply_status) VALUES(1,'old','command:queue',1,1),(1,'recent','command:queue',unixepoch()*1000,1),(0,'ping:123','activity:ping',(unixepoch()-7200)*1000,NULL)",
    ),
    db.prepare(
      "CREATE TRIGGER interrupt BEFORE UPDATE ON activity_board_messages BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    ),
  ]);
  const migrate = () => applyD1Migrations(db, migrations.slice(20, 21));
  await expect(migrate()).rejects.toThrow("interrupted");
  expect(await db.prepare("SELECT count(*) FROM help_requests").raw()).toEqual([[6]]);
  await db.prepare("DROP TRIGGER interrupt").run();
  const migration = migrations[20];
  if (!migration) throw new Error("Missing migration");
  const corrupt = {
    ...migration,
    queries: migration.queries.map((q) =>
      q.replace(
        "count(board_visible) FILTER(WHERE taken_by_discord_user_id IS NULL)",
        "count(board_visible)",
      ),
    ),
  };
  await expect(applyD1Migrations(db, [corrupt])).rejects.toThrow("CHECK constraint");
  expect(await db.prepare("SELECT count(*) FROM help_requests").raw()).toEqual([[6]]);
  await db.prepare("UPDATE user_mappings SET in_game_name='Saved' WHERE twitch_login='a'").run();
  await db
    .prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,twitch_user_id,in_game_name,map_id,objective,state,created_at,updated_at)
VALUES(1,'old','a','11','A','woods','goal',3,10,10)`)
    .run();
  await migrate();
  await migrate();
  expect(
    await db
      .prepare(
        "SELECT discord_user_id,twitch_user_id,last_active_at>5,twitch_prompted FROM users ORDER BY 1",
      )
      .raw(),
  ).toEqual([
    ["1", "11", 1, 1],
    ["2", null, null, 0],
    ["3", null, null, 0],
  ]);
  expect(
    await db
      .prepare(
        "SELECT id,discord_user_id,in_game_name,board_visible,taken_by_discord_user_id FROM help_requests ORDER BY id",
      )
      .raw(),
  ).toEqual([
    [1, "1", "First", 1, "lead"],
    [2, "1", "Second", null, null],
    [3, "2", "Third", null, null],
    [6, "3", "Other", null, null],
    [7, "1", "Saved", null, null],
  ]);
  expect(
    await db
      .prepare("SELECT open_count,available_count FROM activity_board_messages WHERE game_mode=2")
      .raw(),
  ).toEqual([[3, 0]]);
  expect(
    await db
      .prepare(
        "SELECT submitted_requests,open_requests,helped_requests,canceled_requests FROM staff_statistics_summary",
      )
      .raw(),
  ).toEqual([[5, 3, 0, 2]]);
  expect(await db.prepare("SELECT * FROM staff_leader_statistics").raw()).toEqual([["gone", 1]]);
  // A delivery handled just before the upgrade stays handled.
  expect(
    await db
      .prepare(
        "INSERT OR IGNORE INTO event_receipts(platform,delivery_id,event_type,received_at) VALUES(1,'old','x',2),(1,'recent','x',2),(0,'ping:123','activity:ping',2) RETURNING delivery_id",
      )
      .raw(),
  ).toEqual([["old"]]);
  // An existing 0021 database must support a retry without losing the live board.
  await db
    .prepare(
      "UPDATE activity_board_messages SET message_id='card',version=7,rendered=7,rendered_at=unixepoch()*1000 WHERE game_mode=2",
    )
    .run();
  // The old trigger suppressed this timestamp because the last edit was recent.
  await db
    .prepare("UPDATE users SET last_active_at=last_active_at+60000 WHERE discord_user_id='1'")
    .run();
  const ready = () =>
    db
      .prepare(
        "SELECT count(*) AS ready FROM pragma_table_info('activity_board_messages') WHERE name='activity_pending'",
      )
      .first("ready");
  const repository = new D1MvpRepository(db);
  expect(await ready()).toBe(0);
  expect((await repository.getDiagnostics()).requestOnly).toBe(false);
  await applyD1Migrations(db, migrations.slice(21, 22));
  await applyD1Migrations(db, migrations.slice(21, 22));
  expect(await ready()).toBe(1);
  expect((await repository.getDiagnostics()).requestOnly).toBe(true);
  expect(
    await db
      .prepare(
        "SELECT message_id,open_count,available_count,version,rendered,activity_pending FROM activity_board_messages WHERE game_mode=2",
      )
      .raw(),
  ).toEqual([["card", 3, 0, 7, 7, 1]]);
  expect(
    await db
      .prepare("SELECT game_mode FROM activity_board_messages WHERE activity_pending=1")
      .raw(),
  ).toEqual([[2]]);
  expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);
});
