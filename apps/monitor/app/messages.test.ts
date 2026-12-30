import { expect, it } from "vitest";
import type { LogEvent } from "@cigam-waydata/shared";
import { forMonitor } from "./for-monitor";
import { monitorFailure } from "./messages";

it("orienta sobre falhas antigas de anexos sem afirmar que a carga falhou", () => {
  const event: LogEvent = {
    id: crypto.randomUUID(), timestamp: new Date().toISOString(), direction: "CIGAM_TO_WAYDATA", entity: "ROUTE",
    operation: "CREATE", status: "ERROR", reference: { route: "5" }, attempt: 1, correlationId: "ROUTE:01:5",
    message: "CIGAM não confirmou a gravação do acompanhamento: ERRO: Anexos nao pode ser em branco",
  };
  const outbound = forMonitor(event);
  expect(outbound.message).toBe("O CIGAM recusou o acompanhamento da nota porque faltou o anexo.");
  expect(outbound.guidance).toContain("pode já existir");
  const inbound = forMonitor({ ...event, direction: "WAYDATA_TO_CIGAM", correlationId: "RECEIPT:5:https://wayds.net/a?sig=oculto" });
  expect(inbound.guidance).toContain("link do canhoto");
  expect(inbound.correlationId).not.toContain("oculto");
  expect(forMonitor(inbound)).toEqual(inbound);
  expect(event.guidance).toBeUndefined();
});

it("separa erro de senha, configuração, rede e reprocessamento sem confirmação", () => {
  expect(monitorFailure("login", 401)).toContain("senha");
  expect(monitorFailure("login", 503)).toContain("configurado");
  expect(monitorFailure("login")).not.toContain("senha");
  expect(monitorFailure("refresh", 400)).toContain("datas");
  expect(monitorFailure("refresh", 503)).toContain("lista anterior");
  expect(monitorFailure("reprocess", 401)).toContain("Entre novamente");
  expect(monitorFailure("reprocess", 403)).toContain("origem");
  expect(monitorFailure("reprocess")).toContain("fila");
});
