// Offline exercise of the real clients, scheduler cycle, receipt processing and JSONL store.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { IntegrationWorker } from "../apps/worker/src/worker";
import { CigamClient } from "../packages/cigam-client/src";
import { WayDataClient } from "../packages/waydata-client/src";
import { JsonlStore } from "../packages/file-logger/src";

const pages = 4, perPage = 10, size = pages * perPage;
const directory = await mkdtemp(join(tmpdir(), "cigam-flow-"));
const originalFetch = globalThis.fetch;
const calls = new Map<string, number>();
const covers = Array.from({ length: size }, (_, i) => ({ codigo: 1000 + i }));
const times: Record<string, number> = {};
const count = (path: string) => calls.get(path) ?? 0;
let concurrent = 0, peak = 0, start = 0;
globalThis.fetch = async (url, init) => {
  const { pathname, searchParams } = new URL(String(url));
  const key = `${init?.method ?? "GET"} ${pathname}`;
  calls.set(key, count(key) + 1);
  times[key] ??= Math.round(performance.now() - start);
  peak = Math.max(peak, ++concurrent);
  await delay(10);
  concurrent--;
  const body = JSON.parse(String(init?.body ?? "{}"));
  switch (pathname) {
    case "/Cargas_Buscar":
      return Response.json({ d: Array.from({ length: perPage }, (_, i) => ({
        Paginas: pages, nome: "CARGAS", codigoClientePartida: "001", codigoClienteChegada: "001",
        dataInicial: "2026-08-08T08:00:00", dataFinal: "2026-08-08T18:00:00", codigoRoteirizacao: 0,
        veiculosRoteirizacao: [{ codigoMotorista: 27, placa: "ABC1D23", remessas: [{
          numeroRemessa: String(1000 + (Number(body.filtros.Pagina) - 1) * perPage + i), codigoCliente: "001",
          cnpjEmissor: "11652819000150", itensRemessa: [{ codigo: "I1", descricao: "Item", quantidade: 1 }],
        }] }],
      })) });
    case "/Empresas":
      return Response.json({ d: [{ cd_empresa: "000027", razao_social: "Motorista Teste", cnpj_cpf: "52998224725" }] });
    case "/cliente/id":
      return Response.json({ codigo: "001", nome: "Cliente Teste", classificacao: "A" });
    case "/Roteirizacao/integracao":
      return Response.json({ CodigoRoteirizacao: 5000 + Number(body.veiculosRoteirizacao[0].remessas[0].numeroRemessa) });
    case "/CargasGravaRoteirizacao":
    case "/Cargas_MudaSituacao":
    case "/Acompanhamento_Criar":
      return Response.json({ d: [{ mensagem: "ok" }] });
    case "/rota/capa":
      return Response.json(covers);
    case "/rota": {
      const id = searchParams.get("codigorota");
      return Response.json({ codigo: id, entregas: [{ codigoCliente: "001", pedidos: [{
        codigo: id, nfe: id, status: { descricao: "Entregue" }, fotos: [{ codigo: 0, url: `https://waydata.test/${id}.png` }],
      }] }] });
    }
    default: throw new Error(`Chamada inesperada ${key}`);
  }
};

