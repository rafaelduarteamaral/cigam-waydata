import path from "node:path";

export const DEFAULT_READ_CONCURRENCY = 2;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Variável obrigatória ausente: ${name}`);
  return value;
}

function integer(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} deve ser inteiro entre ${min} e ${max}`);
  }
  return value;
}

export function loadConfig() {
  const syncMode = process.env.SYNC_MODE ?? (process.env.SYNC_ENABLED === "true" ? "write" : "disabled");
  const enabled = syncMode !== "disabled";
  return {
    enabled,
    requireReceiptAttachment: process.env.CIGAM_REQUIRE_RECEIPT_ATTACHMENT !== "false",
    syncMode,
    dataDirectory: path.resolve(process.env.DATA_DIRECTORY ?? "./data"),
    intervalMs: integer("SYNC_INTERVAL_SECONDS", 300, 1, 2147483) * 1_000,
    timeoutMs: integer("HTTP_TIMEOUT_MS", 30_000, 1, 2147483647),
    maxRetries: integer("MAX_RETRIES", 5, 0, 100),
    concurrency: integer("SYNC_CONCURRENCY", 4, 1, 100),
    readConcurrency: integer("SYNC_READ_CONCURRENCY", DEFAULT_READ_CONCURRENCY, 1, 4),
    deliveryLookbackDays: integer("DELIVERY_LOOKBACK_DAYS", 4, 1, Number.MAX_SAFE_INTEGER),
    logRetentionDays: integer("LOG_RETENTION_DAYS", 180, 0, 100_000),
    routeAllowlist: [...new Set((process.env.SYNC_ROUTE_IDS ?? "").split(",").map((value) => value.trim()).filter(Boolean))],
    maxWriteRoutes: integer("SYNC_MAX_ROUTES", 0, 0, Number.MAX_SAFE_INTEGER),
    smtp: process.env.SMTP_HOST && process.env.ALERT_RECIPIENTS ? {
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: process.env.SMTP_SECURE === "true",
      from: process.env.SMTP_FROM ?? "cigam-waydata@localhost",
      recipients: process.env.ALERT_RECIPIENTS.split(",").map((value) => value.trim()).filter(Boolean),
      ...(process.env.SMTP_USER ? { user: process.env.SMTP_USER, password: process.env.SMTP_PASSWORD ?? "" } : {}),
    } : null,
    cigam: enabled
      ? { baseUrl: required("CIGAM_BASE_URL"), token: required("CIGAM_TOKEN"), paths: Object.fromEntries(([
          ["pendingRoutes", process.env.CIGAM_PENDING_ROUTES_PATH],
          ["route", process.env.CIGAM_ROUTE_PATH],
          ["status", process.env.CIGAM_STATUS_PATH],
          ["tracking", process.env.CIGAM_TRACKING_PATH],
          ["attachment", process.env.CIGAM_ATTACHMENT_PATH],
          ["companies", process.env.CIGAM_COMPANIES_PATH],
          ["routingCode", process.env.CIGAM_ROUTING_CODE_PATH],
        ] as const).filter((entry): entry is [typeof entry[0], string] => Boolean(entry[1]))), authorizationScheme: process.env.CIGAM_AUTH_SCHEME === "raw" ? "raw" as const : "bearer" as const, ...(process.env.CIGAM_API_STYLE === "asmx" ? { asmx: { unit: process.env.CIGAM_UNIT ?? "001", lookbackDays: integer("CIGAM_LOOKBACK_DAYS", 4, 1, 100_000), ...(process.env.CIGAM_START_DATE ? { startDate: process.env.CIGAM_START_DATE } : {}), page: 1, maxPages: integer("CIGAM_MAX_PAGES", 50, 1, 100_000) } } : {}) }
      : null,
    wayData: syncMode === "write"
      ? { baseUrl: required("WAYDATA_BASE_URL"), token: required("WAYDATA_TOKEN") }
      : null,
  };
}
