import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const now = new Date("2096-08-15T21:00:00.000Z");

function repository(): D1MvpRepository {
  return new D1MvpRepository(env.DB);
}

async function ensureCommunityState(): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO community_state (community_id, created_at, updated_at)
     VALUES ('butcoffee', 0, 0)`,
  ).run();
}

async function seedVerified() {
  await env.DB.prepare(
    "INSERT INTO users(discord_user_id,twitch_login,twitch_user_id,twitch_prompted) VALUES('d','viewer','t',1)",
  ).run();
}

describe("requests, receipts and identities", () => {
  it("rolls back a profile change when an insert fails", async () => {
    await seedVerified();
    await env.DB.prepare(
      "CREATE TRIGGER reject_booking BEFORE INSERT ON help_requests BEGIN SELECT RAISE(ABORT,'storage failed'); END",
    ).run();
    try {
      await expect(
        repository().createRequest({
          sourceDeliveryId: "first",
          discordUserId: "d",
          inGameName: "New PMC",
          mapId: "woods",
          gameMode: "pve",
          objective: "Help",
          observedAt: now,
        }),
      ).rejects.toThrow("storage failed");
      expect(
        await env.DB.prepare("SELECT last_active_at,twitch_prompted FROM users").raw(),
      ).toEqual([[null, 1]]);
    } finally {
      await env.DB.exec("DROP TRIGGER reject_booking");
    }
  });
  it("replays the closed booking before a newer active match", async () => {
    await seedVerified();
    const input = {
      inGameName: "PMC",
      sourceDeliveryId: "original",
      discordUserId: "d",
      gameMode: "pve" as const,
      mapId: "customs",
      objective: "Task",
      observedAt: now,
    };
    const repo = repository();
    expect(await repo.createRequest(input)).toMatchObject({ outcome: "created" });
    await repo.changeAssignment({
      action: "withdraw",
      requestId: 1,
      actor: "d",
      revision: 0,
      streamer: false,
      now: now.getTime() + 1,
    });
    const second = await repo.createRequest({ ...input, sourceDeliveryId: "later" });
    expect(second?.outcome).toBe("created");
    const metrics = new D1Metrics();
    const replay = await new D1MvpRepository(instrumentD1Database(env.DB, metrics)).createRequest(
      input,
    );
    expect(replay).toMatchObject({
      outcome: "duplicate_delivery",
    });
    expect(metrics.snapshot().statements).toBe(4);
  });
  it("allows the same viewer to request one map in different modes", async () => {
    const repo = repository();
    await seedVerified();
    const base = {
      discordUserId: "d",
      inGameName: "Same PMC",
      mapId: "customs",
      objective: "Task",
      observedAt: now,
    };
    await expect(
      repo.createRequest({ ...base, sourceDeliveryId: "same-pve", gameMode: "pve" }),
    ).resolves.toMatchObject({ outcome: "created" });
    const metrics = new D1Metrics();
    const measured = new D1MvpRepository(instrumentD1Database(env.DB, metrics));
    await expect(
      measured.createRequest({ ...base, sourceDeliveryId: "same-pvp", gameMode: "pvp" }),
    ).resolves.toMatchObject({ outcome: "created" });
    expect(metrics.snapshot()).toMatchObject({ bindingCalls: 1, statements: 3 });
    await expect(
      repo.createRequest({ ...base, sourceDeliveryId: "same-pve-again", gameMode: "pve" }),
    ).resolves.toMatchObject({ outcome: "created" });
  });

  it("captures statement details only when explicitly enabled", async () => {
    const totalsOnly = new D1Metrics();
    await new D1MvpRepository(instrumentD1Database(env.DB, totalsOnly)).getDiagnostics();
    expect(totalsOnly.statementDetails()).toEqual([]);

    const detailed = new D1Metrics(true);
    await new D1MvpRepository(instrumentD1Database(env.DB, detailed)).getDiagnostics();
    expect(detailed.statementDetails()).toHaveLength(2);
    expect(detailed.statementDetails().every((statement) => statement.queryId.length > 0)).toBe(
      true,
    );
    expect(
      detailed.statementDetails().reduce((sum, statement) => sum + statement.statements, 0),
    ).toBe(detailed.snapshot().statements);
  });

  it("expires old delivery receipts only during leased maintenance", async () => {
    const repo = repository();
    await ensureCommunityState();
    const old = new Date(now.getTime() - 25 * 60 * 60 * 1_000);
    await repo.claimDiscordMutation("old", "component", old, old);
    await expect(repo.claimDiscordMutation("recent", "component", now, now)).resolves.toEqual(
      expect.any(String),
    );
    await expect(
      repo.claimDiscordMutation("recent", "component", now, now),
    ).resolves.toBeUndefined();
    await expect(repo.maintainExpiredReceipts(now)).resolves.toEqual({ ran: true, deleted: 1 });
    const receipts = await env.DB.prepare(
      `SELECT delivery_id AS deliveryId FROM event_receipts ORDER BY delivery_id`,
    ).all<{ deliveryId: string }>();
    expect(receipts.results).toEqual([{ deliveryId: "recent" }]);
  });

  it("reclaims only incomplete expired Discord mutation receipts", async () => {
    const repo = repository();
    const firstToken = await repo.claimDiscordMutation("retryable", "component", now, now);
    expect(firstToken).toEqual(expect.any(String));
    await expect(
      repo.claimDiscordMutation("retryable", "component", now, now),
    ).resolves.toBeUndefined();
    await repo.releaseDiscordMutation("retryable", firstToken ?? "missing");
    const secondToken = await repo.claimDiscordMutation("retryable", "component", now, now);
    expect(secondToken).toEqual(expect.any(String));
    const reclaimedToken = await repo.claimDiscordMutation(
      "retryable",
      "component",
      now,
      new Date(now.getTime() + 5 * 60 * 1_000),
    );
    expect(reclaimedToken).toEqual(expect.any(String));
    expect(reclaimedToken).not.toBe(secondToken);
    await repo.completeDiscordMutation("retryable", secondToken ?? "missing");
    await repo.completeDiscordMutation("retryable", reclaimedToken ?? "missing");
    await expect(
      repo.claimDiscordMutation(
        "retryable",
        "component",
        now,
        new Date(now.getTime() + 10 * 60 * 1_000),
      ),
    ).resolves.toBeUndefined();
    await expect(
      env.DB.prepare(
        `SELECT discord_mutation_status AS status, discord_claim_until AS claimUntil
         FROM event_receipts WHERE platform = 0 AND delivery_id = 'retryable'`,
      ).first(),
    ).resolves.toEqual({ status: 1, claimUntil: null });
  });

  it("deletes expired Discord receipts in oldest-first leased batches of 100", async () => {
    await ensureCommunityState();
    const rows = Array.from({ length: 600 }, (_, index) => ({ index }));
    await env.DB.prepare(
      `INSERT INTO event_receipts (platform, delivery_id, event_type, received_at)
       SELECT 0, printf('expired-discord-%03d', json_extract(value, '$.index')), 'component',
              ? + json_extract(value, '$.index')
       FROM json_each(?)`,
    )
      .bind(now.getTime() - 48 * 60 * 60 * 1_000, JSON.stringify(rows))
      .run();

    const repo = repository();
    await expect(repo.claimDiscordMutation("current-one", "component", now, now)).resolves.toEqual(
      expect.any(String),
    );
    await expect(repo.maintainExpiredReceipts(now)).resolves.toEqual({ ran: true, deleted: 100 });
    await expect(
      env.DB.prepare(
        `SELECT count(*) AS count, min(delivery_id) AS oldest
         FROM event_receipts WHERE delivery_id LIKE 'expired-discord-%'`,
      ).first(),
    ).resolves.toEqual({ count: 500, oldest: "expired-discord-100" });
    await expect(repo.claimDiscordMutation("current-two", "component", now, now)).resolves.toEqual(
      expect.any(String),
    );
    await expect(repo.maintainExpiredReceipts(now)).resolves.toEqual({ ran: false, deleted: 0 });
    const nextLease = new Date(now.getTime() + 15 * 60 * 1_000);
    await expect(repo.maintainExpiredReceipts(nextLease)).resolves.toEqual({
      ran: true,
      deleted: 100,
    });
    await expect(
      env.DB.prepare(
        `SELECT count(*) AS count, min(delivery_id) AS oldest
         FROM event_receipts WHERE delivery_id LIKE 'expired-discord-%'`,
      ).first(),
    ).resolves.toEqual({ count: 400, oldest: "expired-discord-200" });
  });

  it("allows one concurrent receipt-maintenance winner and drains on later leases", async () => {
    await ensureCommunityState();
    const rows = Array.from({ length: 250 }, (_, index) => ({ index }));
    await env.DB.prepare(
      `INSERT INTO event_receipts (platform, delivery_id, event_type, received_at)
       SELECT 0, printf('lease-race-%03d', json_extract(value, '$.index')), 'component', ?
       FROM json_each(?)`,
    )
      .bind(now.getTime() - 48 * 60 * 60 * 1_000, JSON.stringify(rows))
      .run();
    const first = await Promise.all([
      repository().maintainExpiredReceipts(now),
      repository().maintainExpiredReceipts(now),
    ]);
    expect(first.filter((result) => result.ran)).toEqual([{ ran: true, deleted: 100 }]);
    await expect(
      repository().maintainExpiredReceipts(new Date(now.getTime() + 15 * 60 * 1_000)),
    ).resolves.toEqual({ ran: true, deleted: 100 });
    await expect(
      repository().maintainExpiredReceipts(new Date(now.getTime() + 30 * 60 * 1_000)),
    ).resolves.toEqual({ ran: true, deleted: 50 });
  });

  it("keeps cleanup failure non-destructive until a later lease", async () => {
    await ensureCommunityState();
    await env.DB.prepare(
      `INSERT INTO event_receipts (platform, delivery_id, event_type, received_at)
       VALUES (0, 'cleanup-failure', 'component', ?)`,
    )
      .bind(now.getTime() - 48 * 60 * 60 * 1_000)
      .run();
    await env.DB.prepare(
      `CREATE TRIGGER test_fail_receipt_cleanup
       BEFORE DELETE ON event_receipts
       BEGIN
         SELECT RAISE(ABORT, 'simulated cleanup failure');
       END`,
    ).run();
    await expect(repository().maintainExpiredReceipts(now)).rejects.toThrow(
      "simulated cleanup failure",
    );
    await env.DB.prepare("DROP TRIGGER test_fail_receipt_cleanup").run();
    await expect(
      repository().maintainExpiredReceipts(new Date(now.getTime() + 1)),
    ).resolves.toEqual({ ran: false, deleted: 0 });
    await expect(
      repository().maintainExpiredReceipts(new Date(now.getTime() + 15 * 60 * 1_000)),
    ).resolves.toEqual({ ran: true, deleted: 1 });
  });

  it("bounds expired-receipt cleanup while recording a Twitch reply", async () => {
    await ensureCommunityState();
    const rows = Array.from({ length: 300 }, (_, index) => ({ index }));
    await env.DB.prepare(
      `INSERT INTO event_receipts (platform, delivery_id, event_type, received_at)
       SELECT 1, printf('expired-twitch-%03d', json_extract(value, '$.index')), 'command:queue',
              ? + json_extract(value, '$.index')
       FROM json_each(?)`,
    )
      .bind(now.getTime() - 48 * 60 * 60 * 1_000, JSON.stringify(rows))
      .run();

    const repo = repository();
    const commandClaim = await repo.claimTwitchCommand({
      deliveryId: "current-twitch",
      eventType: "command:queue",
      receivedAt: now,
      claimedAt: now,
    });
    expect(commandClaim.outcome).toBe("claimed");
    if (commandClaim.outcome !== "claimed") throw new Error("Twitch claim was not acquired");
    await expect(
      repo.completeTwitchCommand({
        deliveryId: "current-twitch",
        claimToken: commandClaim.claimToken,
        replyText: "Current reply",
      }),
    ).resolves.toMatchObject({
      receipt: { replyText: "Current reply", replyStatus: "pending", sendClaimed: true },
    });
    expect(await repo.claimTwitchReplyDelivery("current-twitch")).toBeUndefined();
    await expect(repo.maintainExpiredReceipts(now)).resolves.toEqual({ ran: true, deleted: 100 });
    await expect(
      env.DB.prepare(
        `SELECT count(*) AS count, min(delivery_id) AS oldest
         FROM event_receipts WHERE delivery_id LIKE 'expired-twitch-%'`,
      ).first(),
    ).resolves.toEqual({ count: 200, oldest: "expired-twitch-100" });
  });

  it("reclaims an expired Twitch command with wall-clock time and fences the stale worker", async () => {
    const repo = repository();
    const first = await repo.claimTwitchCommand({
      deliveryId: "abandoned-twitch-command",
      eventType: "command:queue",
      receivedAt: now,
      claimedAt: now,
    });
    expect(first.outcome).toBe("claimed");
    if (first.outcome !== "claimed") throw new Error("The first Twitch claim was not acquired");
    await expect(
      repo.claimTwitchCommand({
        deliveryId: "abandoned-twitch-command",
        eventType: "command:queue",
        receivedAt: now,
        claimedAt: new Date(now.getTime() + 60_000),
      }),
    ).resolves.toEqual({ outcome: "processing" });

    const reclaimed = await repo.claimTwitchCommand({
      deliveryId: "abandoned-twitch-command",
      eventType: "command:queue",
      receivedAt: now,
      claimedAt: new Date(now.getTime() + 2 * 60_000),
    });
    expect(reclaimed.outcome).toBe("claimed");
    if (reclaimed.outcome !== "claimed") throw new Error("The Twitch claim was not reclaimed");
    expect(reclaimed.claimToken).not.toBe(first.claimToken);
    await expect(
      repo.completeTwitchCommand({
        deliveryId: "abandoned-twitch-command",
        claimToken: first.claimToken,
        replyText: "Stale reply",
      }),
    ).rejects.toThrow("processing claim expired");
    await expect(
      repo.completeTwitchCommand({
        deliveryId: "abandoned-twitch-command",
        claimToken: reclaimed.claimToken,
        replyText: "Current reply",
      }),
    ).resolves.toMatchObject({
      receipt: { replyText: "Current reply", replyStatus: "pending", sendClaimed: true },
    });
    expect(await repo.claimTwitchReplyDelivery("abandoned-twitch-command")).toBeUndefined();
  });
});
