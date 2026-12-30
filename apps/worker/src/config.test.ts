import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "./config";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["SYNC_INTERVAL_SECONDS", "0"], ["SYNC_INTERVAL_SECONDS", "2147484"],
  ["SYNC_CONCURRENCY", "NaN"], ["MAX_RETRIES", "-1"],
  ["SYNC_READ_CONCURRENCY", "5"], ["LOG_RETENTION_DAYS", "NaN"],
  ["SYNC_MAX_ROUTES", "x"], ["HTTP_TIMEOUT_MS", "0"],
])("recusa configuração insegura %s=%s", (name, value) => {
  vi.stubEnv("SYNC_MODE", "disabled");
  vi.stubEnv(name, value);
  expect(() => loadConfig()).toThrow(name);
});

it.each(["1", "4", undefined])("usa duas leituras e exige anexo por padrão com SYNC_CONCURRENCY=%s", concurrency => {
  vi.stubEnv("SYNC_MODE", "disabled");
  vi.stubEnv("SYNC_CONCURRENCY", concurrency);
  vi.stubEnv("SYNC_READ_CONCURRENCY", undefined);
  vi.stubEnv("CIGAM_REQUIRE_RECEIPT_ATTACHMENT", undefined);
  expect(loadConfig()).toMatchObject({
    concurrency: Number(concurrency ?? 4), readConcurrency: 2, requireReceiptAttachment: true,
  });
});

it("respeita ajustes explícitos de leitura e anexo sem alterar a concorrência de gravação", () => {
  vi.stubEnv("SYNC_MODE", "disabled");
  vi.stubEnv("SYNC_CONCURRENCY", "1");
  vi.stubEnv("SYNC_READ_CONCURRENCY", "3");
  vi.stubEnv("CIGAM_REQUIRE_RECEIPT_ATTACHMENT", "false");
  expect(loadConfig()).toMatchObject({ concurrency: 1, readConcurrency: 3, requireReceiptAttachment: false });
});
