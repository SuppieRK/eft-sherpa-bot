// DELETE_AFTER_RETIREMENT (#67)

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { retireRaidBoard } from "../../src/infrastructure/cloudflare/retire-raid-board";

const db = env.DB;
const createGroup =
  "INSERT INTO raid_groups(sort_key,map_id,requester_capacity,automatic_fill,created_at,updated_at) VALUES(1,'woods',4,1,1,1)";
it.each(["planned", "pinned", "frozen", "reserved", "review", "active"])(
  "releases a %s group exactly once and rolls back an interruption",
  async (kind) => {
    await db.batch([
      db.prepare(
        "INSERT INTO community_state(community_id,created_at,updated_at) VALUES('butcoffee',1,1)",
      ),
      db.prepare(createGroup),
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
        "INSERT INTO raid_group_members(group_id,request_id,position,created_at,updated_at) VALUES(1,1,1,1,1)",
      ),
      db.prepare(
        "INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'d1',9999999),(0,'d3',1)",
      ),
    ]);
    await db
      .prepare(`UPDATE raid_groups SET manual_order=iif(?1='pinned',9,0),
    automatic_fill=iif(?1 IN ('planned','pinned'),1,0),
    leader_discord_user_id=iif(?1 IN ('reserved','active'),'old-leader',NULL),
    leader_type=iif(?1 IN ('reserved','active'),1,NULL),
    staff_message_id=iif(?1 IN ('review','active'),'details',NULL),
    state=iif(?1='active',1,0)`)
      .bind(kind)
      .run();
    await db
      .prepare(
        "UPDATE activity_board_messages SET version=2,rendered=2,message_id='staff',lease_token='in-flight',lease_until=10001000 WHERE game_mode=2",
      )
      .run();
    await db
      .prepare(
        "CREATE TRIGGER blocked BEFORE UPDATE OF action_revision ON help_requests BEGIN SELECT RAISE(ABORT,'interrupted'); END",
      )
      .run();
    await expect(retireRaidBoard(db, 10000000)).rejects.toThrow("interrupted");
    expect(await db.prepare("SELECT state FROM raid_group_members").first("state")).toBe(0);
    await db.prepare("DROP TRIGGER blocked").run();
    const assignment = () =>
      db.prepare("SELECT action_revision FROM help_requests WHERE id=3").first();
    const before = await assignment();
    await retireRaidBoard(db, 10000000);
    expect(await assignment()).toEqual(before);
    expect(
      await db
        .prepare("SELECT lease_token,lease_until FROM activity_board_messages WHERE game_mode=2")
        .raw(),
    ).toEqual([["in-flight", 10001000]]);
    expect(await retireRaidBoard(db, 10000000)).toBe(false);
    expect(await db.prepare("SELECT state FROM raid_group_members").first("state")).toBe(2);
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
    ).toEqual([[0, 1]]);
    expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);
    expect(await db.prepare("SELECT state FROM raid_groups").first("state")).toBe(3);

    expect(
      await db
        .prepare(
          "SELECT state,board_visible,taken_by_discord_user_id,created_at FROM help_requests ORDER BY id",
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
        .prepare(
          "SELECT open_count,available_count FROM activity_board_messages ORDER BY game_mode",
        )
        .raw(),
    ).toEqual([
      [2, 0],
      [1, 0],
      [2, 2],
    ]);
  },
);
