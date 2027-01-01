import type { UserOperationId } from "./contract";
import type { OperationMeasurement } from "./statistics";

type StatementGroups = NonNullable<OperationMeasurement["statementGroups"]>;
const costs = ["statements", "rowsRead", "rowsWritten"] as const;

interface DeterministicD1Counters {
  bindingCalls: number;
  statements: number;
  rowsRead: number;
  rowsWritten: number;
}

interface BenchmarkResultLike {
  id: UserOperationId;
  scale: number;
  aggregate: {
    statements: { median: number };
    bindingCalls: { median: number };
    rowsRead: { median: number };
    rowsWritten: { median: number };
  };
  statementGroups?: StatementGroups;
}

export interface D1CostBaseline {
  schemaVersion: 4;
  databaseBytes: Record<string, number>;
  operations: Record<string, DeterministicD1Counters>;
  focusedOperations: Record<string, StatementGroups>;
}

export function baselineKey(scale: number, operationId: UserOperationId): string {
  return `${scale}:${operationId}`;
}

export function createD1CostBaseline(report: {
  results: readonly BenchmarkResultLike[];
  seeds?: readonly { scale: number; databaseBytes: number }[];
}): D1CostBaseline {
  const operations: Record<string, DeterministicD1Counters> = {};
  for (const result of report.results) {
    operations[baselineKey(result.scale, result.id)] = {
      statements: result.aggregate.statements.median,
      bindingCalls: result.aggregate.bindingCalls.median,
      rowsRead: result.aggregate.rowsRead.median,
      rowsWritten: result.aggregate.rowsWritten.median,
    };
  }
  const databaseBytes = Object.fromEntries(
    (report.seeds ?? []).map((seed) => [String(seed.scale), seed.databaseBytes]),
  );
  const focusedOperations = Object.fromEntries(
    report.results.flatMap((result) =>
      result.statementGroups === undefined
        ? []
        : [[baselineKey(result.scale, result.id), result.statementGroups]],
    ),
  );
  return { schemaVersion: 4, databaseBytes, operations, focusedOperations };
}

function withinBudget(value: number | undefined, limit: number | undefined) {
  return (
    value !== undefined &&
    limit !== undefined &&
    Number.isSafeInteger(value) &&
    Number.isSafeInteger(limit) &&
    value >= 0 &&
    value <= limit
  );
}

export function assertD1Baseline(
  report: {
    results: readonly BenchmarkResultLike[];
    seeds?: readonly { scale: number; databaseBytes: number }[];
  },
  baseline: D1CostBaseline,
): void {
  const actual = createD1CostBaseline(report);
  const expectedKeys = Object.keys(baseline.operations).sort();
  const actualKeys = Object.keys(actual.operations).sort();
  const differences: string[] = [];
  const expectedDatabaseScales = Object.keys(baseline.databaseBytes).sort();
  const actualDatabaseScales = Object.keys(actual.databaseBytes).sort();
  if (JSON.stringify(expectedDatabaseScales) !== JSON.stringify(actualDatabaseScales)) {
    differences.push("database size scales differ from the committed baseline");
  }
  for (const scale of actualDatabaseScales.filter((scale) => scale in baseline.databaseBytes)) {
    if (!withinBudget(actual.databaseBytes[scale], baseline.databaseBytes[scale])) {
      differences.push(
        `${scale} databaseBytes: expected ${String(baseline.databaseBytes[scale])}, measured ${String(actual.databaseBytes[scale])}`,
      );
    }
  }
  for (const key of expectedKeys.filter((key) => !(key in actual.operations))) {
    differences.push(`${key}: missing from benchmark report`);
  }
  for (const key of actualKeys.filter((key) => !(key in baseline.operations))) {
    differences.push(`${key}: missing from committed baseline`);
  }
  for (const key of actualKeys.filter((key) => key in baseline.operations)) {
    const expected = baseline.operations[key] as DeterministicD1Counters;
    const measured = actual.operations[key] as DeterministicD1Counters;
    for (const counter of ["bindingCalls", "statements", "rowsRead", "rowsWritten"] as const) {
      if (!withinBudget(measured[counter], expected[counter])) {
        differences.push(
          `${key} ${counter}: expected ${expected[counter]}, measured ${measured[counter]}`,
        );
      }
    }
  }
  checkFocusedOperations(baseline, actual, differences);
  if (differences.length > 0) {
    throw new Error(`D1 cost baseline exceeded or incomplete:\n${differences.join("\n")}`);
  }
}

function checkFocusedOperations(
  baseline: D1CostBaseline,
  actual: D1CostBaseline,
  differences: string[],
) {
  for (const key of new Set([
    ...Object.keys(baseline.focusedOperations),
    ...Object.keys(actual.focusedOperations),
  ])) {
    const groups = actual.focusedOperations[key];
    const expected = baseline.focusedOperations[key];
    if (!groups || !expected) {
      differences.push(`${key}: missing focused operation`);
      continue;
    }
    for (const counter of costs) {
      const total = Object.values(groups).reduce((sum, g) => sum + g[counter], 0);
      if (total !== actual.operations[key]?.[counter])
        differences.push(`${key}: incomplete focused ${counter} evidence`);
    }
    compareGroups(key, expected, groups, differences);
  }
}

// Generated SQL fingerprints change with the query text. Preserve named guards
// and compare unchanged fingerprints, while charging all SQL to the operation.
function compareGroups(
  key: string,
  expected: StatementGroups,
  actual: StatementGroups,
  differences: string[],
) {
  for (const id of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const before = expected[id],
      after = actual[id];
    if (!before || !after) {
      if (!id.startsWith("sql.")) differences.push(`${key}: missing focused group ${id}`);
      continue;
    }
    for (const counter of costs) {
      if (!withinBudget(after[counter], before[counter]))
        differences.push(
          `${key} ${id} ${counter}: expected ${before[counter]}, measured ${after[counter]}`,
        );
    }
  }
}
