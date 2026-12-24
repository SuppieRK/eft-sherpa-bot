import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seedLegacyBooking } from "../fixtures/booking";
import { createWorker } from "../../src";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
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
  return seedLegacyBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: id,
    twitchUserId: id,
    twitchLogin: id,
    gameMode: "pve",
    mapId: "woods",
    objective: "Extract",
    inGameName: "Player",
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

it("lets only one streamer take an unlinked Twitch booking after expiry", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
  } as const;
  expect(await repo.changeAssignment({ ...input, streamer: false })).toBe(false);
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 61 * 60_000 }, env);
  const claims = await Promise.all([
    repo.changeAssignment(input),
    repo.changeAssignment({ ...input, actor: "second" }),
  ]);
  expect([...claims].sort((a, b) => Number(a) - Number(b))).toEqual([false, true]);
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
});

it("seeks by open owner and request ID even with retained booking history", async () => {
  for (const predicate of [
    "open_request_sources WHERE platform=1 AND user_id='viewer'",
    "individually_busy WHERE request_id=1",
  ]) {
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM ${predicate}`)
      .all<{ detail: string }>();
    const details = plan.results.map((row) => row.detail).join("\n");
    expect(details).not.toMatch(
      /SCAN (?:help_requests|r |user_mappings)|autoindex_help_requests_1|MATERIALIZE open_request_sources/,
    );
    if (predicate.startsWith("individually_busy")) {
      expect(details).toContain("assigned_twitch");
      expect(details).toContain("assigned_discord");
    } else {
      expect(details).toContain("help_requests_one_active_mode_map_per_twitch_id");
    }
  }
});

it("releases without changing age or activity, fences old controls and rolls back a failed release", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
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
      "CREATE TRIGGER stop_release BEFORE UPDATE ON help_requests BEGIN SELECT RAISE(ABORT,'storage failure'); END",
    )
    .run();
  try {
    await expect(repo.changeAssignment(release)).rejects.toThrow("storage failure");
  } finally {
    await db.prepare("DROP TRIGGER stop_release").run();
  }
  expect(await repo.changeAssignment(release)).toBe(true);
  expect(await repo.changeAssignment(input)).toBe(false);
  expect(
    await db
      .prepare(`SELECT r.created_at, r.board_visible, r.taken_by_discord_user_id, r.action_revision, a.last_active_at
    FROM help_requests r JOIN recent_activity a ON a.user_id=r.twitch_user_id`)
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

it("releases an idle viewer without scanning other viewers' recent activity", async () => {
  await book("viewer", now - 3_600_000);
  const input = { requestId: 1, streamer: true, actor: "leader", now };
  expect(await repo.changeAssignment({ ...input, action: "take", revision: 0 })).toBe(true);
  await db
    .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at)
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
    SELECT 0,'other-'||i,? FROM n`)
    .bind(now)
    .run();
  const metrics = new D1Metrics();
  const measured = new D1MvpRepository(instrumentD1Database(db, metrics));
  expect(await measured.changeAssignment({ ...input, action: "release", revision: 1 })).toBe(true);
  expect(await db.prepare("SELECT board_visible FROM help_requests").first()).toEqual({
    board_visible: null,
  });
  expect(metrics.snapshot().rowsRead).toBeLessThan(40);
});

it("limits each sherpa to four active requesters across modes even when two Take clicks race", async () => {
  for (let id = 1; id <= 6; id++) {
    await seedLegacyBooking({
      sourcePlatform: "discord",
      sourceDeliveryId: `booking-${id}`,
      discordUserId: `d-${id}`,
      twitchLogin: `viewer_${id}`,
      inGameName: "Player",
      gameMode: id <= 2 ? "pvp" : id === 3 ? "pvp-seasonal" : "pve",
      mapId: "woods",
      objective: "Help",
      observedAt: new Date(now),
    });
  }
  const input = { actor: "leader", streamer: false, now, revision: 0 } as const;
  const take = (requestId: number, actor = "leader") =>
    repo.changeAssignment({ ...input, action: "take", requestId, actor });
  for (const id of [1, 2, 3]) expect(await take(id)).toBe(true);
  const claims = await Promise.all([take(4), take(5)]);
  expect(claims.filter((value) => value === true)).toHaveLength(1);
  expect(claims).toContain("at_capacity");
  const remaining = claims[0] === true ? 5 : 4;
  expect(
    await db
      .prepare(
        "SELECT count(*) n FROM help_requests WHERE id=? AND state=1 AND taken_by_discord_user_id IS NULL",
      )
      .bind(remaining)
      .first("n"),
  ).toBe(1);
  expect(await take(6, "another")).toBe(true);
  expect(
    await repo.changeAssignment({
      ...input,
      action: "release",
      requestId: 1,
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
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  const complete = { ...input, action: "complete", revision: 1, actor: "streamer" } as const;
  expect(await repo.changeAssignment({ ...complete, streamer: false })).toBe(false);
  expect(
    await Promise.all([repo.changeAssignment(complete), repo.changeAssignment(complete)]).then(
      (results) => results.sort((a, b) => Number(a) - Number(b)),
    ),
  ).toEqual([false, true]);
  expect(await db.prepare("SELECT helped_requests FROM staff_statistics_summary").first()).toEqual({
    helped_requests: 1,
  });
  expect((await db.prepare("SELECT * FROM staff_leader_statistics").all()).results).toEqual([
    { discord_user_id: "leader", helped_requests: 1 },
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
    await seedLegacyBooking({
      sourcePlatform: "discord",
      sourceDeliveryId: mapId,
      discordUserId: "d",
      twitchLogin: "viewer",
      mapId,
      gameMode: "pve",
      objective: "Help",
      inGameName: "Player",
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
  } as const;
  await expect(repo.changeAssignment(withdrawal)).rejects.toThrow("activity failed");
  expect(
    await db
      .prepare("SELECT count(*) n FROM help_requests WHERE state=1 AND board_visible=1")
      .first("n"),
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

it("allows only the verified requester to withdraw a booking", async () => {
  await book("viewer");
  await db.prepare("UPDATE user_mappings SET discord_user_id='viewer-discord'").run();
  const cancel = {
    requestId: 1,
    revision: 0,
    action: "withdraw",
    streamer: false,
    actor: "viewer-discord",
    now,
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
  expect(
    await db
      .prepare("SELECT canceled_requests,helped_requests FROM staff_statistics_summary")
      .first(),
  ).toEqual({ canceled_requests: 1, helped_requests: 0 });
});

it("isolates a busy person across modes and keeps another viewer visible", async () => {
  await book("viewer");
  await seedLegacyBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: "second",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    observedAt: new Date(now),
  });
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=2").first()).toEqual({
    board_visible: null,
  });
  await seedLegacyBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: "third",
    twitchUserId: "other",
    twitchLogin: "other",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    observedAt: new Date(now),
  });
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=3").first()).toEqual({
    board_visible: 1,
  });
  expect(await repo.changeAssignment({ ...input, action: "release", revision: 1 })).toBe(true);
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=2").first()).toEqual({
    board_visible: 1,
  });
});

