import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
  MIGRATION_DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};
const migrate = () => applyD1Migrations(db, migrations.slice(19, 20));
it("releases all live groups once and rolls back an interruption", async () => {
  await applyD1Migrations(db, migrations.slice(0, 19));
  await db.batch([
    db.prepare(`INSERT INTO raid_groups(sort_key,map_id,requester_capacity,automatic_fill,created_at,updated_at)
      SELECT value,'woods',4,1,1,1 FROM json_each('[1,2,3,4,5,6,7]')`),
    db.prepare(`INSERT INTO user_mappings(twitch_login,discord_user_id,twitch_user_id,twitch_link_verified_at,created_at,updated_at)
 SELECT 'v'||value,'d'||value,'t'||value,1,1,1 FROM json_each('[1,2,3,4,5,6,7,8,9,10]')`),
    db.prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,discord_user_id,twitch_user_id,in_game_name,map_id,objective,state,created_at,updated_at,game_mode,taken_by_discord_user_id)
 VALUES(0,'a','v1','d1','t1','PMC','woods','Extract',1,1,1,2,NULL),
 (1,'b','v1','d1','t1','PMC','customs','Extract',1,2,2,2,NULL),
 (0,'c','v2','d2','t2','PMC','factory','Extract',1,3,3,1,'lead'),
 (1,'d','v2','d2','t2','PMC','woods','Extract',1,4,4,0,NULL),
 (0,'e','v3','d3','t3','PMC','woods','Extract',0,5,5,0,NULL),
 (0,'f','v4','d4','t4','PMC','woods','Extract',3,6,6,0,NULL)`),

    db.prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,discord_user_id,twitch_user_id,in_game_name,map_id,objective,state,created_at,updated_at)
      SELECT 0,twitch_login,twitch_login,discord_user_id,twitch_user_id,'Player','woods','Extract',iif(twitch_login='v10',2,1),7,7
      FROM user_mappings WHERE twitch_login NOT IN ('v1','v2','v3','v4')`),
    db.prepare(`INSERT INTO raid_group_members(group_id,request_id,position,created_at,updated_at)
      SELECT iif(id=1,1,cast(substr(twitch_login,2) AS INTEGER)-3),id,1,1,1
      FROM help_requests WHERE id=1 OR (id>6 AND state=1)`),
    db.prepare(`UPDATE raid_groups SET leader_discord_user_id='earned',leader_type=1,
      state=2,outcome=0,completed_at=10 WHERE id=7`),
    db.prepare(`INSERT INTO raid_group_members(group_id,request_id,position,state,created_at,updated_at)
      SELECT 7,id,1,1,1,1 FROM help_requests WHERE state=2`),
    db.prepare("INSERT INTO raid_group_follow_ups VALUES(2,3,1,1)"),
    db.prepare(
      "INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'d1',unixepoch()*1000),(0,'d3',1)",
    ),
  ]);
  for (const [index, kind] of [
    "active",
    "planned",
    "pinned",
    "frozen",
    "reserved",
    "review",
  ].entries()) {
    await db
      .prepare(`UPDATE raid_groups SET manual_order=iif(?1='pinned',9,0),
    automatic_fill=iif(?1 IN ('planned','pinned'),1,0),
    leader_discord_user_id=iif(?1 IN ('reserved','active'),'old-leader',NULL),
    leader_type=iif(?1 IN ('reserved','active'),1,NULL),
    staff_message_id=iif(?1 IN ('review','active'),'details'||?2,NULL),
    state=iif(?1='active',1,0) WHERE id=?2`)
      .bind(kind, index + 1)
      .run();
  }
  await db
    .prepare(
      "UPDATE activity_board_messages SET version=2,rendered=2,message_id='staff',lease_token='in-flight',lease_until=10001000 WHERE game_mode=2",
    )
    .run();
  await db.prepare("INSERT INTO staff_leader_statistics VALUES('empty',0,1)").run();
  await db
    .prepare("UPDATE community_state SET receipt_cleanup_after=123,stable_identity_repair_count=7")
    .run();
  await db
    .prepare(
      "CREATE TRIGGER blocked BEFORE UPDATE OF action_revision ON help_requests BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    )
    .run();
  await expect(migrate()).rejects.toThrow("interrupted");
  expect(await db.prepare("SELECT state FROM raid_group_members").first("state")).toBe(0);
  await db.prepare("DROP TRIGGER blocked").run();
  const assignment = () =>
    db.prepare("SELECT action_revision FROM help_requests WHERE id=3").first();
  const before = await assignment();
  const repo = new D1MvpRepository(db);
  expect((await repo.getDiagnostics()).requestOnly).toBe(false);
  expect(await repo.getStaffStatistics()).toMatchObject({ openRequests: 10, helpedRequests: 1 });
  // Dropping the group tables releases memberships without rewriting every group.
  await db
    .prepare(
      "CREATE TRIGGER no_group_rewrite BEFORE UPDATE ON raid_groups BEGIN SELECT RAISE(ABORT,'group rewrite'); END",
    )
    .run();
  await migrate();
  await migrate();
  expect(await assignment()).toEqual(before);
  expect(await repo.getStaffStatistics()).toMatchObject({
    openRequests: 10,
    helpedRequests: 1,
    leaders: [{ discordUserId: "earned", helpedRequests: 1 }],
  });
  expect(
    await db
      .prepare(
        "SELECT count(*) FROM help_requests WHERE id>6 AND state=1 AND taken_by_discord_user_id IS NULL",
      )
      .raw(),
  ).toEqual([[5]]);
  expect(await db.prepare("SELECT * FROM staff_leader_statistics").raw()).toEqual([["earned", 1]]);
  expect(
    await db.prepare("SELECT credited_leader_count FROM staff_statistics_summary").raw(),
  ).toEqual([[1]]);
  expect(
    await db
      .prepare("SELECT receipt_cleanup_after,stable_identity_repair_count FROM community_state")
      .raw(),
  ).toEqual([[123, 7]]);
  expect(
    await db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name LIKE 'raid_%' OR sql LIKE '%protected%' OR sql LIKE '%successful_raids%' OR sql LIKE '%is_priority%'",
      )
      .raw(),
  ).toEqual([]);
  expect(
    await db
      .prepare("SELECT lease_token,lease_until FROM activity_board_messages WHERE game_mode=2")
      .raw(),
  ).toEqual([["in-flight", 10001000]]);
  expect(
    await db
      .prepare(
        "SELECT version>rendered AS dirty FROM activity_board_messages WHERE message_id='staff'",
      )
      .first("dirty"),
  ).toBe(1);
  expect(
    await db
      .prepare("SELECT helped_requests,canceled_requests FROM staff_statistics_summary")
      .raw(),
  ).toEqual([[1, 1]]);
  expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);

  expect(
    await db
      .prepare(
        "SELECT state,board_visible,taken_by_discord_user_id,created_at FROM help_requests WHERE id<=6 ORDER BY id",
      )
      .raw(),
  ).toEqual([
    [1, 1, null, 1],
    [1, 1, null, 2],
    [1, 1, "lead", 3],
    [1, null, null, 4],
    [1, null, null, 5],
    [3, null, null, 6],
  ]);
  expect(
    await db
      .prepare("SELECT open_count,available_count FROM activity_board_messages ORDER BY game_mode")
      .raw(),
  ).toEqual([
    [2, 0],
    [1, 0],
    [7, 2],
  ]);
});
