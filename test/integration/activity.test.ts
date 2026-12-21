import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import { testCommunityConfig } from "../fixtures/community";

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    return Promise.resolve(Response.json(path.endsWith("/threads/active") ? { threads: [] } : []));
  });
});
afterEach(() => vi.restoreAllMocks());

const db = env.DB;
const repo = new D1MvpRepository(db);
const now = Date.now();
function book(id: string, at = now) {
  return repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: id,
    twitchUserId: id,
    twitchLogin: id,
    gameMode: "pve",
    mapId: "woods",
    objective: "Extract",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(at),
  });
}

it.each([403, 429])(
  "expires only idle sources while one Discord channel returns %i",
  async (status) => {
    for (const id of ["verified", "manual", "silent"]) await book(id, now - 61 * 60_000);
    expect(
      await db
        .prepare("SELECT count(*) FROM help_requests WHERE board_visible=1")
        .first("count(*)"),
    ).toBe(3);
    await db
      .prepare(`UPDATE user_mappings SET discord_user_id=CASE twitch_login WHEN 'verified' THEN '12345' ELSE '12346' END,
    twitch_link_verified_at=CASE twitch_login WHEN 'verified' THEN 1 END WHERE twitch_login!='silent'`)
      .run();
    const messages = ["12345", "12346", "12347"].map((id) => ({
      author: { id },
      type: 0,
      timestamp: new Date(now - 60_000).toISOString(),
    }));
    const calls = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json([
          { id: "10001", type: 0 },
          { id: "10002", type: 0 },
        ]),
      )
      .mockResolvedValueOnce(Response.json({ threads: [] }))
      .mockResolvedValueOnce(Response.json(messages))
      .mockResolvedValueOnce(new Response(null, { status }));
    await createWorker(testCommunityConfig).scheduled({ scheduledTime: now }, env);
    expect(calls.mock.calls.map(([url]) => (url instanceof Request ? url.url : url))).toEqual([
      `https://discord.test/api/v10/guilds/${testCommunityConfig.discord.guildId}/channels`,
      `https://discord.test/api/v10/guilds/${testCommunityConfig.discord.guildId}/threads/active`,
      "https://discord.test/api/v10/channels/10001/messages?limit=100",
      "https://discord.test/api/v10/channels/10002/messages?limit=100",
    ]);
    expect(
      (
        await db
          .prepare(
            "SELECT platform,user_id,last_active_at FROM recent_activity WHERE expiry_processed IS NULL",
          )
          .all()
      ).results,
    ).toEqual([{ platform: 0, user_id: "12345", last_active_at: now - 60_000 }]);
    expect(
      (await db.prepare("SELECT twitch_login FROM help_requests WHERE board_visible=1").all())
        .results,
    ).toEqual([{ twitch_login: "verified" }]);
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM activity_board_messages WHERE version>0")
        .first("n"),
    ).toBe(0);
  },
);

it("lets exactly one leader Take, even after expiry, and prevents intake replay from refilling the empty raid", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment({ ...input, streamer: false })).toBe(false);
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 61 * 60_000 }, env);
  const claims = await Promise.all([
    repo.changeAssignment(input),
    repo.changeAssignment({ ...input, actor: "second" }),
  ]);
  expect([...claims].sort((a, b) => Number(a) - Number(b))).toEqual([false, true]);
  await book("viewer");
  expect(
    await db
      .prepare(
        "SELECT taken_by_discord_user_id,action_revision,board_visible,state FROM help_requests",
      )
      .first(),
  ).toEqual({
    taken_by_discord_user_id: claims[0] ? "leader" : "second",
    action_revision: 1,
    board_visible: 1,
    state: 1,
  });
  expect(
    (await db.prepare("SELECT state,current_member_count FROM raid_groups").all()).results,
  ).toEqual([{ state: 3, current_member_count: 0 }]);
});