it("shows the assigned leader and other bookings only to an authenticated owner", async () => {
  await book("viewer");
  await seedLegacyBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: "next",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "customs",
    objective: "Help",
    inGameName: "Player",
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
  expect(await repo.getQueueFacts({ platform: "discord", userId: "manual" })).toEqual(facts);
  expect((await repo.getQueueFacts({ platform: "twitch", userId: "viewer" })).caller).toMatchObject(
    { leaderLogin: "guide" },
  );
});

it("combines only verified observations, revokes contact and fences old actions", async () => {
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
  } as const;
  expect(await repo.changeAssignment(input)).toBe(false);
  await db.prepare("UPDATE help_requests SET discord_user_id='discord'").run();
  await db
    .prepare("UPDATE user_mappings SET discord_user_id=NULL,twitch_link_verified_at=NULL")
    .run();
  expect(
    await db.prepare("SELECT board_visible FROM help_requests").first("board_visible"),
  ).toBeNull();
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

it("resolves verified duplicate bookings by assignment and age, deferring two live assignments", async () => {
  for (const name of ["oldest", "assigned", "both"]) {
    await seedLegacyBooking({
      sourcePlatform: "discord",
      sourceDeliveryId: `discord-${name}`,
      discordUserId: `d-${name}`,
      twitchLogin: `manual_${name}`,
      gameMode: "pve",
      mapId: "woods",
      objective: "Help",
      inGameName: "Player",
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
  await link("assigned");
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
    .bind(JSON.stringify(Array(1001).fill(1)))
    .run();
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now }, env);
  expect(
    await db
      .prepare("SELECT count(*) n FROM recent_activity WHERE expiry_processed IS NULL")
      .first("n"),
  ).toBe(2); // One current viewer and one expired observation beyond the sweep limit.
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 60_000 }, env);
  expect(
    await db.prepare("SELECT count(*) FROM recent_activity WHERE expiry_processed IS NULL").raw(),
  ).toEqual([[1]]);
});

it("restores independently active Twitch bookings after resetting an assigned Discord owner", async () => {
  await book("viewer");
  await db
    .prepare("UPDATE user_mappings SET discord_user_id='discord',twitch_link_verified_at=?")
    .bind(now)
    .run();
  await repo.createRequest({
    sourceDeliveryId: "next",
    discordUserId: "discord",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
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
    }),
  ).toBe(true);
  await db.prepare("UPDATE user_mappings SET discord_user_id=NULL,updated_at=?").bind(now).run();
  expect(
    await db.prepare("SELECT count(*) n FROM help_requests WHERE board_visible=1").first("n"),
  ).toBe(2);
});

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
  await seedLegacyBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: "next",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pve",
    mapId: "customs",
    objective: "Help",
    inGameName: "Player",
    observedAt: new Date(now + 3600002),
  });
  expect(await totals()).toBe(3);
  expect(
    await db.prepare("SELECT expiry_processed FROM recent_activity WHERE user_id='viewer'").first(),
  ).toEqual({ expiry_processed: null });
});

it("cleans expired receipts on schedule and isolates cleanup failures from publishing", async () => {
  await db
    .prepare(
      "INSERT OR REPLACE INTO community_state(community_id,created_at,updated_at,receipt_cleanup_after) VALUES('butcoffee',1,1,0)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO event_receipts(platform,delivery_id,event_type,received_at) VALUES(1,'old','queue',0),(0,'new','activity',?)",
    )
    .bind(now)
    .run();
  const worker = createWorker(testCommunityConfig);
  await worker.scheduled({ scheduledTime: now }, env);
  expect(await db.prepare("SELECT delivery_id FROM event_receipts").raw()).toEqual([["new"]]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await db
    .prepare(
      "CREATE TRIGGER block_cleanup BEFORE UPDATE OF receipt_cleanup_after ON community_state BEGIN SELECT RAISE(ABORT,'cleanup failed'); END",
    )
    .run();
  await worker.scheduled({ scheduledTime: now + 900000 }, env);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("receipt_cleanup_failed"));
});
