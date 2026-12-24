import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { seedLegacyBooking } from "../fixtures/booking";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import { seedUserMapping } from "../fixtures/user-mapping";

const originalTime = new Date("2096-08-15T21:00:00Z");
const observedAt = new Date(originalTime.getTime() + 1_000);

async function seedIdentity(targetDetails: boolean) {
  const repository = new D1MvpRepository(env.DB);
  await seedUserMapping({
    twitchLogin: "old_name",
    twitchUserId: "stable-viewer",
    discordUserId: "old-discord",
    discordDisplayName: "Old Discord",
    inGameName: "Old PMC",
    observedAt: originalTime,
  });
  const oldRequest = await seedLegacyBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: "old-request",
    twitchLogin: "old_name",
    twitchUserId: "stable-viewer",
    inGameName: "Old PMC",
    gameMode: "pve",
    mapId: "customs",
    objective: "Existing task",
    observedAt: originalTime,
  });
  await env.DB.prepare(`INSERT INTO user_mappings
    (twitch_login, discord_user_id, discord_display_name, in_game_name, created_at, updated_at)
    VALUES ('new_name', ?, ?, ?, ?, ?)`)
    .bind(
      targetDetails ? "new-discord" : null,
      targetDetails ? "New Discord" : null,
      targetDetails ? "New PMC" : null,
      originalTime.getTime(),
      originalTime.getTime(),
    )
    .run();
  return { repository, oldRequest };
}

function observe(repository: D1MvpRepository, time = observedAt, twitchLogin = "new_name") {
  return repository.observeTwitchIdentity({
    twitchLogin,
    twitchUserId: "stable-viewer",
    observedAt: time,
  });
}

it("merges missing details and existing request links", async () => {
  const { repository, oldRequest } = await seedIdentity(false);
  await observe(repository);
  await expect(repository.findUserMappingByTwitchLogin("new_name")).resolves.toMatchObject({
    twitchUserId: "stable-viewer",
    discordUserId: "old-discord",
    discordDisplayName: "Old Discord",
    inGameName: "Old PMC",
  });
  await expect(repository.findUserMappingByTwitchLogin("old_name")).resolves.toBeUndefined();
  await expect(
    env.DB.prepare("SELECT twitch_login FROM help_requests WHERE id = ?").bind(oldRequest).first(),
  ).resolves.toEqual({ twitch_login: "new_name" });
  await expect(
    repository.getQueueFacts({ platform: "discord", userId: "old-discord" }),
  ).resolves.toEqual({}); // A manual association cannot grant queue access.
});

it("retains target details instead of old details", async () => {
  const { repository } = await seedIdentity(true);
  await observe(repository);
  await expect(repository.findUserMappingByTwitchLogin("new_name")).resolves.toMatchObject({
    twitchUserId: "stable-viewer",
    discordUserId: "new-discord",
    discordDisplayName: "New Discord",
    inGameName: "New PMC",
  });
  await expect(repository.findUserMappingByTwitchLogin("old_name")).resolves.toBeUndefined();
});

it("fills each missing target field independently", async () => {
  const { repository } = await seedIdentity(false);
  await env.DB.prepare(
    "UPDATE user_mappings SET in_game_name = 'Target PMC' WHERE twitch_login = 'new_name'",
  ).run();
  await observe(repository);
  await expect(repository.findUserMappingByTwitchLogin("new_name")).resolves.toMatchObject({
    discordUserId: "old-discord",
    discordDisplayName: "Old Discord",
    inGameName: "Target PMC",
  });
});

it("rejects a different verified target without changing identities", async () => {
  const { repository } = await seedIdentity(true);
  await env.DB.prepare(
    "UPDATE user_mappings SET twitch_user_id = 'other-viewer' WHERE twitch_login = 'new_name'",
  ).run();
  const before = await env.DB.prepare("SELECT * FROM user_mappings ORDER BY twitch_login").all();
  await expect(observe(repository)).rejects.toThrow("another verified Twitch identity");
  expect(
    (await env.DB.prepare("SELECT * FROM user_mappings ORDER BY twitch_login").all()).results,
  ).toEqual(before.results);
});

it("retains the newest identity after a delayed delivery", async () => {
  const { repository } = await seedIdentity(false);
  await observe(repository);
  await observe(repository, originalTime, "old_name");
  await expect(repository.findUserMappingByTwitchLogin("new_name")).resolves.toMatchObject({
    twitchUserId: "stable-viewer",
    discordUserId: "old-discord",
    inGameName: "Old PMC",
  });
  await expect(repository.findUserMappingByTwitchLogin("old_name")).resolves.toBeUndefined();
});

it("rolls back the identity merge when request storage fails", async () => {
  const { repository } = await seedIdentity(false);
  const before = await env.DB.prepare("SELECT * FROM user_mappings ORDER BY twitch_login").all();
  await env.DB.prepare(`CREATE TRIGGER test_identity_assignment_failure BEFORE UPDATE OF twitch_login ON help_requests
    BEGIN SELECT RAISE(ABORT, 'test assignment failure'); END`).run();
  try {
    await expect(observe(repository)).rejects.toThrow("test assignment failure");
    expect(
      (await env.DB.prepare("SELECT * FROM user_mappings ORDER BY twitch_login").all()).results,
    ).toEqual(before.results);
    await expect(
      env.DB.prepare("SELECT count(*) AS count FROM help_requests").first(),
    ).resolves.toEqual({ count: 1 });
  } finally {
    await env.DB.prepare("DROP TRIGGER test_identity_assignment_failure").run();
  }
});

it("keeps a verified pair on same-ID rename over a manual mapping", async () => {
  const { repository } = await seedIdentity(true);
  await env.DB.prepare(
    "UPDATE user_mappings SET twitch_link_verified_at=? WHERE twitch_login='old_name'",
  )
    .bind(originalTime.getTime())
    .run();
  await observe(repository);
  expect(
    await env.DB.prepare(
      "SELECT twitch_login,discord_user_id,twitch_link_verified_at FROM user_mappings WHERE twitch_user_id='stable-viewer'",
    ).first(),
  ).toEqual({
    twitch_login: "new_name",
    discord_user_id: "old-discord",
    twitch_link_verified_at: originalTime.getTime(),
  });
});

it("preserves both last-seen times without reviving an expired booking on a verified rename", async () => {
  const { repository } = await seedIdentity(false);
  await env.DB.prepare(
    "UPDATE user_mappings SET twitch_link_verified_at=? WHERE twitch_login='old_name'",
  )
    .bind(originalTime.getTime())
    .run();
  await env.DB.prepare(
    "INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'old-discord',?)",
  )
    .bind(observedAt.getTime())
    .run();
  await env.DB.exec("UPDATE recent_activity SET expiry_processed=1");
  await observe(repository, new Date(observedAt.getTime() + 7200000));
  expect(
    await env.DB.prepare("SELECT count(*) n FROM recent_activity WHERE expiry_processed=1").first(
      "n",
    ),
  ).toBe(2);
  expect(
    await env.DB.prepare(
      "SELECT available_count FROM activity_board_messages WHERE game_mode=2",
    ).first("available_count"),
  ).toBe(0);
});
