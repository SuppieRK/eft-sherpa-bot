import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { TARKOV_MAPS } from "../../src/domain/maps/catalog";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { createTwitchEventSubSignature } from "../../src/infrastructure/twitch/eventsub";
import { beforeBatch } from "../fixtures/before-batch";
import { testCommunityConfig } from "../fixtures/community";
import { seedUserMapping } from "../fixtures/user-mapping";

const testEnvironment = env as CloudflareEnvironment;
const worker = createWorker(testCommunityConfig);

function requestBody(value: BodyInit | null | undefined): string {
  if (typeof value !== "string") throw new Error("Expected a string request body");
  return value;
}

interface TwitchEventIdentity {
  chatterUserId: string;
  chatterUserLogin: string;
  messageId: string;
}

async function eventSubRequest(
  text: string,
  deliveryId = "twitch-delivery",
  identity: TwitchEventIdentity = {
    chatterUserId: "twitch-viewer",
    chatterUserLogin: "viewer",
    messageId: "chat-message",
  },
): Promise<Request> {
  const timestamp = new Date().toISOString();
  const body = JSON.stringify({
    subscription: { type: "channel.chat.message" },
    event: {
      broadcaster_user_id: testCommunityConfig.twitch.broadcasterUserId,
      broadcaster_user_login: "butcoffee",
      chatter_user_id: identity.chatterUserId,
      chatter_user_login: identity.chatterUserLogin,
      message_id: identity.messageId,
      message: { text },
    },
  });
  const signature = await createTwitchEventSubSignature(
    "test-eventsub-secret-is-long-enough",
    deliveryId,
    timestamp,
    body,
  );
  return new Request("https://example.com/webhooks/twitch/eventsub", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Twitch-Eventsub-Message-Id": deliveryId,
      "Twitch-Eventsub-Message-Timestamp": timestamp,
      "Twitch-Eventsub-Message-Signature": signature,
      "Twitch-Eventsub-Message-Type": "notification",
      "Twitch-Eventsub-Subscription-Type": "channel.chat.message",
    },
    body,
  });
}

afterEach(() => vi.restoreAllMocks());

it("preserves an existing Twitch booking and a signed queue receipt across the Worker-first upgrade", async () => {
  const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
    MIGRATION_DB: D1Database;
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  };
  await applyD1Migrations(db, migrations.slice(0, 19));
  const api = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ data: [{ message_id: "sent", is_sent: true }] }));
  await new D1MvpRepository(db).createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "prior",
    twitchUserId: "twitch-viewer",
    twitchLogin: "viewer",
    gameMode: "pve",
    mapId: "customs",
    objective: "Pocket watch",
    observedAt: new Date(Date.now() - 10000),
  });
  const request = await eventSubRequest("!queue", "during-upgrade");
  const deliver = async () => {
    const context = createExecutionContext();
    const response = await worker.fetch(request.clone(), { ...testEnvironment, DB: db }, context);
    await waitOnExecutionContext(context);
    expect(response.status).toBe(204);
  };
  await deliver();
  const bookings = () =>
    db
      .prepare(
        "SELECT id,source_delivery_id,twitch_user_id,objective,state,created_at FROM help_requests",
      )
      .raw();
  const saved = await bookings();
  expect(saved).toHaveLength(1);
  await applyD1Migrations(db, migrations.slice(19, 20));
  await deliver();
  expect(await bookings()).toEqual(saved);
  expect(
    await db
      .prepare("SELECT open_count,available_count FROM activity_board_messages WHERE game_mode=2")
      .raw(),
  ).toEqual([[1, 1]]);
  expect(api).toHaveBeenCalledTimes(1);
});

async function seedLegacyWaitingRequest(input: {
  deliveryId: string;
  gameMode: number;
  mapId: string;
  twitchLogin: string;
  twitchUserId: string;
}): Promise<number> {
  const observedAt = new Date("2096-08-15T20:00:00.000Z");
  await seedUserMapping({
    twitchLogin: input.twitchLogin,
    twitchUserId: input.twitchUserId,
    observedAt,
  });
  const row = await env.DB.prepare(
    `INSERT INTO help_requests
       (source_platform, source_delivery_id, twitch_user_id, twitch_login, in_game_name,
        game_mode, map_id, objective, created_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, 'Legacy task', ?, ?)
     RETURNING id`,
  )
    .bind(
      input.deliveryId,
      input.twitchUserId,
      input.twitchLogin,
      input.twitchLogin,
      input.gameMode,
      input.mapId,
      observedAt.getTime(),
      observedAt.getTime(),
    )
    .first<{ id: number }>();
  if (row === null) throw new Error("Legacy request was not seeded");
  return row.id;
}