try {
  for (const cycle of ["inicial", "reinício"]) {
    const store = new JsonlStore(directory);
    const options = { token: "test", maxRetries: 0 };
    const cigam = new CigamClient({ ...options, baseUrl: "https://cigam.test", asmx: { unit: "001" } });
    const wayData = new WayDataClient({ ...options, baseUrl: "https://waydata.test", scanConcurrency: 4 });
    const worker = new IntegrationWorker({ cigam, wayData, store, enabled: true, concurrency: 4 });
    start = performance.now();
    await worker.runCycle();
    const total = Math.round(performance.now() - start);
    const events = await store.readLogs("0000-01-01", "9999-12-31");
    assert.deepEqual(events.filter(event => event.status === "ERROR").map(event => event.message).slice(0, 3), []);
    assert.equal(Object.keys(await store.readRouteMap()).length, size);
    assert.equal(count("PUT /Roteirizacao/integracao"), size);
    assert.equal(count("POST /Acompanhamento_Criar"), size);
    assert.equal(count("POST /Cargas_MudaSituacao"), cycle === "inicial" ? size : 2 * size);
    assert.equal(count("POST /CargasGravaRoteirizacao"), count("POST /Cargas_MudaSituacao"));
    assert.deepEqual(await store.readPendingReceiptRoutes(), []);
    assert.equal((await store.readHealth())?.status, "IDLE");
    const cycles = cycle === "inicial" ? 1 : 2;
    assert.equal(count("POST /Empresas"), cycles);
    assert.equal(count("GET /cliente/id"), cycles);
    assert.ok(peak <= 4);
    console.log({ cycle, totalMs: total, peak, cumulativeCalls: Object.fromEntries(calls), firstCallMs: times });
    for (const key of Object.keys(times)) delete times[key];
    peak = 0;
  }
  await benchmarkHistory();
} finally {
  globalThis.fetch = originalFetch;
  await rm(directory, { recursive: true, force: true });
}

async function benchmarkHistory() {
  const root = join(directory, "history");
  const store = new JsonlStore(root);
  const zone = new Intl.DateTimeFormat("en-CA", { timeZone: process.env.TZ ?? "America/Sao_Paulo" });
  const results = Array.from({ length: 2054 }, (_, i) => ({
    routeCode: String(9000 + i % 402), orderCode: "P" + i, invoiceId: String(20000 + i), status: "ENTREGUE",
    ...(i < 524 ? { receiptUrl: `https://waydata.test/${i}.jpg` } : {}),
  }));
  await store.writePendingReceiptRoutes(Array.from({ length: 8085 }, (_, i) => String(i + 1)));
  await mkdir(join(root, "logs"));
  const event = {
    id: crypto.randomUUID(), timestamp: new Date().toISOString(), direction: "WAYDATA_TO_CIGAM", entity: "RECEIPT",
    operation: "CREATE", message: "Canhoto registrado", reference: {}, status: "SUCCESS", attempt: 1,
  };
  for (let d = 1; d <= 180; d++) {
    const day = zone.format(new Date(Date.now() - d * 86_400_000));
    const lines = Array.from({ length: 688 }, (_, i) => JSON.stringify({
      ...event, correlationId: d === 1 && i < 524
        ? `RECEIPT:${results[i]!.invoiceId}:${results[i]!.receiptUrl}` : `DELIVERY:${day}:${i}`,
    }));
    await writeFile(join(root, "logs", `integration-${day}.jsonl`), lines.join("\n") + "\n");
  }
  const cigam = new CigamClient({ baseUrl: "https://cigam.test", token: "test", asmx: { unit: "001" } });
  const wayData = new WayDataClient({ baseUrl: "https://waydata.test", token: "test" });
  cigam.listPendingRoutes = async () => [];
  wayData.listDeliveryResults = async (_from, _to, batch) => {
    assert.equal(batch?.length, 100);
    return results;
  };
  const worker = new IntegrationWorker({ store, cigam, wayData, enabled: true, concurrency: 1 });
  for (const index of ["cold", "warm"]) {
    const begin = performance.now();
    await worker.runCycle();
    const elapsedMs = Math.round(performance.now() - begin);
    const pending = (await store.readPendingReceiptRoutes()).length;
    assert.equal(count("POST /Acompanhamento_Criar"), size);
    assert.equal(pending, 8085 + 402);
    assert.equal((await store.readHealth())?.status, "IDLE");
    assert.ok(!(await store.readLogs(zone.format(new Date()), "9999-12-31")).some(e => e.status === "ERROR"));
    console.log({ index, elapsedMs, pending, history: 180 * 688 });
  }
}
