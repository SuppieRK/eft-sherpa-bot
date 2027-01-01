import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { observeWorkerRequest } from "../../src/infrastructure/cloudflare/telemetry";
import { discordReceipt } from "../../src/infrastructure/discord/mutation-lifecycle";

afterEach(() => vi.restoreAllMocks());

it("rolls back a receipt with its failed mutation and ignores a repeat after success", async () => {
  const deliver = () =>
    env.DB.batch([
      discordReceipt(env.DB, "retry", "component"),
      env.DB.prepare("INSERT INTO users(discord_user_id) SELECT 'owner' WHERE changes()=1"),
    ]);
  await env.DB.prepare(
    "CREATE TRIGGER reject_user BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT,'failed mutation'); END",
  ).run();
  await expect(deliver()).rejects.toThrow("failed mutation");
  expect(await env.DB.prepare("SELECT count(*) FROM event_receipts").raw()).toEqual([[0]]);
  await env.DB.prepare("DROP TRIGGER reject_user").run();
  await deliver();
  await deliver();
  expect(await env.DB.prepare("SELECT discord_user_id FROM users").raw()).toEqual([["owner"]]);
});

it("keeps maintenance off the Discord action path", async () => {
  const logs = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const context = createExecutionContext();
  const response = await observeWorkerRequest(
    new Request("https://worker.test/webhooks/discord/interactions", { method: "POST" }),
    env as CloudflareEnvironment,
    context,
    async (environment) => {
      const db = environment.DB;
      const [, result] = await db.batch([
        discordReceipt(db, "measured-receipt", "component"),
        db.prepare("SELECT changes() AS value"),
      ]);
      return Response.json(result?.results);
    },
  );
  expect(await response.json()).toEqual([{ value: 1 }]);
  await waitOnExecutionContext(context);
  const events = logs.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(events).toContainEqual(
    expect.objectContaining({
      code: "worker_invocation",
      d1Statements: 2,
      d1BindingCalls: 1,
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      code: "worker_invocation_final",
      trackedTaskCount: 0,
      d1Statements: 2,
      d1BindingCalls: 1,
    }),
  );
});
