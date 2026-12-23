// DELETE_AFTER_RETIREMENT (#67)
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { testCommunityConfig } from "../fixtures/community";

const environment = env as CloudflareEnvironment;
const worker = createWorker(testCommunityConfig);

afterEach(() => vi.restoreAllMocks());

async function seedLegacyRequests(count: number): Promise<void> {
  const rows = JSON.stringify(
    Array.from({ length: count }, (_, offset) => ({
      id: offset + 1,
      login: `legacy_${offset + 1}`,
    })),
  );
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO user_mappings
         (twitch_login, twitch_user_id, created_at, updated_at)
       SELECT json_extract(value, '$.login'), 'legacy-twitch-' || json_extract(value, '$.id'), 0, 0
       FROM json_each(?)`,
    ).bind(rows),
    env.DB.prepare(
      `INSERT INTO help_requests
         (source_platform, source_delivery_id, twitch_user_id, twitch_login, in_game_name,
          game_mode, map_id, objective, created_at, updated_at)
       SELECT 1, 'legacy-delivery-' || json_extract(value, '$.id'),
              'legacy-twitch-' || json_extract(value, '$.id'),
              json_extract(value, '$.login'), 'Legacy PMC', 2, 'customs', 'Legacy task', 0, 0
       FROM json_each(?)`,
    ).bind(rows),
  ]);
}

function retirementRequest(token?: string): Request {
  return new Request("https://example.com/internal/retire-raid-board", {
    method: "POST",
    ...(token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } }),
  });
}

describe("authenticated retirement", () => {
  it("hides the operation from unauthorized callers", async () => {
    await seedLegacyRequests(1);
    const response = await worker.fetch(
      retirementRequest("wrong-token"),
      environment,
      createExecutionContext(),
    );
    expect(response.status).toBe(404);
    await expect(env.DB.prepare(`SELECT state FROM help_requests`).first()).resolves.toEqual({
      state: 0,
    });
  });

  it("releases a backlog once, without rebooking or credit", async () => {
    await seedLegacyRequests(1001);
    const release = async () =>
      (
        await worker.fetch(
          retirementRequest(environment.SPIKE_DIAGNOSTICS_TOKEN),
          environment,
          createExecutionContext(),
        )
      ).json();
    expect(await release()).toEqual({ released: true });
    expect(await release()).toEqual({ released: false });
    expect(
      await env.DB.prepare(
        "SELECT count(*) n FROM help_requests WHERE state=1 AND action_revision=1 AND board_visible IS NULL",
      ).first("n"),
    ).toBe(1001);
  });
});