it("seeks by open owner and request ID even with retained booking history", async () => {
  for (const predicate of [
    "open_request_sources WHERE platform=1 AND user_id='viewer'",
    "unavailable_requesters WHERE request_id=1",
  ]) {
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM ${predicate}`)
      .all<{ detail: string }>();
    const details = plan.results.map((row) => row.detail).join("\n");
    expect(details).not.toMatch(
      /SCAN (?:help_requests|r |user_mappings)|autoindex_help_requests_1|MATERIALIZE open_request_sources/,
    );
    expect(details).toContain("help_requests_one_active_mode_map_per_twitch_id");
  }
});

it("releases without changing age or activity, fences old controls and rolls back a failed regroup", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  const release = {
    ...input,
    mapId: "woods",
    action: "release",
    revision: 1,
    now: now + 59 * 60_000,
  } as const;
  expect(await repo.changeAssignment({ ...release, actor: "other", streamer: false })).toBe(false);
  await db
    .prepare(
      "CREATE TRIGGER stop_regroup BEFORE INSERT ON raid_group_members BEGIN SELECT RAISE(ABORT,'storage failure'); END",
    )
    .run();
  try {
    await expect(repo.changeAssignment(release)).rejects.toThrow("storage failure");
  } finally {
    await db.prepare("DROP TRIGGER stop_regroup").run();
  }
  expect(await repo.changeAssignment(release)).toBe(true);
  expect(await repo.changeAssignment(input)).toBe(false);
  expect(
    await db
      .prepare(`SELECT r.created_at, r.board_visible, r.taken_by_discord_user_id, r.action_revision, a.last_active_at
    FROM help_requests r JOIN raid_group_members m ON m.request_id=r.id AND m.state=0 JOIN recent_activity a ON a.user_id=r.twitch_user_id`)
      .first(),
  ).toEqual({
    created_at: now,
    board_visible: 1,
    taken_by_discord_user_id: null,
    action_revision: 2,
    last_active_at: now,
  });
  expect(await repo.changeAssignment({ ...input, revision: 2 })).toBe(true);
  expect(await repo.changeAssignment(release)).toBe(false);
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 61 * 60_000 }, env);
  expect(await repo.changeAssignment({ ...release, revision: 3, now: now + 61 * 60_000 })).toBe(
    true,
  );
  expect(await db.prepare("SELECT board_visible FROM help_requests").first()).toEqual({
    board_visible: null,
  });
});

it("limits each sherpa to four active requesters across modes even when two Take clicks race", async () => {
  for (let id = 1; id <= 6; id++) {
    await repo.createRequest({
      sourcePlatform: "discord",
      sourceDeliveryId: `booking-${id}`,
      discordUserId: `d-${id}`,
      twitchLogin: `viewer_${id}`,
      inGameName: "Player",
      gameMode: id <= 2 ? "pvp" : id === 3 ? "pvp-seasonal" : "pve",
      mapId: "woods",
      objective: "Help",
      recipientLimit: 4,
      observedAt: new Date(now),
    });
  }
  const input = { actor: "leader", streamer: false, now, recipientLimit: 4, revision: 0 } as const;
  const take = (requestId: number, actor = "leader") =>
    repo.changeAssignment({ ...input, action: "take", requestId, actor });
  for (const id of [1, 2, 3]) expect(await take(id)).toBe(true);
  const claims = await Promise.all([take(4), take(5)]);
  expect(claims.filter((value) => value === true)).toHaveLength(1);
  expect(claims).toContain("at_capacity");
  const remaining = claims[0] === true ? 5 : 4;
  expect(
    await db
      .prepare("SELECT count(*) n FROM raid_group_members WHERE request_id=? AND state=0")
      .bind(remaining)
      .first("n"),
  ).toBe(1);
  expect(await take(6, "another")).toBe(true);
  expect(
    await repo.changeAssignment({
      ...input,
      action: "release",
      requestId: 1,
      mapId: "woods",
      revision: 1,
    }),
  ).toBe(true);
  expect(await take(remaining)).toBe(true);
  expect(
    await db
      .prepare(
        "SELECT count(*) n FROM help_requests WHERE state=1 AND taken_by_discord_user_id='leader'",
      )
      .first("n"),
  ).toBe(4);
});

it("credits the assigned sherpa once on streamer completion and drops the final observation", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  const complete = { ...input, action: "complete", revision: 1, actor: "streamer" } as const;
  expect(await repo.changeAssignment({ ...complete, streamer: false })).toBe(false);
  expect(
    await Promise.all([repo.changeAssignment(complete), repo.changeAssignment(complete)]).then(
      (results) => results.sort((a, b) => Number(a) - Number(b)),
    ),
  ).toEqual([false, true]);
  expect(
    await db
      .prepare("SELECT helped_requests,successful_raids FROM staff_statistics_summary")
      .first(),
  ).toEqual({ helped_requests: 1, successful_raids: 0 });
  expect((await db.prepare("SELECT * FROM staff_leader_statistics").all()).results).toEqual([
    { discord_user_id: "leader", helped_requests: 1, successful_raids: 0 },
  ]);
  expect(await db.prepare("SELECT 1 FROM recent_activity").first()).toBeNull();
  expect(await db.prepare("SELECT board_visible FROM help_requests").first()).toEqual({
    board_visible: null,
  });
  await db.prepare("DELETE FROM help_requests").run();
  expect(await db.prepare("SELECT 1 FROM staff_leader_statistics").first()).toBeNull();
});

it("rolls back a withdrawal if the remaining request's activity cannot be saved", async () => {
  for (const mapId of ["woods", "customs"]) {
    await repo.createRequest({
      sourcePlatform: "discord",
      sourceDeliveryId: mapId,
      discordUserId: "d",
      twitchLogin: "viewer",
      mapId,
      gameMode: "pve",
      objective: "Help",
      inGameName: "Player",
      recipientLimit: 4,
      observedAt: new Date(now),
    });
  }
  await db
    .prepare(
      "CREATE TRIGGER stop_activity BEFORE UPDATE ON recent_activity BEGIN SELECT RAISE(ABORT,'activity failed'); END",
    )
    .run();
  const withdrawal = {
    requestId: 1,
    action: "withdraw",
    revision: 0,
    actor: "d",
    streamer: false,
    now: now + 1000,
    recipientLimit: 4,
  } as const;
  await expect(repo.changeAssignment(withdrawal)).rejects.toThrow("activity failed");
  expect(
    await db
      .prepare("SELECT count(*) n FROM help_requests WHERE state=1 AND board_visible=1")
      .first("n"),
  ).toBe(2);
  expect(
    await db.prepare("SELECT count(*) n FROM raid_group_members WHERE state=0").first("n"),
  ).toBe(2);
  await db.prepare("DROP TRIGGER stop_activity").run();
  expect(await repo.changeAssignment(withdrawal)).toBe(true);
  expect(await repo.changeAssignment({ ...withdrawal, now: now + 2000 })).toBe(false);
  expect(
    await db
      .prepare("SELECT last_active_at FROM recent_activity WHERE platform=0")
      .first("last_active_at"),
  ).toBe(now + 1000);
});

it("allows only the verified requester to withdraw a reviewed booking and closes the last membership", async () => {
  await book("viewer");
  await db.prepare("UPDATE user_mappings SET discord_user_id='viewer-discord'").run();
  await repo.reviewRaid({ groupId: 1, changedAt: new Date(now) });
  const cancel = {
    requestId: 1,
    revision: 0,
    action: "withdraw",
    streamer: false,
    actor: "viewer-discord",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(cancel)).toBe(false);
  await db.prepare("UPDATE user_mappings SET twitch_link_verified_at=1").run();
  const current = await db
    .prepare("SELECT coalesce(action_revision,0) AS revision FROM help_requests")
    .first<number>("revision");
  expect(await repo.changeAssignment({ ...cancel, revision: current ?? 0 })).toBe(true);
  expect(await repo.changeAssignment(cancel)).toBe(false);
  expect(await db.prepare("SELECT state,board_visible FROM help_requests").first()).toEqual({
    state: 3,
    board_visible: null,
  });
  expect(await db.prepare("SELECT state,current_member_count FROM raid_groups").first()).toEqual({
    state: 3,
    current_member_count: 0,
  });
  expect(
    await db
      .prepare("SELECT canceled_requests,helped_requests FROM staff_statistics_summary")
      .first(),
  ).toEqual({ canceled_requests: 1, helped_requests: 0 });
});

it("isolates a busy person across modes and moves only that person during mixed review", async () => {
  await book("viewer");
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "second",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=2").first()).toEqual({
    board_visible: null,
  });
  await expect(repo.reviewRaid({ groupId: 2, changedAt: new Date(now) })).rejects.toThrow();
  expect(
    await db
      .prepare("SELECT automatic_fill,current_member_count FROM raid_groups WHERE id=2")
      .first(),
  ).toEqual({ automatic_fill: 1, current_member_count: 1 });
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "third",
    twitchUserId: "other",
    twitchLogin: "other",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  const raid = await repo.reviewRaid({ groupId: 2, changedAt: new Date(now) });
  expect(raid.members.map((member) => member.requestId)).toEqual([3]);
  expect(
    await db
      .prepare("SELECT group_id FROM raid_group_members WHERE request_id=2 AND state=0")
      .first(),
  ).toEqual({ group_id: 3 });
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=3").first()).toEqual({
    board_visible: null,
  });
  expect(
    await repo.changeAssignment({ ...input, mapId: "woods", action: "release", revision: 1 }),
  ).toBe(true);
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=2").first()).toEqual({
    board_visible: 1,
  });
});

it("shows the assigned leader and other bookings only to an authenticated owner", async () => {
  await book("viewer");
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "next",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "customs",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  await db.prepare("UPDATE user_mappings SET discord_user_id='manual'").run();
  expect(
    await repo.changeAssignment({
      requestId: 1,
      revision: 0,
      action: "take",
      streamer: true,
      actor: "leader",
      now,
      recipientLimit: 4,
    }),
  ).toBe(true);
  expect(await repo.getQueueFacts({ platform: "discord", userId: "manual" })).toEqual({});
  const facts = await repo.getQueueFacts({ platform: "twitch", userId: "viewer" });
  expect(facts.caller).toEqual({
    gameMode: "pve",
    mapName: "Woods",
    leaderDiscordUserId: "leader",
    otherActiveModeMapNames: ["PvP · Customs"],
  });
  await db.prepare("UPDATE user_mappings SET twitch_link_verified_at=1").run();
  expect(await repo.getQueueFacts({ platform: "discord", userId: "manual" })).toEqual(facts);
  await db
    .prepare(
      "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,twitch_link_verified_at,created_at,updated_at) VALUES('guide','guide-id','leader',1,1,1)",
    )
    .run();
  expect((await repo.getQueueFacts({ platform: "twitch", userId: "viewer" })).caller).toMatchObject(
    { leaderLogin: "guide" },
  );
});

it("combines only verified observations, removes a revoked contact from a conventional call and fences old actions", async () => {
  await book("viewer");
  await db.prepare("DELETE FROM recent_activity").run();
  await db.prepare("UPDATE user_mappings SET discord_user_id='discord'").run();
  await db
    .prepare("INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'discord',?)")
    .bind(now)
    .run();
  expect(
    await db.prepare("SELECT board_visible FROM help_requests").first("board_visible"),
  ).toBeNull();
  await db.prepare("UPDATE user_mappings SET twitch_link_verified_at=?").bind(now).run();
  expect(await db.prepare("SELECT board_visible FROM help_requests").first("board_visible")).toBe(
    1,
  );
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: false,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(false);
  await db.prepare("UPDATE help_requests SET discord_user_id='discord'").run();
  await db
    .prepare("UPDATE user_mappings SET discord_user_id=NULL,twitch_link_verified_at=NULL")
    .run();
  expect(
    await db.prepare("SELECT board_visible FROM help_requests").first("board_visible"),
  ).toBeNull();
  expect((await repo.getRaid(1))?.members[0]?.discordUserId).toBeUndefined();
});

it("rotates the 18-channel activity sample each minute and expires activity at 60 minutes", async () => {
  const start = Date.UTC(2026, 0, 1, 12, 0);
  await book("viewer", start - 59 * 60_000);
  const channels = Array.from({ length: 36 }, (_, i) => ({ id: String(10000 + i), type: 0 }));
  const worker = createWorker(testCommunityConfig);
  const reads: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path.endsWith("/threads/active")) return Promise.resolve(Response.json({ threads: [] }));
    if (path.endsWith("/channels")) return Promise.resolve(Response.json(channels));
    reads.push(path);
    return Promise.resolve(Response.json([]));
  });
  const visible = () =>
    db.prepare("SELECT board_visible FROM help_requests").first("board_visible");

  await worker.scheduled({ scheduledTime: start }, env);
  expect(reads).toHaveLength(18);
  expect(await visible()).toBe(1);
  await worker.scheduled({ scheduledTime: start + 60_000 }, env);
  expect(reads).toHaveLength(36);
  expect(new Set(reads).size).toBe(36);
  expect(await visible()).toBeNull();
});

it("discovers server text channels, announcements and active threads without retaining bodies or bot activity", async () => {
  const api = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path.endsWith("/threads/active"))
      return Promise.resolve(Response.json({ threads: [{ id: "12347", type: 11 }] }));
    if (path.includes("/guilds/"))
      return Promise.resolve(
        Response.json([
          { id: "12345", type: 0 },
          { id: "12346", type: 5 },
          { id: "12348", type: 4 },
        ]),
      );
    return Promise.resolve(
      Response.json([
        { type: 0, author: { id: "viewer", bot: true }, timestamp: new Date(now).toISOString() },
      ]),
    );
  });
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now }, env);
  const paths = api.mock.calls.map(
    ([url]) => new URL(url instanceof Request ? url.url : url).pathname,
  );
  expect(paths.filter((path) => path.endsWith("/messages")).sort()).toEqual([
    "/api/v10/channels/12345/messages",
    "/api/v10/channels/12346/messages",
    "/api/v10/channels/12347/messages",
  ]);
});

it("prevents a competing conventional pull and start while an assignment is live", async () => {
  await book("viewer");
  await book("other");
  await db
    .prepare("UPDATE raid_groups SET automatic_fill=0,staff_message_id='review' WHERE id=1")
    .run();
  await book("third");
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "next",
    twitchUserId: "third",
    twitchLogin: "third",
    gameMode: "pvp",
    mapId: "customs",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  expect(
    await repo.changeAssignment({
      requestId: 4,
      revision: 0,
      action: "take",
      streamer: true,
      actor: "leader",
      now,
      recipientLimit: 4,
    }),
  ).toBe(true);
  await expect(
    db
      .prepare("UPDATE raid_group_members SET group_id=1,position=3 WHERE request_id=3 AND state=0")
      .run(),
  ).rejects.toThrow("requester taken");
  await expect(db.prepare("UPDATE raid_groups SET state=1 WHERE id=2").run()).rejects.toThrow(
    "requester taken",
  );
  expect(
    await db
      .prepare("SELECT group_id FROM raid_group_members WHERE request_id=3 AND state=0")
      .first("group_id"),
  ).toBe(2);
});

it("resolves verified duplicate bookings by protection and age, deferring two live assignments", async () => {
  for (const name of ["oldest", "protected", "both"]) {
    await repo.createRequest({
      sourcePlatform: "discord",
      sourceDeliveryId: `discord-${name}`,
      discordUserId: `d-${name}`,
      twitchLogin: `manual_${name}`,
      gameMode: "pve",
      mapId: "woods",
      objective: "Help",
      inGameName: "Player",
      recipientLimit: 1,
      observedAt: new Date(now - 1),
    });
    await book(name);
  }
  for (const requestId of [4, 5, 6]) {
    expect(
      await repo.changeAssignment({
        requestId,
        revision: 0,
        action: "take",
        streamer: true,
        actor: "leader",
        now,
        recipientLimit: 4,
      }),
    ).toBe(true);
  }
  const link = async (name: string) =>
    db.batch([
      db
        .prepare("UPDATE user_mappings SET discord_user_id=NULL WHERE discord_user_id=?")
        .bind(`d-${name}`),
      db
        .prepare(
          "UPDATE user_mappings SET discord_user_id=?,twitch_link_verified_at=? WHERE twitch_user_id=?",
        )
        .bind(`d-${name}`, now, name),
    ]);
  await link("oldest");
  await link("protected");
  await expect(link("both")).rejects.toThrow("assignment conflict");
  expect(
    (await db.prepare("SELECT id FROM help_requests WHERE state=3 ORDER BY id").all()).results,
  ).toEqual([{ id: 2 }, { id: 3 }]);
  expect(
    await db
      .prepare(
        "SELECT count(*) n FROM help_requests WHERE taken_by_discord_user_id IS NOT NULL AND state=1",
      )
      .first("n"),
  ).toBe(3);
});

it("updates the activity time on a clean board and drains a burst of expired observations", async () => {
  await book("renewed");
  await db
    .prepare("UPDATE activity_board_messages SET version=1,rendered=1 WHERE game_mode=2")
    .run();
  await db.prepare("UPDATE recent_activity SET last_active_at=last_active_at+100").run();
  expect(
    await db
      .prepare("SELECT version FROM activity_board_messages WHERE game_mode=2")
      .first("version"),
  ).toBe(2);
  await db
    .prepare("UPDATE activity_board_messages SET lease_token='publisher' WHERE game_mode=2")
    .run();
  await db.prepare("UPDATE recent_activity SET last_active_at=last_active_at+100").run();
  expect(
    await db
      .prepare("SELECT version FROM activity_board_messages WHERE game_mode=2")
      .first("version"),
  ).toBe(3);
  await db
    .prepare("UPDATE activity_board_messages SET version=0,rendered=0,lease_token=NULL")
    .run();
  await db
    .prepare(
      "INSERT INTO recent_activity(platform,user_id,last_active_at) SELECT 0,key,1 FROM json_each(?)",
    )
    .bind(JSON.stringify(Array(101).fill(1)))
    .run();
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now }, env);
  expect(
    await db
      .prepare("SELECT count(*) n FROM recent_activity WHERE expiry_processed IS NULL")
      .first("n"),
  ).toBe(1);
});

it("reconciles membership changes and first activity on a linked second source", async () => {
  await book("viewer");
  await db
    .prepare("UPDATE user_mappings SET discord_user_id='viewer',twitch_link_verified_at=?")
    .bind(now)
    .run();
  await db
    .prepare("UPDATE activity_board_messages SET version=1,rendered=1 WHERE game_mode=2")
    .run();
  await db
    .prepare("INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'viewer',?)")
    .bind(now + 1)
    .run();
  expect(
    await db
      .prepare("SELECT version FROM activity_board_messages WHERE game_mode=2")
      .first("version"),
  ).toBe(2);
  await db
    .prepare(
      "INSERT INTO raid_groups(sort_key,map_id,requester_capacity,automatic_fill,created_at,updated_at) VALUES(987654,'woods',4,0,?,?)",
    )
    .bind(now, now)
    .run();
  const visible = () => db.prepare("SELECT board_visible v FROM help_requests").first("v");
  const move = (group: number) =>
    db.batch([
      db.prepare("UPDATE raid_group_members SET state=2 WHERE request_id=1 AND state=0"),
      db
        .prepare(
          "INSERT INTO raid_group_members(group_id,request_id,position,created_at,updated_at) VALUES(?,1,1,?,?)",
        )
        .bind(group, now, now + 59 * 60_000),
    ]);
  await move(2);
  expect(await visible()).toBeNull();
  await move(1);
  expect(await visible()).toBe(1);
});

it("restores other recent requests when a conventional review ends in withdrawal", async () => {
  await book("viewer");
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "next",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  await repo.reviewRaid({ groupId: 1, changedAt: new Date(now) });
  await repo.setRaidStaffMessage(1, "review", new Date(now));
  expect(
    await db.prepare("SELECT count(*) n FROM help_requests WHERE board_visible=1").first("n"),
  ).toBe(0);
  await db.prepare("UPDATE help_requests SET state=3 WHERE id=1").run();
  expect(await db.prepare("SELECT board_visible v FROM help_requests WHERE id=2").first("v")).toBe(
    1,
  );
});

it("restores independently active Twitch bookings after resetting an assigned Discord owner", async () => {
  await book("viewer");
  await db
    .prepare("UPDATE user_mappings SET discord_user_id='discord',twitch_link_verified_at=?")
    .bind(now)
    .run();
  await repo.createRequest({
    sourcePlatform: "discord",
    sourceDeliveryId: "next",
    discordUserId: "discord",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  expect(
    await repo.changeAssignment({
      action: "take",
      requestId: 2,
      revision: 0,
      actor: "guide",
      streamer: true,
      now,
      recipientLimit: 4,
    }),
  ).toBe(true);
  await db.prepare("UPDATE user_mappings SET discord_user_id=NULL,updated_at=?").bind(now).run();
  expect(
    await db.prepare("SELECT count(*) n FROM help_requests WHERE board_visible=1").first("n"),
  ).toBe(2);
});

it.each([null, "reserved"])(
  "limits frozen planning protection to its booking (leader %s) and restores siblings after review",
  async (leader) => {
    await book("viewer");
    await db
      .prepare(
        "UPDATE raid_groups SET automatic_fill=0,leader_discord_user_id=?,leader_type=? WHERE id=1",
      )
      .bind(leader, leader ? 1 : null)
      .run();
    for (const mapId of ["customs", "shoreline"]) {
      await repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: mapId,
        twitchUserId: "viewer",
        twitchLogin: "viewer",
        gameMode: "pve",
        mapId,
        objective: "Help",
        inGameName: "Player",
        recipientLimit: 4,
        observedAt: new Date(now),
      });
    }
    const visible = async () =>
      (
        await db
          .prepare("SELECT id FROM help_requests WHERE board_visible=1 ORDER BY id")
          .all<{ id: number }>()
      ).results.map((row) => row.id);
    expect(await visible()).toEqual([2, 3]);
    const take = (id: number) =>
      repo.changeAssignment({
        action: "take",
        requestId: id,
        revision: 0,
        actor: "guide",
        streamer: true,
        now,
        recipientLimit: 4,
      });
    expect(await take(1)).toBe(false);
    await repo.setRaidStaffMessage(1, "review", new Date(now));
    expect(await visible()).toEqual([]);
    expect(await take(2)).toBe(false);
    await repo.dismissRaidReview({
      groupId: 1,
      expectedMessageId: "review",
      changedAt: new Date(now + 59 * 60_000),
    });
    expect(await visible()).toEqual([2, 3]);
    await db.prepare("UPDATE raid_groups SET state=1 WHERE id=1").run();
    expect(await visible()).toEqual([]);
    await db.prepare("UPDATE raid_groups SET state=0 WHERE id=1").run();
    expect(await visible()).toEqual([2, 3]);
    const revision = await db
      .prepare("SELECT coalesce(action_revision,0) rev FROM help_requests WHERE id=2")
      .first<number>("rev");
    expect(
      await repo.changeAssignment({
        action: "take",
        requestId: 2,
        revision: revision ?? 0,
        actor: "guide",
        streamer: true,
        now,
        recipientLimit: 4,
      }),
    ).toBe(true);
    expect(await visible()).toEqual([2]);
    await expect(repo.setRaidStaffMessage(1, "conflict", new Date(now))).rejects.toThrow(
      "requester taken",
    );
  },
);

it("retains both source timestamps, expires only once, and restores availability on a newer observation", async () => {
  await book("viewer", now - 3600000);
  await db
    .prepare("UPDATE user_mappings SET discord_user_id='discord',twitch_link_verified_at=?")
    .bind(now)
    .run();
  await db
    .prepare("INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'discord',?)")
    .bind(now)
    .run();
  const worker = createWorker(testCommunityConfig);
  const totals = () =>
    db
      .prepare("SELECT available_count FROM activity_board_messages WHERE game_mode=2")
      .first("available_count");
  await worker.scheduled({ scheduledTime: now }, env);
  expect(await totals()).toBe(1);
  await worker.scheduled({ scheduledTime: now + 3600000 }, env);
  expect(await totals()).toBe(0);
  expect(
    await db
      .prepare(
        "SELECT platform,last_active_at,expiry_processed FROM recent_activity ORDER BY platform",
      )
      .raw(),
  ).toEqual([
    [0, now, 1],
    [1, now - 3600000, 1],
  ]);
  await worker.scheduled({ scheduledTime: now + 3600001 }, env);
  expect(await totals()).toBe(0);
  await book("viewer2", now + 3600002);
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "next",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pve",
    mapId: "customs",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now + 3600002),
  });
  expect(await totals()).toBe(3);
  expect(
    await db.prepare("SELECT expiry_processed FROM recent_activity WHERE user_id='viewer'").first(),
  ).toEqual({ expiry_processed: null });
});