describe("Twitch private-pilot commands", () => {
  it("delivers a bounded queue reply with every mode and map active", async () => {
    const repo = new D1MvpRepository(env.DB);
    for (const gameMode of ["pve", "pvp", "pvp-seasonal"] as const) {
      for (const map of TARKOV_MAPS) {
        await repo.createRequest({
          sourcePlatform: "twitch",
          sourceDeliveryId: `${gameMode}-${map.id}`,
          twitchUserId: "twitch-viewer",
          twitchLogin: "viewer",
          gameMode,
          inGameName: "PMC",
          mapId: map.id,
          objective: "Task",
          observedAt: new Date(),
        });
      }
    }
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      const message = (JSON.parse(requestBody(init?.body)) as { message: string }).message;
      sent.push(message);
      return Promise.resolve(Response.json({ data: [{ message_id: "bounded", is_sent: true }] }));
    });
    const context = createExecutionContext();
    await worker.fetch(await eventSubRequest("!queue", "all-pairs"), testEnvironment, context);
    await waitOnExecutionContext(context);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.length).toBeLessThanOrEqual(500);
    expect(sent[0]).toContain("Open request:");
    expect(sent[0]).toMatch(/\d+ more/);
  });

  it.each(["hello", "!queue", "!request pve woods help"])(
    "uses the signed chat time of %s only for the open requester, even on delayed replay",
    async (text) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({ data: [{ message_id: "activity", is_sent: true }] }),
      );
      const id = await seedLegacyWaitingRequest({
        deliveryId: "legacy",
        gameMode: 2,
        mapId: "woods",
        twitchLogin: "viewer",
        twitchUserId: "twitch-viewer",
      });
      const older = await eventSubRequest("earlier", "older");
      const latest = await eventSubRequest(text, "newer");
      const timestamp = Date.parse(latest.headers.get("Twitch-Eventsub-Message-Timestamp") ?? "");
      const context = createExecutionContext();
      await worker.fetch(latest, testEnvironment, context);
      await waitOnExecutionContext(context);
      expect((await env.DB.prepare("SELECT * FROM recent_activity").all()).results).toEqual([
        {
          platform: 1,
          user_id: "twitch-viewer",
          last_active_at: timestamp,
          expiry_processed: null,
        },
      ]);
      if (text.startsWith("!request")) {
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(await env.DB.prepare("SELECT count(*) FROM event_receipts").first("count(*)")).toBe(
          0,
        );
        expect(await env.DB.prepare("SELECT objective FROM help_requests").raw()).toEqual([
          ["Legacy task"],
        ]);
      }
      const delayed = createExecutionContext();
      await worker.fetch(older, testEnvironment, delayed);
      await waitOnExecutionContext(delayed);
      expect(await env.DB.prepare("SELECT last_active_at t FROM recent_activity").first("t")).toBe(
        timestamp,
      );
      expect(
        await env.DB.prepare("SELECT board_visible FROM help_requests WHERE id=?").bind(id).first(),
      ).toEqual({ board_visible: 1 });
    },
  );

  it.each([
    "!request",
    "!request pve customs help",
    "  !REQUEST seasonal woods  ",
    "ordinary chat",
    "!queue customs",
    "!position",
    "!stats",
  ])(
    "discards %s from a non-requester with one guarded observation and no writes",
    async (text) => {
      const calls = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected platform request"));
      const metrics = new D1Metrics();
      const context = createExecutionContext();
      const response = await worker.fetch(
        await eventSubRequest(text),
        {
          ...testEnvironment,
          DB: instrumentD1Database(env.DB, metrics),
        },
        context,
      );
      await waitOnExecutionContext(context);
      expect(response.status).toBe(204);
      expect(calls).not.toHaveBeenCalled();
      expect(metrics.snapshot()).toMatchObject({
        bindingCalls: 1,
        statements: 1,
        rowsWritten: 0,
      });
    },
  );

  it("lets staff replace an old Twitch placeholder once without changing other names", async () => {
    const repo = new D1MvpRepository(env.DB);
    await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "old",
      twitchUserId: "owner",
      twitchLogin: "viewer",
      inGameName: "viewer",
      gameMode: "pve",
      mapId: "woods",
      objective: "Help",
      observedAt: new Date(),
    });
    const input = {
      twitchLogin: "viewer",
      expectedTwitchId: "owner",
      correct: true,
      inGameName: "Actual PMC",
      changedAt: new Date(),
    };
    expect((await repo.completeMissingInGameNameAndGet(input)).outcome).toBe("updated");
    expect(
      (await repo.completeMissingInGameNameAndGet({ ...input, inGameName: "Other" })).outcome,
    ).toBe("stale");
  });

  it.each([false, true])(
    "keeps unverified Discord bookings out of !queue after relinking (%s)",
    async (relinked) => {
      const repo = new D1MvpRepository(env.DB);
      await repo.createRequest({
        sourcePlatform: "discord",
        sourceDeliveryId: "original",
        discordUserId: "discord-viewer",
        twitchUserId: "twitch-viewer",
        twitchLogin: "viewer",
        gameMode: "pve",
        mapId: "customs",
        objective: "private goal",
        inGameName: "PMC",
        observedAt: new Date(),
      });
      if (relinked) {
        await env.DB.exec("UPDATE user_mappings SET discord_user_id='other'");
        await env.DB.exec("UPDATE user_mappings SET twitch_link_verified_at=1");
      }
      const calls = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(() =>
          Promise.resolve(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] })),
        );
      const context = createExecutionContext();
      await worker.fetch(await eventSubRequest("!queue"), testEnvironment, context);
      await waitOnExecutionContext(context);
      const reply = requestBody(calls.mock.calls[0]?.[1]?.body);
      expect(reply).toContain("/request in Discord");
      expect(reply).not.toContain("Customs");
      expect(await env.DB.prepare("SELECT count(*) n FROM help_requests").first("n")).toBe(1);
    },
  );

  it("uses authenticated Twitch identity in the combined queue response", async () => {
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        Promise.resolve(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] })),
      );
    await seedLegacyWaitingRequest({
      deliveryId: "legacy",
      gameMode: 2,
      mapId: "woods",
      twitchLogin: "viewer",
      twitchUserId: "twitch-viewer",
    });
    const context = createExecutionContext();
    await worker.fetch(await eventSubRequest("!queue"), testEnvironment, context);
    await waitOnExecutionContext(context);
    const reply = requestBody(twitchFetch.mock.calls[0]?.[1]?.body);
    expect(reply).toContain("Woods");
    expect(reply).toContain("Open request:");
    expect(reply).not.toContain("ahead");
    expect(reply).not.toContain("C1");
  });

  it("keeps one request visible after Twitch authenticates a renamed login", async () => {
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] }));
    await new D1MvpRepository(env.DB).createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "prior",
      twitchUserId: "stable-rename-viewer",
      twitchLogin: "old_viewer_name",
      gameMode: "pve",
      mapId: "customs",
      objective: "Renamed task",
      observedAt: new Date(1000),
    });
    const queueContext = createExecutionContext();
    await worker.fetch(
      await eventSubRequest("!queue", "rename-queue", {
        chatterUserId: "stable-rename-viewer",
        chatterUserLogin: "new_viewer_name",
        messageId: "rename-chat-queue",
      }),
      testEnvironment,
      queueContext,
    );
    await waitOnExecutionContext(queueContext);

    expect(requestBody(twitchFetch.mock.calls[0]?.[1]?.body)).toContain("Open request:");
    await expect(
      env.DB.prepare(
        `SELECT count(*) AS count, min(twitch_login) AS twitchLogin
         FROM help_requests WHERE state IN (0, 1)`,
      ).first(),
    ).resolves.toEqual({ count: 1, twitchLogin: "new_viewer_name" });
  });

  it("resolves a recycled login by ID without transferring the former profile for !queue", async () => {
    const repo = new D1MvpRepository(env.DB);
    await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "original",
      twitchUserId: "former",
      twitchLogin: "viewer",
      discordUserId: "original-discord",
      gameMode: "pve",
      mapId: "customs",
      objective: "Old goal",
      inGameName: "Old PMC",
      observedAt: new Date(1000),
    });
    await env.DB.exec("UPDATE user_mappings SET twitch_link_verified_at=1000");
    await env.DB.exec(
      "UPDATE activity_board_messages SET version=1,rendered=1,message_id='old' WHERE game_mode=2",
    );
    const calls = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
      if (typeof url === "string" && url.endsWith("/messages/old"))
        return Promise.resolve(Response.json({ id: "old" }));
      if (typeof url === "string" && url.includes("/users?"))
        return Promise.resolve(
          Response.json({
            data: [
              { id: "former", login: "renamed" },
              { id: "twitch-viewer", login: "viewer" },
            ],
          }),
        );
      return Promise.resolve(Response.json({ data: [{ is_sent: true, message_id: "sent" }] }));
    });
    const context = createExecutionContext();
    await worker.fetch(await eventSubRequest("!queue", "reuse"), testEnvironment, context);
    await waitOnExecutionContext(context);
    expect(await repo.findUserMappingByTwitchLogin("renamed")).toMatchObject({
      twitchUserId: "former",
      discordUserId: "original-discord",
      inGameName: "Old PMC",
      linkVerified: true,
    });
    expect(await repo.findUserMappingByTwitchLogin("viewer")).toEqual({
      twitchLogin: "viewer",
      twitchUserId: "twitch-viewer",
      twitchIdentityObserved: true,
    });
    expect(
      calls.mock.calls.find(
        ([url]) => typeof url === "string" && url.endsWith("/messages/old"),
      )?.[1]?.body,
    ).toContain("renamed");
  });

  it("separates a manual profile and its Discord booking before assigning a verified owner's new login", async () => {
    const repo = new D1MvpRepository(env.DB, () => Promise.resolve("renamed"));
    await repo.createRequest({
      sourcePlatform: "discord",
      sourceDeliveryId: "manual",
      twitchLogin: "renamed",
      discordUserId: "manual-discord",
      gameMode: "pvp",
      mapId: "woods",
      objective: "Keep",
      inGameName: "Manual PMC",
      observedAt: new Date(1000),
    });
    await repo.observeTwitchIdentity({
      twitchLogin: "viewer",
      twitchUserId: "former",
      observedAt: new Date(2000),
    });
    await env.DB.exec(
      "UPDATE activity_board_messages SET version=1,rendered=1,message_id='manual-board' WHERE game_mode=1",
    );
    await repo.observeTwitchIdentity({
      twitchLogin: "viewer",
      twitchUserId: "new",
      observedAt: new Date(3000),
    });
    expect(await repo.findUserMappingByTwitchLogin("viewer")).toEqual({
      twitchUserId: "new",
      twitchLogin: "viewer",
      twitchIdentityObserved: true,
    });
    expect(
      (
        await repo.completeMissingInGameNameAndGet({
          twitchLogin: "renamed",
          expectedTwitchId: null,
          correct: false,
          inGameName: "Stale edit",
          changedAt: new Date(4000),
        })
      ).outcome,
    ).toBe("stale");
    expect(await repo.findUserMappingByTwitchLogin("renamed")).toEqual({
      twitchUserId: "former",
      twitchLogin: "renamed",
      twitchIdentityObserved: true,
    });
    expect(
      await env.DB.prepare(
        "SELECT u.discord_user_id,u.twitch_user_id,u.in_game_name,r.twitch_login GLOB 'retired-*',r.state FROM help_requests r JOIN user_mappings u USING(twitch_login)",
      ).raw(),
    ).toEqual([["manual-discord", null, "Manual PMC", 1, 1]]);
    expect(
      await env.DB.prepare(
        "SELECT open_count,available_count,version>rendered FROM activity_board_messages WHERE game_mode=1",
      ).raw(),
    ).toEqual([[1, 1, 1]]);
  });

  it("replies without displacing a third owner when the former login is occupied", async () => {
    await env.DB.exec(
      "INSERT INTO user_mappings(twitch_login,twitch_user_id,created_at,updated_at) VALUES('viewer','former',1,1),('occupied','third',1,1)",
    );
    const calls = vi.spyOn(globalThis, "fetch").mockImplementation((url) =>
      Promise.resolve(
        Response.json({
          data:
            typeof url === "string" && url.includes("/users?")
              ? [
                  { id: "former", login: "occupied" },
                  { id: "twitch-viewer", login: "viewer" },
                ]
              : [{ is_sent: true, message_id: "sent" }],
        }),
      ),
    );
    const context = createExecutionContext();
    await worker.fetch(await eventSubRequest("!queue", "occupied"), testEnvironment, context);
    await waitOnExecutionContext(context);
    expect(calls.mock.calls.at(-1)?.[1]?.body).toContain("kept separate");
    expect(
      await env.DB.prepare(
        "SELECT twitch_login,twitch_user_id FROM user_mappings ORDER BY twitch_login",
      ).raw(),
    ).toEqual([
      ["occupied", "third"],
      ["viewer", "former"],
    ]);
  });

  it("rolls back a booking when the login changes owners before the batch", async () => {
    const repo = new D1MvpRepository(env.DB, () => Promise.resolve("retired-abcdef0123456789"));
    await repo.observeTwitchIdentity({
      twitchLogin: "viewer",
      twitchUserId: "former",
      observedAt: new Date(1000),
    });
    const racing = new D1MvpRepository(
      beforeBatch(() =>
        repo.observeTwitchIdentity({
          twitchLogin: "viewer",
          twitchUserId: "next",
          observedAt: new Date(3000),
        }),
      ),
    );
    await expect(
      racing.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: "race",
        twitchUserId: "former",
        twitchLogin: "viewer",
        gameMode: "pve",
        mapId: "woods",
        objective: "Delayed",
        observedAt: new Date(2000),
      }),
    ).rejects.toThrow("identity_changed");
    expect(
      await env.DB.prepare(
        "SELECT twitch_user_id FROM user_mappings WHERE twitch_login='viewer'",
      ).raw(),
    ).toEqual([["next"]]);
    expect(
      await env.DB.prepare(
        "SELECT sum(open_count),sum(available_count) FROM activity_board_messages",
      ).raw(),
    ).toEqual([[0, 0]]);
  });

  it("keeps a retired account's booking separate and unreachable by the recycled Twitch name", async () => {
    const repo = new D1MvpRepository(env.DB);
    await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "original",
      twitchUserId: "former",
      twitchLogin: "viewer",
      gameMode: "pve",
      mapId: "customs",
      objective: "Old goal",
      observedAt: new Date(Date.now() - 10000),
    });
    vi.spyOn(globalThis, "fetch").mockImplementation((url) =>
      Promise.resolve(
        typeof url === "string" && url.includes("/users?")
          ? Response.json({ data: [{ id: "twitch-viewer", login: "viewer" }] })
          : Response.json({ data: [{ is_sent: true, message_id: "sent" }] }),
      ),
    );
    const context = createExecutionContext();
    await worker.fetch(await eventSubRequest("!queue", "recycled"), testEnvironment, context);
    await waitOnExecutionContext(context);
    const counts = () =>
      env.DB.prepare(
        "SELECT open_count,available_count FROM activity_board_messages WHERE game_mode=2",
      ).raw();
    expect(await counts()).toEqual([[1, 0]]);
    await env.DB.exec(
      "INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(1,'former',1000) ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=last_active_at+1000,expiry_processed=NULL",
    );
    expect(await counts()).toEqual([[1, 0]]);
    expect(
      await env.DB.prepare(
        "SELECT board_visible,last_active_at>0 FROM help_requests JOIN recent_activity ON platform=1 AND user_id=twitch_user_id WHERE user_id='former'",
      ).raw(),
    ).toEqual([[null, 1]]);
    await expect(
      repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: "delayed",
        twitchUserId: "former",
        twitchLogin: "viewer",
        gameMode: "pve",
        mapId: "woods",
        objective: "Delayed",
        observedAt: new Date(1000),
      }),
    ).rejects.toMatchObject({ name: "StableTwitchIdentityConflictError" });
    expect(await counts()).toEqual([[1, 0]]);
    const directory = await repo.getUserDirectoryPage({ direction: "first" });
    const former = directory.entries.find((entry) => entry.twitchUserId === "former");
    expect(await repo.findUserMappingByTwitchLogin(former?.twitchLogin ?? "")).toEqual(former);
  });

  it("does not replace another verified identity before a queue lookup", async () => {
    const repo = new D1MvpRepository(testEnvironment.DB);
    await repo.observeTwitchIdentity({
      twitchLogin: "viewer",
      twitchUserId: "old-twitch-id",
      observedAt: new Date("2096-08-15T20:00:00.000Z"),
    });
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] }));
    const context = createExecutionContext();
    await worker.fetch(await eventSubRequest("!queue", "queue-observe"), testEnvironment, context);
    await waitOnExecutionContext(context);

    expect(twitchFetch).toHaveBeenCalledTimes(1);
    expect(requestBody(twitchFetch.mock.calls[0]?.[1]?.body)).toContain(
      "could not verify that Twitch login",
    );
    await expect(
      env.DB.prepare(
        `SELECT twitch_user_id AS twitchUserId FROM user_mappings WHERE twitch_login = 'viewer'`,
      ).first(),
    ).resolves.toEqual({ twitchUserId: "old-twitch-id" });
  });

  it("ignores the removed position command", async () => {
    const twitchFetch = vi.spyOn(globalThis, "fetch");
    const context = createExecutionContext();
    expect(
      (
        await worker.fetch(
          await eventSubRequest("!position", "removed-position"),
          testEnvironment,
          context,
        )
      ).status,
    ).toBe(204);
    await waitOnExecutionContext(context);
    expect(twitchFetch).not.toHaveBeenCalled();
  });

  it("releases a failed queue claim so the same signed delivery can retry", async () => {
    const calls = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] }));
    const request = await eventSubRequest("!queue", "retry-queue");
    const deliver = async () => {
      const context = createExecutionContext();
      try {
        return await worker.fetch(request.clone(), testEnvironment, context);
      } finally {
        await waitOnExecutionContext(context);
      }
    };
    await env.DB.prepare(
      "CREATE TRIGGER reject_viewer BEFORE INSERT ON user_mappings BEGIN SELECT RAISE(ABORT,'storage unavailable'); END",
    ).run();
    try {
      await expect(deliver()).rejects.toThrow("storage unavailable");
      expect(await env.DB.prepare("SELECT count(*) FROM event_receipts").first("count(*)")).toBe(0);
      expect(calls).not.toHaveBeenCalled();
    } finally {
      await env.DB.exec("DROP TRIGGER reject_viewer");
    }
    expect((await deliver()).status).toBe(204);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("answers !queue once when EventSub repeats a delivery", async () => {
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] }));
    const request = await eventSubRequest("!queue");
    const firstContext = createExecutionContext();
    expect((await worker.fetch(request.clone(), testEnvironment, firstContext)).status).toBe(204);
    await waitOnExecutionContext(firstContext);
    const duplicateContext = createExecutionContext();
    expect((await worker.fetch(request.clone(), testEnvironment, duplicateContext)).status).toBe(
      204,
    );
    await waitOnExecutionContext(duplicateContext);

    expect(twitchFetch).toHaveBeenCalledTimes(1);
    expect(
      await env.DB.prepare(
        `SELECT CASE reply_status WHEN 1 THEN 'sent' ELSE 'other' END AS replyStatus,
                reply_attempts AS attempts
         FROM event_receipts WHERE platform = 1`,
      ).first(),
    ).toEqual({ replyStatus: "sent", attempts: 1 });
    expect(
      await env.DB.prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId
         FROM user_mappings`,
      ).first(),
    ).toEqual({ twitchLogin: "viewer", twitchUserId: "twitch-viewer" });
  });

  it("answers ten concurrent copies of one queue delivery once", async () => {
    const calls = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] }));
    const request = await eventSubRequest("!queue", "overlap");
    const contexts = Array.from({ length: 10 }, () => createExecutionContext());

    const responses = await Promise.all(
      contexts.map((context) => worker.fetch(request.clone(), testEnvironment, context)),
    );
    await Promise.all(contexts.map((context) => waitOnExecutionContext(context)));

    expect(responses.map(({ status }) => status)).toEqual(Array.from({ length: 10 }, () => 204));
    expect(calls).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare("SELECT count(*) FROM help_requests").first("count(*)")).toBe(0);
    await expect(
      env.DB.prepare(`SELECT reply_attempts AS attempts FROM event_receipts`).first(),
    ).resolves.toEqual({ attempts: 1 });
  });

  it("claims one retry after an overlapping Twitch reply failure", async () => {
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
    const request = await eventSubRequest("!queue", "failed-retry");
    const firstContext = createExecutionContext();
    await worker.fetch(request.clone(), testEnvironment, firstContext);
    await waitOnExecutionContext(firstContext);
    twitchFetch.mockResolvedValue(
      Response.json({ data: [{ message_id: "retry-message", is_sent: true }] }),
    );
    const retryContexts = Array.from({ length: 5 }, () => createExecutionContext());

    await Promise.all(
      retryContexts.map((context) => worker.fetch(request.clone(), testEnvironment, context)),
    );
    await Promise.all(retryContexts.map((context) => waitOnExecutionContext(context)));

    expect(twitchFetch).toHaveBeenCalledTimes(2);
    await expect(
      env.DB.prepare(
        `SELECT reply_status AS replyStatus, reply_attempts AS attempts
         FROM event_receipts WHERE platform = 1 AND delivery_id = 'failed-retry'`,
      ).first(),
    ).resolves.toEqual({ replyStatus: 1, attempts: 2 });
  });

  it("does not resend after an ambiguous Twitch transport failure", async () => {
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("The connection closed after the request was sent"));
    const request = await eventSubRequest("!queue", "ambiguous-send");
    const firstContext = createExecutionContext();
    await worker.fetch(request.clone(), testEnvironment, firstContext);
    await waitOnExecutionContext(firstContext);
    const replayContext = createExecutionContext();
    await worker.fetch(request.clone(), testEnvironment, replayContext);
    await waitOnExecutionContext(replayContext);

    expect(twitchFetch).toHaveBeenCalledTimes(1);
    await expect(
      env.DB.prepare(
        `SELECT reply_status AS replyStatus, reply_attempts AS attempts,
                twitch_send_token IS NOT NULL AS sendClaimed
         FROM event_receipts WHERE platform = 1 AND delivery_id = 'ambiguous-send'`,
      ).first(),
    ).resolves.toEqual({ replyStatus: 0, attempts: 1, sendClaimed: 1 });
  });

  it("does not resend when Twitch succeeds but reply acknowledgement storage fails", async () => {
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        Promise.resolve(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] })),
      );
    await env.DB.prepare(
      `CREATE TRIGGER test_fail_twitch_reply_ack
       BEFORE UPDATE OF reply_status ON event_receipts
       WHEN NEW.reply_status = 1
       BEGIN
         SELECT RAISE(ABORT, 'simulated Twitch acknowledgement failure');
       END`,
    ).run();
    const request = await eventSubRequest("!queue", "acknowledgement-failure");
    try {
      const firstContext = createExecutionContext();
      await worker.fetch(request.clone(), testEnvironment, firstContext);
      await waitOnExecutionContext(firstContext);
      const replayContext = createExecutionContext();
      await worker.fetch(request.clone(), testEnvironment, replayContext);
      await waitOnExecutionContext(replayContext);
    } finally {
      await env.DB.prepare(`DROP TRIGGER test_fail_twitch_reply_ack`).run();
    }

    expect(twitchFetch).toHaveBeenCalledTimes(1);
    await expect(
      env.DB.prepare(
        `SELECT reply_status AS replyStatus, reply_attempts AS attempts,
                twitch_send_token IS NOT NULL AS sendClaimed
         FROM event_receipts
         WHERE platform = 1 AND delivery_id = 'acknowledgement-failure'`,
      ).first(),
    ).resolves.toEqual({ replyStatus: 0, attempts: 0, sendClaimed: 1 });
  });

  it("keeps public commands available in the MVP environment", async () => {
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "sent-message", is_sent: true }] }));
    const context = createExecutionContext();
    expect(
      (
        await worker.fetch(
          await eventSubRequest("!queue", "mvp-command"),
          { ...testEnvironment, APP_ENV: "mvp" },
          context,
        )
      ).status,
    ).toBe(204);
    await waitOnExecutionContext(context);
    expect(twitchFetch).toHaveBeenCalledTimes(1);
    expect(requestBody(twitchFetch.mock.calls[0]?.[1]?.body)).toContain("Use /request in Discord");
  });
});
