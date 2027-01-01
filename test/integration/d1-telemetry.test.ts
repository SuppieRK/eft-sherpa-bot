import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { assertD1Baseline, createD1CostBaseline } from "../../benchmark/baseline";
import { aggregateMeasurements } from "../../benchmark/statistics";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import {
  observeWorkerRequest,
  scheduleBackground,
} from "../../src/infrastructure/cloudflare/telemetry";

afterEach(() => vi.restoreAllMocks());

function parsedLogs(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

it("reports independent foreground, background, and final D1 usage", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const context = createExecutionContext();
  const response = await observeWorkerRequest(
    new Request("https://worker.test/internal/status"),
    env as CloudflareEnvironment,
    context,
    async (environment, tracked) => {
      await environment.DB.batch([
        environment.DB.prepare("SELECT 1 AS value"),
        environment.DB.prepare("SELECT 2 AS value"),
      ]);
      tracked.waitUntilTask("test.background", async (background) => {
        await background.DB.prepare("SELECT 3 AS value").first();
      });
      return new Response(null, { status: 204 });
    },
  );
  expect(response.status).toBe(204);
  await waitOnExecutionContext(context);

  const logs = parsedLogs(info);
  const foreground = logs.find((entry) => entry.code === "worker_invocation");
  const background = logs.find((entry) => entry.code === "worker_background_task");
  const final = logs.find((entry) => entry.code === "worker_invocation_final");
  expect(foreground).toMatchObject({
    scope: "foreground",
    d1BindingCalls: 1,
    d1Statements: 2,
  });
  expect(background).toMatchObject({
    task: "test.background",
    outcome: "ok",
    d1BindingCalls: 1,
    d1Statements: 1,
  });
  expect(final).toMatchObject({
    trackedTaskCount: 1,
    d1BindingCalls: 2,
    d1Statements: 3,
  });
  expect(background?.correlationId).toBe(foreground?.correlationId);
  expect(final?.correlationId).toBe(foreground?.correlationId);
  expect(JSON.stringify(logs)).not.toContain("SELECT 3");
});

it("tracks Discord staff work through the proxied context member", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const context = createExecutionContext();
  await observeWorkerRequest(
    new Request("https://worker.test/webhooks/discord/interactions", { method: "POST" }),
    env as CloudflareEnvironment,
    context,
    (environment, tracked) => {
      scheduleBackground(tracked, "discord.staff_test", environment, async (background) => {
        await background.DB.prepare("SELECT 1 AS value").first();
      });
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  );
  await waitOnExecutionContext(context);

  const logs = parsedLogs(info);
  expect(logs).toContainEqual(
    expect.objectContaining({
      code: "worker_background_task",
      task: "discord.staff_test",
      d1BindingCalls: 1,
      d1Statements: 1,
    }),
  );
  expect(logs).toContainEqual(
    expect.objectContaining({
      code: "worker_invocation_final",
      trackedTaskCount: 1,
      d1BindingCalls: 1,
      d1Statements: 1,
    }),
  );
});

it("reports a safe background failure without changing the response", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const context = createExecutionContext();
  const response = await observeWorkerRequest(
    new Request("https://worker.test/health"),
    env as CloudflareEnvironment,
    context,
    (_environment, tracked) => {
      tracked.waitUntilTask("test.failure", () =>
        Promise.reject(new Error("private requester text")),
      );
      return Promise.resolve(Response.json({ status: "ok" }));
    },
  );
  expect(response.status).toBe(200);
  await waitOnExecutionContext(context);

  expect(parsedLogs(error)).toContainEqual(
    expect.objectContaining({
      code: "worker_background_task",
      task: "test.failure",
      outcome: "exception",
      errorCode: "unexpected_error",
    }),
  );
  expect(JSON.stringify([...parsedLogs(info), ...parsedLogs(error)])).not.toContain(
    "private requester text",
  );
});

it("emits final usage after a foreground exception", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const context = createExecutionContext();

  await expect(
    observeWorkerRequest(
      new Request("https://worker.test/internal/status"),
      env as CloudflareEnvironment,
      context,
      async (environment, tracked) => {
        await environment.DB.prepare("SELECT 1 AS value").first();
        tracked.waitUntilTask("test.before_exception", async (background) => {
          await background.DB.prepare("SELECT 2 AS value").first();
        });
        throw new Error("private failure details");
      },
    ),
  ).rejects.toThrow("private failure details");
  await waitOnExecutionContext(context);

  const final = parsedLogs(info).find((entry) => entry.code === "worker_invocation_final");
  expect(final).toMatchObject({
    outcome: "exception",
    trackedTaskCount: 1,
    d1BindingCalls: 2,
    d1Statements: 2,
  });
  expect(JSON.stringify([...parsedLogs(info), ...parsedLogs(error)])).not.toContain(
    "private failure details",
  );
});

it("accepts one D1 batch or one remaining query against a two-call benchmark", async () => {
  async function measure(path: "separate" | "batch" | "removed") {
    const metrics = new D1Metrics(true);
    const db = instrumentD1Database(env.DB, metrics);
    const a = db.prepare("SELECT 1");
    const b = db.prepare("SELECT 2");
    if (path === "batch") await db.batch([a, b]);
    else {
      await a.all();
      if (path === "separate") await b.all();
    }
    const aggregate = aggregateMeasurements([
      { ...metrics.snapshot(), d1DurationMs: 0, wallMs: 0 },
    ]);
    const statementGroups = Object.fromEntries(
      metrics.statementDetails().map((row) => [row.queryId, row]),
    );
    return {
      results: [{ id: "discord.requests.page" as const, scale: 100, aggregate, statementGroups }],
    };
  }
  const previous = await measure("separate");
  const baseline = createD1CostBaseline(previous);
  const batch = await measure("batch");
  const removed = await measure("removed");
  expect(baseline.operations["100:discord.requests.page"]).toMatchObject({
    bindingCalls: 2,
    statements: 2,
  });
  expect(createD1CostBaseline(batch).operations["100:discord.requests.page"]).toMatchObject({
    bindingCalls: 1,
    statements: 2,
  });
  expect(createD1CostBaseline(removed).operations["100:discord.requests.page"]).toMatchObject({
    bindingCalls: 1,
    statements: 1,
  });
  expect(() => assertD1Baseline(batch, baseline)).not.toThrow();
  expect(() => assertD1Baseline(removed, baseline)).not.toThrow();
  expect(() => assertD1Baseline(previous, createD1CostBaseline(batch))).toThrow(/bindingCalls/);
});
