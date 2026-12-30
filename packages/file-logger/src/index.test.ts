import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JsonlStore } from "./index";

describe("JsonlStore", () => {
  it("redacts secrets and tolerates truncated lines", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cigam-waydata-"));
    const store = new JsonlStore(root);
    await store.writeLog({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), correlationId: "A", direction: "INTERNAL", entity: "SYSTEM", operation: "SYNC", reference: {}, attempt: 1, status: "SUCCESS", message: "Bearer abc.def.ghi", errorCode: "token-hidden" });
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const events = await store.readLogs(day, day);
    expect(events[0]?.message).toBe("Bearer <REDACTED>");
    await writeFile(path.join(root, "logs", `integration-${day}.jsonl`), '{"incomplete":', { flag: "a" });
    await expect(store.readLogs(day, day)).resolves.toHaveLength(1);
  });

  it("keeps the latest durable queue state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cigam-waydata-"));
    await mkdir(path.join(root, "reprocess"), { recursive: true });
    const store = new JsonlStore(root);
    const item = { id: crypto.randomUUID(), requestedAt: new Date().toISOString(), requestedBy: "qa", originalCorrelationId: "R", entity: "ROUTE" as const, reference: "42", status: "PENDING" as const };
    await store.requestReprocess(item);
    await store.updateReprocess({ ...item, status: "DONE" });
    await expect(store.readReprocessRequests()).resolves.toMatchObject([{ id: item.id, status: "DONE" }]);
  });

  it("persists the WayData external code fallback map", async () => {
    const store = new JsonlStore(await mkdtemp(path.join(os.tmpdir(), "cigam-waydata-")));
    await store.setRouteExternalCode("PANEBRAS:36858", 7001);
    await expect(store.getRouteExternalCode("PANEBRAS:36858")).resolves.toBe(7001);
  });

  it("purges log files older than the retention window", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cigam-waydata-"));
    const store = new JsonlStore(root);
    await mkdir(path.join(root, "logs"), { recursive: true });
    await mkdir(path.join(root, "tmp", "receipts"), { recursive: true });
    await writeFile(path.join(root, "logs", "integration-2020-01-01.jsonl"), "{}\n");
    await writeFile(path.join(root, "tmp", "receipts", "leftover.bin"), "x");
    await expect(store.purgeExpired(180)).resolves.toBeGreaterThanOrEqual(2);
  });
});

describe("integridade do índice e das gravações", () => {
  it("diferencia uma pasta ainda ausente de uma falha de acesso à fila ou aos eventos", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "log-path-"));
    const store = new JsonlStore(root);
    expect(await store.readLogs("0000-01-01", "9999-12-31")).toEqual([]);
    expect(await store.readReprocessRequests()).toEqual([]);
    await writeFile(path.join(root, "logs"), "arquivo");
    await writeFile(path.join(root, "reprocess"), "arquivo");
    await expect(store.readLogs("0000-01-01", "9999-12-31")).rejects.toThrow();
    await expect(store.readReprocessRequests()).rejects.toThrow();
  });

  it("mantém os vínculos de 123 remessas gravadas em paralelo", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "parallel-map-"));
    const store = new JsonlStore(root);
    const entries = Array.from({ length: 123 }, (_, i) => [String(i), i + 1] as const);
    await Promise.all(entries.map(([key, code]) => store.setRouteExternalCode(key, code)));
    expect(await new JsonlStore(root).readRouteMap()).toEqual(Object.fromEntries(entries));
    await writeFile(path.join(root, "runtime/route-map.json"), "{");
    await expect(store.getRouteExternalCode("0")).rejects.toThrow();
    await expect(store.setRouteExternalCode("0", 1)).rejects.toThrow();
  });

  it("indexa 2.054 entregas sem reler o histórico por item e só reconhece sucessos", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "receipt-index-"));
    const dir = path.join(root, "logs");
    await mkdir(dir);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const event = { id: crypto.randomUUID(), timestamp: new Date().toISOString(), correlationId: "RECEIPT:late", direction: "WAYDATA_TO_CIGAM", entity: "RECEIPT", operation: "CREATE", reference: {}, attempt: 1, status: "SUCCESS", message: "ok" } as const;
    const lines = Array.from({ length: 2054 }, (_, i) => JSON.stringify({ ...event, correlationId: "RECEIPT:" + i }));
    await writeFile(path.join(dir, "integration-" + day + ".jsonl"), lines.join("\n") + "\n{broken\n");
    const store = new JsonlStore(root);
    store.readLogs = () => { throw new Error("leitura integral inesperada"); };
    const result = await Promise.all(lines.map((_, i) => store.hasSuccessfulCorrelation("RECEIPT:" + i)));
    expect(result.every(Boolean)).toBe(true);
    await store.writeLog({ ...event, status: "ERROR" });
    expect(await store.hasSuccessfulCorrelation(event.correlationId)).toBe(false);
    await store.writeLog(event);
    expect(await store.hasSuccessfulCorrelation(event.correlationId)).toBe(true);
    expect((await new JsonlStore(root).successfulCorrelationIds("RECEIPT:")).size).toBe(2055);
  });
});
