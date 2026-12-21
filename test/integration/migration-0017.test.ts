import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
  MIGRATION_DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};

it("backfills all modes including old reservations, inactive and cross-mode bookings without creating staff posts", async () => {
  await applyD1Migrations(db, migrations.slice(0, 16));
  const now = Date.now();
  await db.batch([
    db.prepare(
      "INSERT INTO activity_board_messages(game_mode,message_id,anchor_id,version,rendered) VALUES(2,'board',7,5,5)",
    ),
    db.prepare(`INSERT INTO user_mappings(twitch_login,discord_user_id,twitch_user_id,twitch_link_verified_at,created_at,updated_at)
 SELECT 'v'||value,'d'||value,'t'||value,1,1,1 FROM json_each('[1,2,3,4]')`),
    db.prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,discord_user_id,twitch_user_id,in_game_name,map_id,objective,state,created_at,updated_at,game_mode,taken_by_discord_user_id)
 VALUES(0,'a','v1','d1','t1','PMC','woods','Extract',1,1,1,2,NULL),
 (1,'b','v1','d1','t1','PMC','customs','Extract',1,2,2,2,NULL),
 (0,'c','v2','d2','t2','PMC','factory','Extract',1,3,3,1,'lead'),
 (1,'d','v2','d2','t2','PMC','woods','Extract',1,4,4,0,NULL),
 (0,'e','v3','d3','t3','PMC','woods','Extract',0,5,5,0,NULL),
 (0,'f','v4','d4','t4','PMC','woods','Extract',3,6,6,0,NULL)`),
    db.prepare(
      "INSERT INTO raid_groups(sort_key,map_id,requester_capacity,automatic_fill,created_at,updated_at) VALUES(1,'woods',4,0,1,1)",
    ),
    db.prepare(
      "INSERT INTO raid_group_members(group_id,request_id,position,created_at,updated_at) VALUES(1,1,1,1,1)",
    ),
    db.prepare("INSERT INTO recent_activity VALUES(0,'d1',?),(0,'d3',1)").bind(now),
  ]);
  await db.prepare("INSERT INTO recent_activity VALUES(1,'orphan',1)").run();
  const before = await db
    .prepare("SELECT game_mode,message_id,version FROM activity_board_messages")
    .raw();
  const migration = migrations[16];
  if (!migration) throw new Error("Missing migration 17");
  const corrupted = {
    ...migration,
    queries: migration.queries.map((q) =>
      q.replace("SELECT count(*),count(board_visible)", "SELECT count(*)+1,count(board_visible)"),
    ),
  };
  await expect(applyD1Migrations(db, [corrupted])).rejects.toThrow("JSON");
  expect(
    await db
      .prepare("SELECT count(*) n FROM pragma_table_info('help_requests') WHERE name='protected'")
      .first("n"),
  ).toBe(0);
  expect(
    await db.prepare("SELECT game_mode,message_id,version FROM activity_board_messages").raw(),
  ).toEqual(before);
  await applyD1Migrations(db, migrations.slice(16, 17));
  expect(
    await db
      .prepare(
        "SELECT game_mode,open_count,available_count,protected_count,message_id,anchor_id,version>rendered pending FROM activity_board_messages ORDER BY game_mode",
      )
      .raw(),
  ).toEqual([
    [0, 2, 0, 1, null, null, 0],
    [1, 1, 0, 1, null, null, 0],
    [2, 2, 1, 1, "board", 7, 1],
  ]);
  expect(
    await db.prepare("SELECT id,protected,board_visible FROM help_requests ORDER BY id").raw(),
  ).toEqual([
    [1, 1, null],
    [2, null, 1],
    [3, 1, 1],
    [4, 1, null],
    [5, null, null],
    [6, null, null],
  ]);
  expect(
    await db
      .prepare("SELECT last_active_at,expiry_processed FROM recent_activity ORDER BY user_id")
      .raw(),
  ).toEqual([
    [now, null],
    [1, 1],
  ]);
  expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);
  const snapshot = () =>
    db.prepare("SELECT * FROM activity_board_messages ORDER BY game_mode").raw();
  const saved = await snapshot();
  await applyD1Migrations(db, migrations.slice(17, 18));
  const history = await db.prepare("SELECT * FROM help_requests ORDER BY id").raw();
  await applyD1Migrations(db, migrations.slice(18, 19));
  expect(await db.prepare("SELECT * FROM help_requests ORDER BY id").raw()).toEqual(history);
  expect(await snapshot()).toEqual(saved);
  expect(await db.prepare("SELECT id,status FROM open_request_review ORDER BY id").raw()).toEqual([
    [1, 4],
    [2, 0],
    [3, 1],
    [4, 5],
    [5, 0],
  ]);
  expect(await db.prepare("SELECT count(*) FROM help_requests").raw()).toEqual([[6]]);
  expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);
});
