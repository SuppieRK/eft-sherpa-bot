import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { createWorker } from "../../src";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { testCommunityConfig } from "../fixtures/community";

it("reports the deployed revision only to the installer and has no retirement operation", async () => {
  const worker = createWorker(testCommunityConfig);
  const environment = {
    ...(env as CloudflareEnvironment),
    DEPLOYMENT_COMMIT: "selected",
    WORKER_VERSION: { id: "served" },
  };
  const get = (path: string, init?: RequestInit) =>
    worker.fetch(
      new Request(`https://worker.test${path}`, init),
      environment,
      createExecutionContext(),
    );
  const headers = { Authorization: "Bearer test-diagnostics-token" };
  expect((await get("/internal/retire-raid-board", { method: "POST", headers })).status).toBe(404);
  expect((await get("/internal/status")).status).toBe(404);
  const api = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      Response.json({ client_id: testCommunityConfig.twitch.clientId, expires_in: 100 }),
    );
  try {
    expect(await (await get("/internal/status", { headers })).json()).toMatchObject({
      commit: "selected",
      versionId: "served",
      database: { tableCount: 8, requestOnly: true },
    });
  } finally {
    api.mockRestore();
  }
});

describe("Worker health endpoint", () => {
  it("reports the configured environment", async () => {
    const response = await exports.default.fetch("http://example.com/health");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      environment: "local",
      configuration: "ready",
    });
  });

  it("does not expose an accidental route", async () => {
    const response = await exports.default.fetch("http://example.com/private");
    expect(response.status).toBe(404);
  });

  it("does not expose the removed Twitch schedule refresh route", async () => {
    const response = await exports.default.fetch("http://example.com/internal/schedule/refresh", {
      method: "POST",
    });
    expect(response.status).toBe(404);
  });
});

it("pauses mutations, OAuth and scheduled writes during cutover", async () => {
  const worker = createWorker(testCommunityConfig);
  const paused = { ...(env as CloudflareEnvironment), MAINTENANCE: "1" };
  const before = await env.DB.prepare("SELECT * FROM community_state").raw();
  await worker.scheduled({ scheduledTime: Date.now() }, paused);
  expect(await env.DB.prepare("SELECT * FROM community_state").raw()).toEqual(before);
  for (const path of [
    "/oauth/start",
    "/webhooks/discord/interactions",
    "/webhooks/twitch/eventsub",
  ]) {
    const response = await worker.fetch(
      new Request(`https://worker.test${path}`, {
        method: path.startsWith("/oauth") ? "GET" : "POST",
      }),
      paused,
      createExecutionContext(),
    );
    expect(response.status).toBe(503);
  }
});
