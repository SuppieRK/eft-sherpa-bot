import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { recordActivity } from "../../src/infrastructure/cloudflare/activity";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import { seedBooking } from "../fixtures/booking";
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
  return seedBooking({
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
    for (const id of ["12345", "silent", "idle"]) await book(id, now - 61 * 60000);
    expect(
      await db
        .prepare("SELECT count(*) FROM help_requests WHERE board_visible=1")
        .first("count(*)"),
    ).toBe(3);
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
            "SELECT discord_user_id,last_active_at FROM users WHERE expiry_processed IS NULL",
          )
          .all()
      ).results,
    ).toEqual([{ discord_user_id: "12345", last_active_at: now - 60000 }]);
    expect(
      await db.prepare("SELECT discord_user_id FROM help_requests WHERE board_visible=1").raw(),
    ).toEqual([["12345"]]);
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM activity_board_messages WHERE version>0")
        .first("n"),
    ).toBe(0);
  },
);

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
FROM help_requests r JOIN users a USING(discord_user_id)`)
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
    .prepare(`INSERT INTO users(discord_user_id,last_active_at)
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
SELECT 'other-'||i,? FROM n`)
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
    await seedBooking({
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
  expect(
    await db.prepare("SELECT 1 FROM users WHERE last_active_at IS NOT NULL").first(),
  ).toBeNull();
  expect(await db.prepare("SELECT board_visible FROM help_requests").first()).toEqual({
    board_visible: null,
  });
  await db.prepare("DELETE FROM help_requests").run();
  expect(await db.prepare("SELECT 1 FROM staff_leader_statistics").first()).toBeNull();
});

it("rolls back a withdrawal if the remaining request's activity cannot be saved", async () => {
  for (const mapId of ["woods", "customs"]) {
    await seedBooking({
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
      "CREATE TRIGGER stop_activity BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT,'activity failed'); END",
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
  expect(await db.prepare("SELECT last_active_at FROM users").first("last_active_at")).toBe(
    now + 1000,
  );
});

it.each([0, 1] as const)(
  "renews a chatting viewer on platform %i every five minutes without other writes",
  async (platform) => {
    await book("viewer");
    await db
      .prepare("UPDATE activity_board_messages SET message_id='m'||game_mode,version=1,rendered=1")
      .run();
    const metrics = new D1Metrics();
    const measured = instrumentD1Database(db, metrics);
    const observe = (at: number) => recordActivity(measured, platform, new Map([["viewer", at]]));
    const stored = () => db.prepare("SELECT last_active_at FROM users").first("last_active_at");
    for (let minute = 1; minute < 5; minute++)
      expect(await observe(now + minute * 60_000)).toBe(false);
    expect(await observe(now + 5 * 60_000 - 1)).toBe(false);
    expect(metrics.snapshot().rowsWritten).toBe(0);
    expect(await stored()).toBe(now);
    expect(await observe(now + 5 * 60_000)).toBe(true);
    expect(await stored()).toBe(now + 5 * 60_000);
    // Idle viewers return to the lists with their first message.
    await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 65 * 60_000 }, env);
    const visible = () =>
      db.prepare("SELECT board_visible FROM help_requests").first("board_visible");
    expect(await visible()).toBeNull();
    expect(await observe(now + 66 * 60_000)).toBe(true);
    expect(await visible()).toBe(1);
  },
);

it.each([false, true])(
  "redraws a fresh list for changes at once and for newer activity times after five minutes (assigned %s)",
  async (assigned) => {
    await book("viewer");
    if (assigned)
      await repo.changeAssignment({
        action: "take",
        requestId: 1,
        revision: 0,
        actor: "lead",
        streamer: false,
        now,
      });
    const drawn = (at: number) =>
      db
        .prepare("UPDATE activity_board_messages SET version=5,rendered=5,rendered_at=?")
        .bind(at)
        .run();
    const pending = () =>
      db.prepare("SELECT game_mode FROM activity_board_messages WHERE version>rendered").raw();
    const active = (at: number) =>
      db.prepare("UPDATE users SET last_active_at=?,expiry_processed=NULL").bind(at).run();

    await drawn(now + 1);
    await active(now + 5 * 60_000);
    expect(await pending()).toEqual([]);
    await active(now + 5 * 60_000 + 1);
    expect(await pending()).toEqual([[2]]);

    // A changed contact, a return from idle or a new booking cannot wait.
    await drawn(now + 60 * 60_000);
    await db.prepare("UPDATE users SET twitch_login='renamed'").run();
    expect(await pending()).toEqual([[2]]);
    await db.prepare("UPDATE users SET expiry_processed=1").run();
    await drawn(now + 60 * 60_000);
    await active(now + 60 * 60_000);
    expect(await pending()).toEqual([[2]]);
    await drawn(now + 60 * 60_000);
    await book("another", now + 60 * 60_000);
    expect(await pending()).toEqual([[2]]);
  },
);

it("looks up only the authors since the last turn of each channel", async () => {
  await book("viewer", now - 50 * 60_000);
  let channels = 18;
  let posted = now;
  vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path.endsWith("/threads/active")) return Promise.resolve(Response.json({ threads: [] }));
    if (path.endsWith("/channels"))
      return Promise.resolve(
        Response.json(Array.from({ length: channels }, (_, i) => ({ id: `${i + 10}`, type: 0 }))),
      );
    return Promise.resolve(
      Response.json([
        { author: { id: "viewer" }, type: 0, timestamp: new Date(posted).toISOString() },
      ]),
    );
  });
  const activeAfter = async (minutes: number, count: number) => {
    channels = count;
    posted = now - minutes * 60_000;
    await db
      .prepare("UPDATE users SET last_active_at=?")
      .bind(now - 50 * 60_000)
      .run();
    await createWorker(testCommunityConfig).scheduled({ scheduledTime: now }, env);
    return (
      (await db.prepare("SELECT last_active_at FROM users").first("last_active_at")) === posted
    );
  };
  expect(await activeAfter(5, 18)).toBe(true);
  expect(await activeAfter(7, 18)).toBe(false);
  // Fifty-four channels need three turns.
  expect(await activeAfter(7, 54)).toBe(true);
  expect(await activeAfter(9, 54)).toBe(false);
});

it("redraws an assigned viewer's list on contact changes but not on expiry", async () => {
  await book("viewer");
  const take = {
    action: "take",
    requestId: 1,
    revision: 0,
    actor: "lead",
    streamer: false,
  } as const;
  expect(await repo.changeAssignment({ ...take, now })).toBe(true);
  await db
    .prepare("UPDATE activity_board_messages SET message_id='m'||game_mode,version=1,rendered=1")
    .run();
  const pending = () =>
    db.prepare("SELECT count(*) n FROM activity_board_messages WHERE version>rendered").first("n");
  await db.prepare("UPDATE users SET expiry_processed=1").run();
  expect(await pending()).toBe(0);
  expect(await db.prepare("SELECT board_visible v FROM help_requests").first("v")).toBe(1);
  await db.prepare("UPDATE users SET twitch_login='renamed'").run();
  expect(await pending()).toBe(1);
});

it("reports D1 usage for each scheduled run", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const worker = createWorker(testCommunityConfig);
  await worker.scheduled({ scheduledTime: now }, env);
  const usage = info.mock.calls
    .map(([entry]) => JSON.parse(String(entry)) as Record<string, unknown>)
    .find((entry) => entry.code === "worker_scheduled");
  expect(usage).toMatchObject({ outcome: "ok" });
  expect(usage?.d1Statements).toBeGreaterThan(0);
  const broken = {
    ...env,
    DB: {
      prepare: () => {
        throw new Error("private detail");
      },
    } as unknown as D1Database,
  };
  await expect(worker.scheduled({ scheduledTime: now }, broken)).rejects.toThrow("private detail");
  expect(error).toHaveBeenCalledWith(expect.stringContaining('"code":"worker_scheduled"'));
  expect(JSON.stringify(error.mock.calls)).not.toContain("private detail");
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

it("updates the activity time on a clean board and drains a burst of expired observations", async () => {
  await book("renewed");
  await db
    .prepare("UPDATE activity_board_messages SET version=1,rendered=1 WHERE game_mode=2")
    .run();
  await db.prepare("UPDATE users SET last_active_at=last_active_at+100").run();
  expect(
    await db
      .prepare("SELECT version FROM activity_board_messages WHERE game_mode=2")
      .first("version"),
  ).toBe(2);
  await db
    .prepare(
      "UPDATE activity_board_messages SET lease_token='publisher',activity_pending=0 WHERE game_mode=2",
    )
    .run();
  await db.prepare("UPDATE users SET last_active_at=last_active_at+100").run();
  expect(
    await db
      .prepare("SELECT version,activity_pending FROM activity_board_messages WHERE game_mode=2")
      .raw(),
  ).toEqual([[2, 1]]);
  // Changes to the visible contact still need an immediate follow-up.
  await db.prepare("UPDATE users SET twitch_login='renamed'").run();
  expect(
    await db
      .prepare("SELECT version FROM activity_board_messages WHERE game_mode=2")
      .first("version"),
  ).toBe(3);
  await db
    .prepare(
      "UPDATE activity_board_messages SET version=0,rendered=0,lease_token=NULL,activity_pending=0",
    )
    .run();
  await db
    .prepare("INSERT INTO users(discord_user_id,last_active_at) SELECT key,1 FROM json_each(?)")
    .bind(JSON.stringify(Array(1001).fill(1)))
    .run();
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now }, env);
  expect(
    await db.prepare("SELECT count(*) n FROM users WHERE expiry_processed IS NULL").first("n"),
  ).toBe(2); // One current viewer and one expired observation beyond the sweep limit.
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 60_000 }, env);
  expect(
    await db.prepare("SELECT count(*) FROM users WHERE expiry_processed IS NULL").raw(),
  ).toEqual([[1]]);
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
