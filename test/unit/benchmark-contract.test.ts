import { describe, expect, it } from "vitest";
import {
  assertD1Baseline,
  baselineKey,
  createD1CostBaseline,
  type D1CostBaseline,
} from "../../benchmark/baseline";
import {
  BENCHMARK_OPERATION_FAMILIES,
  BENCHMARK_SAMPLES,
  BENCHMARK_SCALES,
  BENCHMARK_SCALES_BY_OPERATION,
  BENCHMARK_WARMUPS,
  OPERATION_FAMILY_BY_ID,
  QUEUE_PERCENTILES,
  USER_OPERATION_IDS,
} from "../../benchmark/contract";
import committedBaseline from "../../benchmark/d1-cost-baseline.json";
import {
  aggregateMeasurements,
  assertStableCost,
  type OperationMeasurement,
} from "../../benchmark/statistics";
import surface from "../../config/command-surface.json";

const measurement = (wallMs: number): OperationMeasurement => ({
  wallMs,
  d1DurationMs: wallMs / 2,
  bindingCalls: 4,
  statements: 5,
  rowsRead: 20,
  rowsWritten: 3,
});

describe("local user-facing benchmark contract", () => {
  it("uses the approved scales, sampling, and queue positions", () => {
    expect(BENCHMARK_SCALES).toEqual([100, 1_000, 10_000, 100_000]);
    expect(BENCHMARK_WARMUPS).toBe(3);
    expect(BENCHMARK_SAMPLES).toBe(10);
    expect(QUEUE_PERCENTILES).toEqual([10, 50, 90]);
  });

  it("covers every registered command and selected control family", () => {
    expect(new Set(USER_OPERATION_IDS).size).toBe(USER_OPERATION_IDS.length);
    expect(new Set(Object.values(OPERATION_FAMILY_BY_ID))).toEqual(
      new Set(BENCHMARK_OPERATION_FAMILIES),
    );
    expect(surface.public.map((command) => command.name)).toEqual(["queue"]);
    expect(surface.discordViewer.map((command) => command.name)).toEqual([
      "link-twitch",
      "help",
      "request",
    ]);
    expect(surface.discordStaff.map((command) => command.name)).toEqual([
      "activity",
      "requests",
      "stats",
      "transfer",
    ]);
    const families = new Set(Object.values(OPERATION_FAMILY_BY_ID));
    expect(OPERATION_FAMILY_BY_ID["discord.requests.page"]).toBe("discord:requests-page");
    expect(OPERATION_FAMILY_BY_ID["discord.requests.remove"]).toBe("activity:take");
    for (const family of [
      "discord:request",
      "discord:queue",
      "discord:link-twitch",
      "twitch:queue",
      "discord:stats",
      "discord:transfer",
      "discord:help",
      "operator:status",
    ]) {
      expect(families.has(family as (typeof BENCHMARK_OPERATION_FAMILIES)[number])).toBe(true);
    }
  });

  it("uses nearest-rank statistics and rejects unstable D1 counters", () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(measurement);
    expect(aggregateMeasurements(values).wallMs).toEqual({
      min: 1,
      median: 5,
      p95: 10,
      max: 10,
    });
    expect(() => assertStableCost(values)).not.toThrow();
    expect(() =>
      assertStableCost([...values.slice(0, 9), { ...measurement(10), rowsRead: 21 }]),
    ).toThrow(/rowsRead changed/);
    expect(() =>
      assertStableCost(values.map((value) => Object.assign({}, value, { statements: 51 }))),
    ).not.toThrow();
  });

  it("commits one exact counter baseline entry for every scale and operation", () => {
    const baseline = committedBaseline as unknown as D1CostBaseline;
    const expected = USER_OPERATION_IDS.flatMap((operationId) =>
      (BENCHMARK_SCALES_BY_OPERATION[operationId] ?? BENCHMARK_SCALES).map((scale) =>
        baselineKey(scale, operationId),
      ),
    ).sort();

    expect(Object.keys(baseline.operations).sort()).toEqual(expected);
    expect(Object.keys(baseline.databaseBytes).sort()).toEqual(BENCHMARK_SCALES.map(String).sort());
  });

  it("accepts cheaper operations and smaller databases while rejecting an increase in any counter", () => {
    const sample = { id: USER_OPERATION_IDS[0], scale: 100 };
    const result = (cost: OperationMeasurement, bytes = 100) => ({
      seeds: [{ scale: 100, databaseBytes: bytes }],
      results: [{ ...sample, aggregate: aggregateMeasurements([cost]) }],
    });
    const baseline = createD1CostBaseline(result(measurement(10)));
    const cheaper = {
      ...measurement(15),
      bindingCalls: 3,
      statements: 4,
      rowsRead: 19,
      rowsWritten: 2,
    };
    expect(() => assertD1Baseline(result(cheaper, 99), baseline)).not.toThrow();
    for (const key of ["bindingCalls", "statements", "rowsRead", "rowsWritten"] as const) {
      expect(() =>
        assertD1Baseline(result({ ...cheaper, [key]: measurement(10)[key] + 1 }), baseline),
      ).toThrow(key);
    }
    expect(() => assertD1Baseline(result(cheaper, 101), baseline)).toThrow("databaseBytes");
  });

  it("rejects incomplete or invalid measurements even if other counters fall", () => {
    const sample = { id: USER_OPERATION_IDS[0], scale: 100 };
    const report = (calls: number) => ({
      results: [
        {
          ...sample,
          aggregate: aggregateMeasurements([{ ...measurement(1), bindingCalls: calls }]),
        },
      ],
    });
    const baseline = createD1CostBaseline(report(2));
    expect(() => assertD1Baseline(report(Number.NaN), baseline)).toThrow(/bindingCalls/);
    expect(() => assertD1Baseline(report(-1), baseline)).toThrow(/bindingCalls/);
    expect(() =>
      assertD1Baseline(report(1), {
        ...baseline,
        operations: {
          [baselineKey(100, sample.id)]: { ...measurement(1), bindingCalls: Number.NaN },
        },
      }),
    ).toThrow(/bindingCalls/);
  });

  it("reports missing operations and missing database scales", () => {
    const report = {
      seeds: [{ scale: 100, databaseBytes: 10 }],
      results: [
        {
          id: USER_OPERATION_IDS[0],
          scale: 100,
          aggregate: aggregateMeasurements([measurement(1)]),
        },
      ],
    };
    const baseline = createD1CostBaseline(report);
    expect(() => assertD1Baseline(report, baseline)).not.toThrow();
    expect(() => assertD1Baseline({ results: [] }, baseline)).toThrow(
      /database size scales[\s\S]*missing from benchmark report/,
    );
    expect(() => assertD1Baseline(report, createD1CostBaseline({ results: [] }))).toThrow(
      /missing from committed baseline/,
    );
  });

  it("compares focused work by stable name and reconciles every measured statement", () => {
    const group = { statements: 1, rowsRead: 2, rowsWritten: 0 };
    const report = (statementGroups: NonNullable<OperationMeasurement["statementGroups"]>) => ({
      results: [
        {
          id: USER_OPERATION_IDS[0],
          scale: 100,
          statementGroups,
          aggregate: aggregateMeasurements([
            { ...measurement(1), statements: 2, bindingCalls: 2, rowsWritten: 0, rowsRead: 4 },
          ]),
        },
      ],
    });
    const original = report({ "activity.observe": group, "sql.123": group });
    const baseline = createD1CostBaseline(original);
    expect(() =>
      assertD1Baseline(report({ "sql.456": group, "activity.observe": group }), baseline),
    ).not.toThrow();
    expect(() => assertD1Baseline(report({ "sql.123": group }), baseline)).toThrow(/incomplete/);
    expect(() =>
      assertD1Baseline(report({ "sql.123": group, "sql.456": group }), baseline),
    ).toThrow(/activity.observe/);
    expect(() =>
      assertD1Baseline(
        report({
          "activity.observe": { ...group, rowsRead: 3 },
          "sql.123": { ...group, rowsRead: 1 },
        }),
        baseline,
      ),
    ).toThrow(/activity.observe.*rowsRead/);
    expect(() => assertD1Baseline(original, { ...baseline, focusedOperations: {} })).toThrow(
      /focused/,
    );
  });

  it("updates only deterministic counters and ignores timing", () => {
    const base = {
      id: USER_OPERATION_IDS[0],
      scale: BENCHMARK_SCALES[0],
    };
    const first = createD1CostBaseline({
      seeds: [{ scale: BENCHMARK_SCALES[0], databaseBytes: 123 }],
      results: [{ ...base, aggregate: aggregateMeasurements([measurement(10)]) }],
    });
    const second = createD1CostBaseline({
      seeds: [{ scale: BENCHMARK_SCALES[0], databaseBytes: 123 }],
      results: [{ ...base, aggregate: aggregateMeasurements([measurement(999)]) }],
    });

    expect(second).toEqual(first);
  });
});
