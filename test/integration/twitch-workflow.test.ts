import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { TARKOV_MAPS } from "../../src/domain/maps/catalog";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { createTwitchEventSubSignature } from "../../src/infrastructure/twitch/eventsub";
import { seedBooking } from "../fixtures/booking";
import { testCommunityConfig } from "../fixtures/community";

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

function seedLegacyWaitingRequest(input: {
  deliveryId: string;
  gameMode: number;
  mapId: string;
  twitchLogin: string;
  twitchUserId: string;
}) {
  return seedBooking({
    ...input,
    sourcePlatform: "discord",
    sourceDeliveryId: input.deliveryId,
    gameMode: "pve",
    twitchLogin: "previous",
    objective: "Legacy task",
    observedAt: new Date(1),
  });
}
describe("Twitch private-pilot commands", () => {
  it("delivers a bounded queue reply with every mode and map active", async () => {
    for (const gameMode of ["pve", "pvp", "pvp-seasonal"] as const) {
      for (const map of TARKOV_MAPS) {
        await seedBooking({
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
      expect(
        await env.DB.prepare(
          "SELECT twitch_user_id,twitch_login,last_active_at,expiry_processed FROM users",
        ).raw(),
      ).toEqual([["twitch-viewer", "viewer", timestamp, null]]);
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
      expect(await env.DB.prepare("SELECT last_active_at t FROM users").first("t")).toBe(timestamp);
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

  it.each([false, true])(
    "keeps unverified Discord bookings out of !queue after relinking (%s)",
    async (relinked) => {
      await seedBooking({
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
      await env.DB.prepare("UPDATE users SET twitch_login=NULL,twitch_user_id=NULL").run();
      if (relinked)
        await env.DB.prepare(
          "INSERT INTO users(discord_user_id,twitch_user_id,twitch_login) VALUES('other','twitch-viewer','viewer')",
        ).run();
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
    await env.DB.prepare("ALTER TABLE users RENAME TO missing_users").run();
    try {
      await expect(deliver()).rejects.toThrow("no such table");
      expect(await env.DB.prepare("SELECT count(*) FROM event_receipts").first("count(*)")).toBe(0);
      expect(calls).not.toHaveBeenCalled();
    } finally {
      await env.DB.prepare("ALTER TABLE missing_users RENAME TO users").run();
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
    expect(await env.DB.prepare("SELECT 1 FROM users").first()).toBeNull();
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
