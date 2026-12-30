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

it("permite acelerar as leituras mantendo uma única gravação por vez", () => {
  vi.stubEnv("SYNC_MODE", "disabled");
  vi.stubEnv("SYNC_CONCURRENCY", "1");
  vi.stubEnv("SYNC_READ_CONCURRENCY", undefined);
  expect(loadConfig().readConcurrency).toBe(1);
  vi.stubEnv("SYNC_READ_CONCURRENCY", "2");
  expect(loadConfig()).toMatchObject({ concurrency: 1, readConcurrency: 2 });
});
