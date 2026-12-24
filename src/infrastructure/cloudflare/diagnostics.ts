type DiagnosticLevel = "info" | "warn" | "error";

export function logDiagnostic(
  level: DiagnosticLevel,
  code: string,
  details: Record<string, string | number | boolean | null> = {},
): void {
  const entry = JSON.stringify({
    component: "coffee-sherpa-bot",
    code,
    ...details,
  });
  console[level](entry);
}
