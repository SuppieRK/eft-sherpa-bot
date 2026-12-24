import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import { seedUserMapping } from "../fixtures/user-mapping";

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

describe("requests, receipts and identities", () => {
  it("rejects an invalid login and detects a suppressed booking insert", async ({
    onTestFinished,
  }) => {
    onTestFinished(async () => {
      await env.DB.exec("DROP TRIGGER IF EXISTS lost_insert");
    });
    const input = {
      sourcePlatform: "twitch" as const,
      twitchUserId: "t",
      twitchLogin: "viewer",
      sourceDeliveryId: "first",
      gameMode: "pve" as const,
      mapId: "woods",
      objective: "Task",
      observedAt: now,
    };
    const repo = repository();
    await expect(repo.createRequest({ ...input, twitchLogin: "bad name" })).rejects.toThrow(
      "valid Twitch name",
    );
    await env.DB.prepare(
      "CREATE TRIGGER lost_insert BEFORE INSERT ON help_requests BEGIN SELECT RAISE(IGNORE); END",
    ).run();
    await expect(repo.createRequest(input)).rejects.toThrow("request was not stored");
  });

  it("replays the closed booking before a newer active match in one batch", async () => {
    const input = {
      sourcePlatform: "discord" as const,
      sourceDeliveryId: "original",
      discordUserId: "d",
      twitchLogin: "viewer",
      gameMode: "pve" as const,
      mapId: "customs",
      objective: "Task",
      observedAt: now,
    };
    const repo = repository();
    const first = await repo.createRequest(input);
    await repo.changeAssignment({
      action: "withdraw",
      requestId: first.request.id,
      actor: "d",
      revision: 0,
      streamer: false,
      now: now.getTime() + 1,
    });
    const second = await repo.createRequest({ ...input, sourceDeliveryId: "later" });
    expect(second.outcome).toBe("created");
    const metrics = new D1Metrics();
    const replay = await new D1MvpRepository(instrumentD1Database(env.DB, metrics)).createRequest(
      input,
    );
    expect(replay).toMatchObject({
      outcome: "duplicate_delivery",
      request: { id: first.request.id },
    });
    expect(metrics.snapshot().statements).toBeLessThanOrEqual(6);
  });
  it("allows the same viewer to request one map in different modes", async () => {
    const repo = repository();
    const base = {
      sourcePlatform: "twitch" as const,
      twitchUserId: "same-viewer-id",
      twitchLogin: "same_viewer",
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
    expect(metrics.snapshot()).toMatchObject({ bindingCalls: 2, statements: 5 });
    await expect(
      repo.createRequest({ ...base, sourceDeliveryId: "same-pve-again", gameMode: "pve" }),
    ).resolves.toMatchObject({ outcome: "already_active" });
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

  it("advances the observation time without changing an unchanged Twitch identity", async () => {
    const repo = repository();
    await repo.observeTwitchIdentity({
      twitchLogin: "same_viewer",
      twitchUserId: "same-twitch-id",
      observedAt: now,
    });
    const metrics = new D1Metrics();
    const measured = new D1MvpRepository(instrumentD1Database(env.DB, metrics));
    await measured.observeTwitchIdentity({
      twitchLogin: "same_viewer",
      twitchUserId: "same-twitch-id",
      observedAt: new Date(now.getTime() + 60_000),
    });

    expect(metrics.snapshot()).toMatchObject({ statements: 1 });
    await expect(
      env.DB.prepare(
        `SELECT twitch_user_id AS twitchUserId, updated_at AS updatedAt,
                twitch_observed_at AS twitchObservedAt
         FROM user_mappings WHERE twitch_login = 'same_viewer'`,
      ).first(),
    ).resolves.toEqual({
      twitchUserId: "same-twitch-id",
      updatedAt: now.getTime() + 60_000,
      twitchObservedAt: now.getTime() + 60_000,
    });
  });

  it("keeps the newest observation when the first update misses an existing identity", async ({
    onTestFinished,
  }) => {
    onTestFinished(async () => {
      await env.DB.exec("DROP TRIGGER IF EXISTS lost_refresh");
    });
    const repo = repository();
    const identity = { twitchUserId: "same-id", twitchLogin: "same_viewer", observedAt: now };
    await repo.observeTwitchIdentity(identity);
    await repo.observeTwitchIdentity(identity);
    // Simulate a lost first update. The fallback finds the same identity with an older timestamp.
    await env.DB.prepare(`CREATE TRIGGER lost_refresh BEFORE UPDATE OF twitch_observed_at ON user_mappings
      WHEN OLD.updated_at=OLD.twitch_observed_at BEGIN
        UPDATE user_mappings SET updated_at=updated_at+1 WHERE twitch_user_id=OLD.twitch_user_id;
        SELECT RAISE(IGNORE);
      END`).run();
    const later = now.getTime() + 1000;
    await repo.observeTwitchIdentity({ ...identity, observedAt: new Date(later) });
    expect(
      await env.DB.prepare("SELECT twitch_observed_at FROM user_mappings").first(
        "twitch_observed_at",
      ),
    ).toBe(later);
  });

  it("moves a conflicting Twitch platform ID to its newly observed login", async () => {
    const repo = repository();
    await repo.observeTwitchIdentity({
      twitchLogin: "old_login",
      twitchUserId: "shared-twitch-id",
      observedAt: now,
    });
    await repo.observeTwitchIdentity({
      twitchLogin: "new_login",
      twitchUserId: "shared-twitch-id",
      observedAt: new Date(now.getTime() + 1),
    });

    const mappings = await env.DB.prepare(
      `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId
       FROM user_mappings ORDER BY twitch_login`,
    ).all<{ twitchLogin: string; twitchUserId: string | null }>();
    expect(mappings.results).toEqual([
      { twitchLogin: "new_login", twitchUserId: "shared-twitch-id" },
    ]);
  });

  it("ignores a delayed identity observation after a newer login move", async () => {
    const repo = repository();
    const first = new Date(now.getTime() + 1_000);
    const latest = new Date(now.getTime() + 3_000);
    await repo.observeTwitchIdentity({
      twitchLogin: "identity_old",
      twitchUserId: "monotonic-stable-id",
      observedAt: first,
    });
    const created = await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "monotonic-original-request",
      twitchUserId: "monotonic-stable-id",
      twitchLogin: "identity_old",
      gameMode: "pve",
      inGameName: "Monotonic PMC",
      mapId: "customs",
      objective: "Keep the newest login",
      observedAt: first,
    });
    await repo.observeTwitchIdentity({
      twitchLogin: "identity_new",
      twitchUserId: "monotonic-stable-id",
      observedAt: latest,
    });

    await repo.observeTwitchIdentity({
      twitchLogin: "identity_old",
      twitchUserId: "monotonic-stable-id",
      observedAt: new Date(now.getTime() + 2_000),
    });

    await expect(
      env.DB.prepare(
        `SELECT twitch_login AS twitchLogin, twitch_observed_at AS twitchObservedAt
         FROM user_mappings WHERE twitch_user_id = 'monotonic-stable-id'`,
      ).first(),
    ).resolves.toEqual({ twitchLogin: "identity_new", twitchObservedAt: latest.getTime() });
    await expect(
      env.DB.prepare(`SELECT twitch_login AS twitchLogin FROM help_requests WHERE id = ?`)
        .bind(created.request.id)
        .first(),
    ).resolves.toEqual({ twitchLogin: "identity_new" });
  });

  it("uses the newest stable login for delayed Twitch request intake", async () => {
    const repo = repository();
    await repo.observeTwitchIdentity({
      twitchLogin: "request_new_login",
      twitchUserId: "request-monotonic-id",
      observedAt: new Date(now.getTime() + 5_000),
    });

    const created = await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "delayed-twitch-request",
      twitchUserId: "request-monotonic-id",
      twitchLogin: "request_old_login",
      gameMode: "pve",
      inGameName: "Delayed PMC",
      mapId: "woods",
      objective: "Process without reverting identity",
      observedAt: new Date(now.getTime() + 4_000),
    });

    await expect(
      env.DB.prepare(`SELECT twitch_login AS twitchLogin FROM help_requests WHERE id = ?`)
        .bind(created.request.id)
        .first(),
    ).resolves.toEqual({ twitchLogin: "request_new_login" });
    await expect(
      env.DB.prepare(
        `SELECT twitch_login AS twitchLogin, twitch_observed_at AS twitchObservedAt
         FROM user_mappings WHERE twitch_user_id = 'request-monotonic-id'`,
      ).first(),
    ).resolves.toEqual({
      twitchLogin: "request_new_login",
      twitchObservedAt: now.getTime() + 5_000,
    });
  });

  it("does not transfer profile data when a verified Twitch login is recycled", async () => {
    const repo = repository();
    await seedUserMapping({
      twitchLogin: "original_login",
      twitchUserId: "stable-original",
      discordUserId: "discord-original",
      discordDisplayName: "Original Discord",
      inGameName: "Original PMC",
      observedAt: now,
    });
    await seedUserMapping({
      twitchLogin: "recycled_login",
      twitchUserId: "stable-owner",
      discordUserId: "discord-owner",
      discordDisplayName: "Owner Discord",
      inGameName: "Owner PMC",
      observedAt: now,
    });

    await expect(
      repo.observeTwitchIdentity({
        twitchLogin: "recycled_login",
        twitchUserId: "stable-original",
        observedAt: new Date(now.getTime() + 1),
      }),
    ).rejects.toThrow("belongs to another verified Twitch identity");
    await expect(
      repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: "recycled-login-request",
        twitchUserId: "stable-original",
        twitchLogin: "recycled_login",
        gameMode: "pve",
        inGameName: "Untrusted PMC",
        mapId: "customs",
        objective: "Do not create this request",
        observedAt: new Date(now.getTime() + 2),
      }),
    ).rejects.toThrow("belongs to another verified Twitch identity");

    await expect(
      env.DB.prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
                discord_user_id AS discordUserId,
                discord_display_name AS discordDisplayName, in_game_name AS inGameName
         FROM user_mappings ORDER BY twitch_login`,
      ).all(),
    ).resolves.toMatchObject({
      results: [
        {
          twitchLogin: "original_login",
          twitchUserId: "stable-original",
          discordUserId: "discord-original",
          discordDisplayName: "Original Discord",
          inGameName: "Original PMC",
        },
        {
          twitchLogin: "recycled_login",
          twitchUserId: "stable-owner",
          discordUserId: "discord-owner",
          discordDisplayName: "Owner Discord",
          inGameName: "Owner PMC",
        },
      ],
    });
    await expect(
      env.DB.prepare(`SELECT count(*) AS count FROM help_requests`).first(),
    ).resolves.toEqual({ count: 0 });
  });

  it.each(["observation", "request"])(
    "keeps queue access and active uniqueness after a Twitch login rename via %s",
    async (path) => {
      const repo = repository();
      await seedUserMapping({
        twitchLogin: "before_rename",
        twitchUserId: "stable-rename-id",
        discordUserId: "rename-discord",
        discordDisplayName: "Rename Discord",
        inGameName: "Rename PMC",
        observedAt: now,
      });
      const created = await repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: "before-rename-request",
        twitchUserId: "stable-rename-id",
        twitchLogin: "before_rename",
        gameMode: "pve",
        inGameName: "Rename PMC",
        mapId: "customs",
        objective: "Keep this request",
        observedAt: now,
      });

      if (path === "observation")
        await repo.observeTwitchIdentity({
          twitchLogin: "after_rename",
          twitchUserId: "stable-rename-id",
          observedAt: new Date(now.getTime() + 1),
        });

      await expect(
        repo.getQueueFacts({ platform: "twitch", userId: "stable-rename-id" }),
      ).resolves.toMatchObject({ caller: { mapName: "Customs", gameMode: "pve" } });
      await expect(
        repo.createRequest({
          sourcePlatform: "twitch",
          sourceDeliveryId: "after-rename-duplicate",
          twitchUserId: "stable-rename-id",
          twitchLogin: "after_rename",
          gameMode: "pve",
          inGameName: "Rename PMC",
          mapId: "customs",
          objective: "Do not duplicate",
          observedAt: new Date(now.getTime() + 2),
        }),
      ).resolves.toMatchObject({ outcome: "already_active", request: { id: created.request.id } });
      const mapping = await env.DB.prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
              discord_user_id AS discordUserId, in_game_name AS inGameName
       FROM user_mappings WHERE twitch_user_id = 'stable-rename-id'`,
      ).first();
      expect(mapping).toEqual({
        twitchLogin: "after_rename",
        twitchUserId: "stable-rename-id",
        discordUserId: "rename-discord",
        inGameName: "Rename PMC",
      });
    },
  );

  it("merges optional identity details when the renamed login already exists", async () => {
    const repo = repository();
    await seedUserMapping({
      twitchLogin: "old_identity",
      twitchUserId: "merge-stable-id",
      discordUserId: "merge-discord",
      discordDisplayName: "Merge Discord",
      inGameName: "Merge PMC",
      observedAt: now,
    });
    await env.DB.prepare(
      `INSERT INTO user_mappings (twitch_login, created_at, updated_at)
       VALUES ('new_identity', ?, ?)`,
    )
      .bind(now.getTime(), now.getTime())
      .run();

    await repo.observeTwitchIdentity({
      twitchLogin: "new_identity",
      twitchUserId: "merge-stable-id",
      observedAt: new Date(now.getTime() + 1),
    });

    await expect(
      env.DB.prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
                discord_user_id AS discordUserId, discord_display_name AS discordDisplayName,
                in_game_name AS inGameName
         FROM user_mappings ORDER BY twitch_login`,
      ).all(),
    ).resolves.toMatchObject({
      results: [
        {
          twitchLogin: "new_identity",
          twitchUserId: "merge-stable-id",
          discordUserId: "merge-discord",
          discordDisplayName: "Merge Discord",
          inGameName: "Merge PMC",
        },
      ],
    });
  });

  it("uses a known stable Twitch ID for Discord request uniqueness", async () => {
    const repo = repository();
    await seedUserMapping({
      twitchLogin: "discord_stable_viewer",
      twitchUserId: "discord-stable-id",
      discordUserId: "discord-stable-user",
      observedAt: now,
    });
    const discordRequest = await repo.createRequest({
      sourcePlatform: "discord",
      sourceDeliveryId: "discord-stable-request",
      discordUserId: "discord-stable-user",
      twitchLogin: "discord_stable_viewer",
      gameMode: "pvp",
      inGameName: "Discord Stable PMC",
      mapId: "woods",
      objective: "Discord request",
      observedAt: now,
    });

    await expect(
      repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: "discord-stable-duplicate",
        twitchUserId: "discord-stable-id",
        twitchLogin: "discord_stable_viewer",
        gameMode: "pvp",
        inGameName: "Discord Stable PMC",
        mapId: "woods",
        objective: "Twitch duplicate",
        observedAt: new Date(now.getTime() + 1),
      }),
    ).resolves.toMatchObject({
      outcome: "already_active",
      request: { id: discordRequest.request.id },
    });
    await expect(
      env.DB.prepare(
        `SELECT twitch_user_id AS twitchUserId
         FROM help_requests WHERE id = ?`,
      )
        .bind(discordRequest.request.id)
        .first(),
    ).resolves.toEqual({ twitchUserId: "discord-stable-id" });
  });

  it("preserves saved names and rejects a verified booking for another Discord caller", async () => {
    await env.DB.prepare(`INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,discord_display_name,in_game_name,created_at,updated_at,twitch_link_verified_at)
      VALUES('saved','t','d','Member','PMC',1,1,1)`).run();
    const repo = repository();
    const booking = {
      sourcePlatform: "discord" as const,
      sourceDeliveryId: "saved",
      verified: true as const,
      gameMode: "pve" as const,
      mapId: "customs",
      objective: "Task",
      observedAt: now,
    };
    expect(await repo.createRequest({ ...booking, discordUserId: "unlinked" })).toBeUndefined();
    expect(await repo.createRequest({ ...booking, discordUserId: "d" })).toMatchObject({
      outcome: "created",
    });
    expect(
      await env.DB.prepare(
        "SELECT u.discord_display_name,u.in_game_name,r.in_game_name,u.updated_at FROM user_mappings u JOIN help_requests r USING(twitch_login)",
      ).raw(),
    ).toEqual([["Member", "PMC", "PMC", 1]]);
  });

  it("updates verified Discord profiles without relinking and rejects a concurrent reset", async () => {
    const metrics = new D1Metrics();
    const repo = new D1MvpRepository(instrumentD1Database(env.DB, metrics));
    await env.DB.prepare(
      "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,created_at,updated_at,twitch_link_verified_at) VALUES('linked_viewer','t','d',1,1,1)",
    ).run();
    const booking = {
      sourcePlatform: "discord" as const,
      sourceDeliveryId: "first",
      discordUserId: "d",
      verified: true as const,
      gameMode: "pve" as const,
      mapId: "customs",
      objective: "Task",
      discordDisplayName: "First name",
      inGameName: "First PMC",
      observedAt: now,
    };
    await repo.createRequest(booking);
    expect(metrics.snapshot()).toMatchObject({ bindingCalls: 1, statements: 4 });
    const changedAt = new Date(now.getTime() + 1);
    const changed = {
      ...booking,
      sourceDeliveryId: "second",
      discordDisplayName: "Second name",
      inGameName: "Second PMC",
      observedAt: changedAt,
    };
    await repo.createRequest(changed);
    await repo.createRequest({
      ...changed,
      sourceDeliveryId: "third",
      observedAt: new Date(now.getTime() + 2),
    });
    expect(
      await env.DB.prepare(
        "SELECT discord_display_name,in_game_name,updated_at FROM user_mappings WHERE twitch_login='linked_viewer'",
      ).raw(),
    ).toEqual([["Second name", "Second PMC", changedAt.getTime()]]);
    await env.DB.prepare("UPDATE user_mappings SET twitch_link_verified_at=NULL").run();
    expect(
      await repo.createRequest({ ...booking, sourceDeliveryId: "reset", mapId: "woods" }),
    ).toBeUndefined();
    expect(await env.DB.prepare("SELECT count(*) FROM help_requests").raw()).toEqual([[1]]);
  });
});
