export * from "./schemas";
export * from "./failures";
export * from "./mapping";

// Preserve input order. Keep the cycle lock until every in-flight task settles.
export async function mapLimited<T, R>(items: readonly T[], limit: number, action: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const output: R[] = [];
  let next = 0;
  let failed = false;
  const jobs = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { output[index] = await action(items[index]!, index); }
      catch (error) { failed = true; throw error; }
    }
  });
  const rejection = (await Promise.allSettled(jobs)).find(result => result.status === "rejected");
  if (rejection) throw rejection.reason;
  return output;
}

const sensitiveKeys = /authorization|token|password|secret|cookie|base64|binary|receiptData|anexos/i;
const jwtPattern = /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/g;
const bearerPattern = /Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi;
const dataUriPattern = /data:[^;]+;base64,[A-Za-z0-9+/=\s]+/gi;

function sanitizeString(value: string): string {
  return value.replace(jwtPattern, "<REDACTED>").replace(bearerPattern, "Bearer <REDACTED>").replace(dataUriPattern, "data:<REDACTED>").slice(0, 2_000);
}

export function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        sensitiveKeys.test(key) ? "<REDACTED>" : sanitizeValue(child),
      ]),
    );
  }
  return typeof value === "string" ? sanitizeString(value) : value;
}
