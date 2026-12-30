import { randomUUID } from "node:crypto";
import { CigamClient, CigamPageError } from "@cigam-waydata/cigam-client";
import { JsonlStore } from "@cigam-waydata/file-logger";
import { classifyHttpError } from "@cigam-waydata/http-client";
import { cleanErrorText, explainFailure, mapLimited } from "@cigam-waydata/shared";
import { cigamRouteSchema, mapIntegraWayDeliveries, routingClientCodes, sanitizeValue, shouldCreateDeliveryFollowUp, toAsmxDate, uniqueRouteName, wayDataClientSchema, wayDataRoutingSchema, type CigamRoute, type DeliveryResult, type LogEvent, type ReprocessRequest, type WayDataClient as WayDataClientPayload } from "@cigam-waydata/shared";
import { WayDataClient } from "@cigam-waydata/waydata-client";
import type { AlertNotifier } from "@cigam-waydata/notifications";
import { DEFAULT_READ_CONCURRENCY } from "./config";

export interface WorkerDependencies {
  store: JsonlStore;
  cigam?: CigamClient;
  wayData?: WayDataClient;
  enabled: boolean;
  writeEnabled?: boolean;
  concurrency?: number;
  readConcurrency?: number;
  deliveryLookbackDays?: number;
  logRetentionDays?: number;
  routeAllowlist?: string[];
  maxWriteRoutes?: number;
  notifier?: AlertNotifier;
  requireReceiptAttachment?: boolean;
  intervalMs?: number;
}

export class IntegrationWorker {
  private running = false;
  private receiving = false;
  private stage = "IDLE";
  private receiptStage = "IDLE";
  private pendingReceiptRoutes?: number;
  private lastCycleAt?: string;
  private cycleId = "";
  private startedAt = "";
  private readonly inFlightReceipts = new Map<string, Promise<void>>();
  private readonly knownClients = new Set<string>();
  private readonly clientLocks = new Map<string, Promise<void>>();
  private queuedRetries: Promise<Set<string>> | undefined;
  constructor(private readonly dependencies: WorkerDependencies) {}

  private heartbeat(): Promise<void> {
    const d = this.dependencies;
    return d.store.heartbeat({
      status: this.running || this.receiving ? "RUNNING" : "IDLE",
      cycleId: this.cycleId, startedAt: this.startedAt, lastCycleAt: this.lastCycleAt,
      lastSeenAt: new Date().toISOString(), intervalMs: d.intervalMs,
      shipmentStage: this.stage, receiptStage: this.receiptStage, pendingReceiptRoutes: this.pendingReceiptRoutes,
      syncEnabled: d.enabled, syncMode: !d.enabled ? "DISABLED" : d.writeEnabled === false ? "READ_ONLY" : "WRITE",
      receiptPollingVersion: "2", wayDataBaseUrl: d.wayData?.baseUrl ?? null,
    });
  }

  private async failure(correlationId: string, error: unknown, start: number, step: string, receipts = false) {
    const classified = classifyHttpError(error instanceof CigamPageError ? error.cause : error);
    if (error instanceof CigamPageError) step += ` ${error.message}`;
    await this.log({ correlationId, status: "ERROR", message: `${step} ${classified.message}`, durationMs: Date.now() - start,
      direction: receipts ? "WAYDATA_TO_CIGAM" : "INTERNAL",
      ...(classified.httpStatus != null ? { httpStatus: classified.httpStatus } : {}), errorCode: classified.kind });
  }

  async runCycle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.knownClients.clear();
    this.queuedRetries = undefined;
    const startedAt = new Date();
    const cycleId = this.cycleId = `CYCLE:${randomUUID()}`;
    this.startedAt = startedAt.toISOString();
    this.stage = "DISCOVERY";
    const write = Boolean(this.dependencies.enabled && this.dependencies.cigam && this.dependencies.wayData && this.dependencies.writeEnabled !== false);
    const evaluated = new Map<string, boolean>();
    const pulse = setInterval(() => void this.heartbeat().catch(() => undefined), 30_000);
    try {
      await this.heartbeat();
      if (!this.receiving) await this.dependencies.store.purgeExpired(this.dependencies.logRetentionDays ?? 180).catch(() => 0);
      if (!this.dependencies.enabled || !this.dependencies.cigam) {
        await this.log({ correlationId: cycleId, status: "SUCCESS", message: "Worker ativo em modo seguro; sincronização externa desabilitada.", durationMs: Date.now() - startedAt.getTime() });
        return;
      }
      if (this.dependencies.writeEnabled !== false && !this.dependencies.wayData) throw new Error("WayData não configurada para modo de escrita");
      const routes = await this.loadRoutes();
      if (this.dependencies.writeEnabled === false) {
        const known = await this.dependencies.store.successfulCorrelationIds("DISCOVERY:");
        let newRoutes = 0;
        for (const route of routes) {
          const correlationId = `DISCOVERY:${route.company}:${route.id}`;
          if (known.has(correlationId)) continue;
          await this.log({ correlationId, status: "SUCCESS", entity: "ROUTE", operation: "READ", direction: "CIGAM_TO_WAYDATA", message: "Carga real localizada no CIGAM; modo somente leitura, nenhum dado alterado.", reference: this.reference(route), ...(route.externalCode != null ? { externalCode: route.externalCode } : {}) });
          newRoutes += 1;
        }
        await this.log({ correlationId: cycleId, status: "SUCCESS", message: `Leitura real concluída: ${routes.length} carga(s) consultadas, ${newRoutes} nova(s); escrita desabilitada.`, durationMs: Date.now() - startedAt.getTime() });
        return;
      }
      this.stage = "SENDING";
      await this.heartbeat();
      await this.log({ correlationId: `SHIPMENTS:${cycleId}`, status: "SUCCESS", message: `CIGAM retornou ${routes.length} rota(s) para avaliação.`, durationMs: Date.now() - startedAt.getTime() });
      await mapLimited(routes, this.dependencies.concurrency ?? 4, async route => {
        evaluated.set(`ROUTE:${route.company}:${route.id}`, await this.processRoute(route));
      });
      const failures = [...evaluated.values()].filter(ok => !ok).length;
      this.lastCycleAt = new Date().toISOString();
      await this.log({ correlationId: cycleId, status: "SUCCESS", message: `Ciclo de cargas concluído: ${routes.length} rota(s) avaliadas, ${failures} com falha ou ignoradas.`, durationMs: Date.now() - startedAt.getTime() });
    } catch (error) {
      await this.failure(cycleId, error, startedAt.getTime(), this.stage === "DISCOVERY"
        ? "O ciclo parou antes do envio das cargas."
        : "O ciclo de cargas foi interrompido. Confira as remessas já processadas.");
    } finally {
      // Reprocessing can modify both the route map and the receipt queue.
      // Never overlap it with either writer, or pick up retries from this tick.
      try {
        if (write && !this.receiving) {
          this.stage = "REPROCESS";
          await this.heartbeat();
          await this.processReprocessQueue(startedAt.toISOString(), evaluated);
        }
      } catch (error) {
        await this.failure(`QUEUE:${cycleId}`, error, startedAt.getTime(), "Não foi possível concluir a fila de reprocessamento.");
      } finally {
        this.running = false;
        this.stage = "IDLE";
        clearInterval(pulse);
        await this.heartbeat();
      }
    }

    // A subsequent scheduler tick may send shipments during a long receipt scan.
    if (!write || this.receiving || this.running) return;
    this.receiving = true;
    this.receiptStage = "SCANNING";
    const receiptStart = Date.now();
    const receiptPulse = setInterval(() => void this.heartbeat().catch(() => undefined), 30_000);
    try {
      await this.heartbeat();
      await this.processDeliveryReturns();
    } catch (error) {
      await this.failure(`RECEIPTS:${cycleId}`, error, receiptStart, this.receiptStage === "SCANNING"
        ? "A consulta de canhotos foi interrompida." : "O processamento dos canhotos foi interrompido.", true);
    } finally {
      this.receiving = false;
      this.receiptStage = "IDLE";
      clearInterval(receiptPulse);
      await this.heartbeat();
    }
  }

  private async loadRoutes(): Promise<CigamRoute[]> {
    const allowlist = this.dependencies.routeAllowlist ?? [];
    // A allowlist é uma forma segura de homologar uma carga conhecida: também
    // deve funcionar em modo somente leitura, sem depender da listagem geral.
    if (allowlist.length) {
      const loaded: CigamRoute[] = [];
      for (const id of allowlist) {
        try {
          loaded.push(await this.dependencies.cigam!.getRoute(id));
        } catch (error) {
          const classified = classifyHttpError(error);
          await this.log({ correlationId: `ROUTE:ALLOWLIST:${id}`, status: "ERROR", entity: "ROUTE", operation: "READ",
            message: `Não foi possível consultar a carga ${id} no CIGAM. ${classified.message}`,
            reference: { route: id }, ...(classified.httpStatus != null ? { httpStatus: classified.httpStatus } : {}), errorCode: classified.kind });
        }
      }
      return this.filterRoutes(loaded);
    }
    return this.filterRoutes(await this.dependencies.cigam!.listPendingRoutes(undefined, {
      deferDrivers: true,
      concurrency: this.dependencies.readConcurrency ?? DEFAULT_READ_CONCURRENCY,
      onPageLimit: async (last, declared) => this.log({ correlationId: `PAGES:${this.cycleId}`, status: "ERROR",
        message: `O CIGAM informou ${declared} páginas de cargas. A consulta foi limitada à página ${last}. As páginas seguintes ficaram fora deste ciclo.`,
        guidance: "Confira CIGAM_MAX_PAGES e o período de busca no serviço antes de ampliar o limite." }),
      onInvalidRoute: async (id, error) => {
        const classified = classifyHttpError(error);
        await this.log({ correlationId: `ROUTE:INVALID:${id}`, status: "ERROR", entity: "ROUTE", operation: "READ",
          reference: { route: id }, errorCode: classified.kind,
          message: `A remessa ${id} tem dados inválidos no CIGAM e ficou fora do envio. ${classified.message}` });
      },
    }));
  }

  private filterRoutes(routes: CigamRoute[]): CigamRoute[] {
    const allowlist = this.dependencies.routeAllowlist ?? [];
    const selected = allowlist.length ? routes.filter((route) => allowlist.includes(route.id)) : routes;
    const limit = this.dependencies.maxWriteRoutes ?? 0;
    const unique = [...new Map(selected.map(route => [`${route.company}:${route.id}`, route])).values()];
    return limit > 0 ? unique.slice(0, limit) : unique;
  }

  private async processRoute(input: CigamRoute): Promise<boolean> {
    const started = Date.now();
    const correlationId = `ROUTE:${input.company}:${input.id}`;
    const mapKey = `${input.company}:${input.id}`;
    let requestPayload: unknown;
    let acceptedCode: number | undefined;
    let updateSkipped = false;
    let step = "Falha ao consultar os dados da carga no CIGAM.";
    let guidance: string | undefined;
    let operation: LogEvent["operation"] = "READ";
    let clientCode: string | undefined;
    try {
      const route = await this.resolveRoute(input);
      if (!route) return false;
      step = "Falha ao consultar o vínculo local com a WayData.";
      guidance = "Confira o arquivo route-map.json e as permissões do serviço. Preserve os vínculos existentes.";
      const mappedCode = await this.dependencies.store.getRouteExternalCode(mapKey);
      guidance = undefined;
      const externalCode = mappedCode ?? (typeof route.externalCode === "number" ? route.externalCode : Number(route.externalCode) || 0);
      if (route.operation === "CANCEL_ROUTE") {
        operation = "DELETE";
        step = "Não foi possível confirmar o cancelamento da rota na WayData.";
        if (!externalCode) throw new Error("Código externo ausente para cancelamento da rota");
        await this.dependencies.wayData!.deleteRoute(String(externalCode));
        step = "A WayData processou o cancelamento da rota. Falha ao concluir a baixa no CIGAM ou no registro local.";
        await this.completeRoute(route, correlationId, "Rota cancelada na WayData", "CANCELLED");
        return true;
      }
      if (route.operation === "CANCEL_ORDER") {
        operation = "DELETE";
        step = "Não foi possível confirmar o cancelamento do pedido na WayData.";
        if (!route.orderCode) throw new Error("Código do pedido ausente para cancelamento");
        await this.dependencies.wayData!.deleteOrder(route.orderCode);
        step = "A WayData processou o cancelamento do pedido. Falha ao concluir a baixa no CIGAM ou no registro local.";
        await this.completeRoute(route, correlationId, "Pedido cancelado na WayData", "CANCELLED");
        return true;
      }
      step = "A carga não passou na validação para envio à WayData.";
      const routing = wayDataRoutingSchema.parse({
        ...route.routing,
        nome: uniqueRouteName(route.id, (route.routing as { dataInicial?: unknown } | undefined)?.dataInicial),
        codigoRoteirizacao: externalCode,
      });
      await this.ensureClients(route, routing, (code, description) => {
        clientCode = code;
        step = `${description} A rota não foi enviada.`;
      });
      clientCode = undefined;
      operation = externalCode ? "UPDATE" : "CREATE";
      step = externalCode
        ? `A atualização da rota ${externalCode} na WayData não foi confirmada.`
        : "A criação da rota na WayData não foi confirmada.";
      guidance = "Consulte a remessa na WayData antes de reenviar. Se já existir, confira o vínculo no CIGAM.";
      requestPayload = routing;
      const response = externalCode ? await this.dependencies.wayData!.updateRouting(routing) : await this.dependencies.wayData!.createRouting(routing);
      const savedCode = Number(response.CodigoRoteirizacao ?? externalCode);
      if (!Number.isSafeInteger(savedCode) || savedCode <= 0) throw new Error("Código de roteirização inválido");
      acceptedCode = savedCode;
      updateSkipped = response.status === 405;
      step = "O serviço não conseguiu salvar o código da rota no arquivo local.";
      guidance = "Preserve o código da WayData e confira o arquivo route-map.json antes de reprocessar. Não crie outra rota.";
      if (savedCode !== mappedCode) await this.dependencies.store.setRouteExternalCode(mapKey, savedCode);
      // O CIGAM mantém o vínculo da remessa com o código externo em um endpoint
      // próprio; Cargas_MudaSituacao altera somente a situação da carga.
      const saveRoutingCode = (this.dependencies.cigam as unknown as {
        recordRoutingCode?: (numeroRemessa: string, codigoRoteirizacao: number) => Promise<unknown>;
      }).recordRoutingCode;
      if (savedCode && typeof saveRoutingCode === "function") {
        step = "O CIGAM não confirmou o vínculo da remessa com o código da rota.";
        guidance = "Confira o vínculo no CIGAM antes de corrigir a remessa. Não crie outra rota na WayData.";
        await saveRoutingCode.call(this.dependencies.cigam, route.id, savedCode);
      }
      step = "O CIGAM não confirmou a atualização da situação da carga.";
      guidance = "Confira a situação da remessa no CIGAM. Não crie outra rota na WayData.";
      await this.dependencies.cigam!.updateIntegrationStatus(route.id, { status: "INTEGRATED", externalCode: savedCode, idempotencyKey: correlationId, synchronizedAt: new Date().toISOString() });
      step = "O CIGAM confirmou a atualização. Falha ao registrar o resultado localmente.";
      guidance = "Confira o diretório de dados e os registros do serviço. Não reenvie a carga.";
      // The route code and status are already persisted. A supplementary
      // invoice note must never turn a successful shipment into a failed PUT.
      if (!this.requiresAttachment()) {
        await this.persistExternalCode(route, savedCode).catch(async error => {
          const failure = classifyHttpError(error);
          await this.log({ correlationId: `FOLLOWUP:${correlationId}`, entity: "ORDER", operation: "UPDATE",
            status: "ERROR", reference: { ...this.reference(route), invoice: route.invoices[0]?.id }, externalCode: savedCode,
            errorCode: failure.kind, ...(failure.httpStatus ? { httpStatus: failure.httpStatus } : {}),
            message: `Rota ${savedCode} integrada. Falha no acompanhamento da NF ${route.invoices[0]?.id}. ${failure.message}`,
            guidance: "Confira apenas o acompanhamento da nota no CIGAM. Não reenvie a carga." });
        });
      }
      await this.log({
        correlationId,
        status: "SUCCESS",
        entity: "ROUTE",
        operation: externalCode ? "UPDATE" : "CREATE",
        durationMs: Date.now() - started,
        message: response.status === 409
          ? "Rota conciliada após conflito 409."
          : response.status === 405
            ? "Rota já integrada; WayData recusou PATCH e a atualização foi omitida."
            : "Rota sincronizada com sucesso.",
        reference: this.reference(route),
        externalCode: savedCode,
        ...(response.status === 409 || response.status === 405 ? { httpStatus: response.status, errorCode: response.status === 409 ? "CONFLICT" : "UNKNOWN" } : {}),
      });
      return true;
    } catch (error) {
      const classified = classifyHttpError(error);
      // A failed local write is not evidence that WayData rejected the route.
      let alreadyIntegrated = true;
      if (!acceptedCode) {
        try { alreadyIntegrated = Boolean(await this.dependencies.store.getRouteExternalCode(mapKey)); }
        catch { /* fail closed when the map is unreadable */ }
      }
      if (!alreadyIntegrated && this.shouldMarkCigamError(error)) {
        await this.dependencies.cigam!.updateIntegrationStatus(input.id, { status: "ERROR", error: sanitizeValue(cleanErrorText(classified.message)), attemptedAt: new Date().toISOString() }).catch(() => undefined);
      }
      await this.log({
        correlationId,
        status: "ERROR",
        entity: "ROUTE",
        operation,
        durationMs: Date.now() - started,
        message: `Remessa ${input.id}. ${updateSkipped ? `A WayData recusou a atualização da rota ${acceptedCode} (HTTP 405). ` : acceptedCode ? `WayData confirmou a rota ${acceptedCode}. ` : ""}${step} ${classified.message}`,
        ...(guidance ? { guidance } : {}),
        ...(acceptedCode ? { externalCode: acceptedCode } : {}),
        reference: { ...this.reference(input), ...(clientCode ? { client: clientCode } : {}) },
        ...(requestPayload && !acceptedCode ? { request: { method: operation === "UPDATE" ? "PATCH" : "PUT", endpoint: "/Roteirizacao/integracao" }, requestPayload } : {}),
        ...(classified.httpStatus != null ? { httpStatus: classified.httpStatus } : {}),
        errorCode: classified.kind,
      });
      if (classified.retryable && !alreadyIntegrated) await this.enqueueRetry(input.id, correlationId);
      return false;
    }
  }

  private async resolveRoute(input: CigamRoute): Promise<CigamRoute | null> {
    const vehicles = (input.routing as { veiculosRoteirizacao?: unknown[] } | undefined)?.veiculosRoteirizacao;
    const hasRemessas = Array.isArray(vehicles) && vehicles.some((vehicle) => {
      const remessas = vehicle && typeof vehicle === "object" && !Array.isArray(vehicle)
        ? (vehicle as { remessas?: unknown }).remessas
        : undefined;
      return Array.isArray(remessas) && remessas.length > 0;
    });
    if (input.clients.length && hasRemessas) {
      return this.dependencies.cigam!.withDriverData?.(input) ?? input;
    }
    try {
      const detailed = await this.dependencies.cigam!.getRoute(input.id);
      return cigamRouteSchema.parse({ ...input, ...detailed, clients: detailed.clients.length ? detailed.clients : input.clients, invoices: detailed.invoices.length ? detailed.invoices : input.invoices, routing: detailed.routing ?? input.routing });
    } catch (error) {
      if (this.isNotFound(error)) {
        await this.log({ correlationId: `ROUTE:${input.company}:${input.id}`, status: "CANCELLED", entity: "ROUTE", operation: "READ", message: "Carga não encontrada no CIGAM; ciclo ignorado.", reference: this.reference(input), httpStatus: 404, errorCode: "NOT_FOUND" });
        return null;
      }
      throw error;
    }
  }

  private async ensureClients(route: CigamRoute, routing: ReturnType<typeof wayDataRoutingSchema.parse>, onStep: (code: string, description: string) => void): Promise<void> {
    const byCode = new Map(route.clients.map((client) => [client.code, client]));
    for (const code of routingClientCodes(routing)) {
      // Serialize changes to the same client. Reuse only positive confirmations
      // in the current cycle. A failed or changed registration must be retried.
      const previous = this.clientLocks.get(code) ?? Promise.resolve();
      const lock = previous.then(async () => {
        const current = byCode.get(code);
        if (this.knownClients.has(code) && !current?.changed) return;
        this.knownClients.delete(code);
        await this.ensureClient(code, current, onStep);
        this.knownClients.add(code);
      });
      const tail = lock.catch(() => undefined);
      this.clientLocks.set(code, tail);
      try { await lock; }
      finally { if (this.clientLocks.get(code) === tail) this.clientLocks.delete(code); }
    }
  }

  private async ensureClient(code: string, current: CigamRoute["clients"][number] | undefined, onStep: (code: string, description: string) => void): Promise<void> {
    onStep(code, `Falha ao consultar o cliente ${code} na WayData.`);
    const existing = await this.dependencies.wayData!.getClient(code);
    // A consulta Empresas no CIGAM é somente enriquecimento. Não a faça para
    // um cliente que já está íntegro na WayData: além de ser desnecessária,
    // algumas instalações do ERP respondem a Empresas lentamente e travam
    // toda a sincronização de uma rota.
    if (existing && !current?.changed) return;

    onStep(code, `Falha ao validar o cadastro do cliente ${code}.`);
    const payload = await this.resolveClient(code, current?.payload ?? {});
    if (!existing) {
      if (!payload.endereco && !payload.coordenada) {
        throw new Error("Informe o endereço ou as coordenadas no cadastro do CIGAM.");
      }
      onStep(code, `Falha ao criar o cliente ${code} na WayData.`);
      await this.dependencies.wayData!.createClient(payload);
    } else if (current?.changed) {
      onStep(code, `Falha ao atualizar o cliente ${code} na WayData.`);
      await this.dependencies.wayData!.updateClient(payload, !current.addressChanged);
    }
  }

  private async persistExternalCode(route: CigamRoute, savedCode: number): Promise<void> {
    if (!savedCode) return;
    const invoice = route.invoices[0];
    const correlationId = `EXTCODE:${route.company}:${route.id}:${savedCode}`;
    if (!invoice || await this.dependencies.store.hasSuccessfulCorrelation(correlationId)) return;
    await this.dependencies.cigam!.recordInvoiceFollowUp({
      invoiceId: invoice.id,
      result: { routeCode: savedCode, orderCode: route.orderCode ?? route.id, invoiceId: invoice.id, status: "INTEGRATED", ...(invoice.companyCode ? { companyCode: invoice.companyCode } : {}) },
      idempotencyKey: correlationId,
      titleCode: "INT",
      history: `WAYDATA codigoRoteirizacao=${savedCode} carga=${route.id}`,
    });
    await this.log({ correlationId, status: "SUCCESS", entity: "ROUTE", operation: "UPDATE", message: "Código WayData registrado no acompanhamento CIGAM.", reference: { ...this.reference(route), invoice: invoice.id }, externalCode: savedCode });
  }

  private async resolveClient(code: string, payload: Record<string, unknown>): Promise<WayDataClientPayload> {
    const parsed = wayDataClientSchema.safeParse(payload);
    const lookup = this.dependencies.cigam?.getCompany;
    if (typeof lookup === "function") {
      try {
        const company = await lookup.call(this.dependencies.cigam, { code });
        if (company) return company;
      } catch {
        /* Empresas is enrichment; the stub/payload remains usable */
      }
    }
    return parsed.success ? parsed.data : wayDataClientSchema.parse({ codigo: code, nome: `Cliente ${code}`.slice(0, 70), classificacao: "A" });
  }

  private async processDeliveryReturns(): Promise<void> {
    const started = Date.now();
    const days = Math.min(4, Math.max(1, this.dependencies.deliveryLookbackDays ?? 4));
    const to = new Date();
    const from = new Date(to.getTime() - (days - 1) * 86_400_000);
    const pending = new Set(await this.dependencies.store.readPendingReceiptRoutes());
    // Bound historical retries; keep recent covers fully scanned on every cycle.
    // Rotate durably before I/O so restarts cannot starve the end of the queue.
    const retryBatch = [...pending].slice(0, 100);
    if (pending.size > retryBatch.length) {
      for (const code of retryBatch) { pending.delete(code); pending.add(code); }
      await this.savePendingReceiptRoutes(pending);
    } else this.pendingReceiptRoutes = pending.size;
    await this.heartbeat();
    await this.log({ correlationId: `RECEIPT_SCAN_START:${randomUUID()}`, status: "SUCCESS", entity: "SYSTEM", operation: "READ",
      direction: "WAYDATA_TO_CIGAM", message: `Consulta de canhotos iniciada: todas as capas de ${toAsmxDate(from)} a ${toAsmxDate(to)} e lote de ${retryBatch.length} entre ${pending.size} rota(s) pendente(s).` });
    // Always fetch every cover in the window, including routes already completed.
    const results = await this.dependencies.wayData!.listDeliveryResults(toAsmxDate(from), toAsmxDate(to), retryBatch, async (code, error) => {
      pending.add(code);
      const classified = classifyHttpError(error);
      await this.log({ correlationId: `RECEIPT_SCAN:${code}`, status: "ERROR", entity: "ROUTE", operation: "READ",
        direction: "WAYDATA_TO_CIGAM", message: `Não foi possível consultar os canhotos da rota ${code} na WayData. ${classified.message}`,
        guidance: "Confira a rota de execução na WayData. A consulta continua pendente. Não recrie a carga.", reference: { route: code },
        ...(classified.httpStatus != null ? { httpStatus: classified.httpStatus } : {}), errorCode: classified.kind });
    });
    const scan = this.dependencies.wayData!.lastDeliveryScan;
    if (scan?.invalidCovers) {
      await this.log({ correlationId: `RECEIPT_COVERS:${randomUUID()}`, status: "ERROR", direction: "WAYDATA_TO_CIGAM",
        message: `A WayData retornou ${scan.invalidCovers} capa(s) sem código de rota válido. As demais foram consultadas.`,
        guidance: "Confira o campo CodigoRota das capas na WayData. O código de roteirização não identifica a execução." });
    }
    const priorSize = pending.size;
    for (const code of scan?.routeCodes ?? []) pending.add(code);
    await this.log({ correlationId: `RECEIPT_SCAN:${randomUUID()}`, status: "SUCCESS", entity: "SYSTEM", operation: "READ", durationMs: Date.now() - started,
      direction: "WAYDATA_TO_CIGAM", message: `Consulta de canhotos ${toAsmxDate(from)} a ${toAsmxDate(to)}: ${scan?.covers ?? "?"} capa(s), ${results.length} resultado(s), ${results.filter((result) => result.receiptUrl).length} canhoto(s) com URL. Origem: ${this.dependencies.wayData!.baseUrl ?? "não informada"}.` });
    for (const result of results) {
      pending.add(String(result.routeCode));
    }
    // Persist before contacting CIGAM so failures/restarts keep the retry scheduled.
    if (pending.size !== priorSize) await this.savePendingReceiptRoutes(pending);
    this.receiptStage = "PROCESSING";
    await this.heartbeat();
    const processing = Date.now();
    const completed = new Set(results.map(result => String(result.routeCode)));
    // One pool across all routes, with a global ceiling of two CIGAM writes.
    // A single pending invoice keeps the entire route in the queue.
    await mapLimited(results, Math.min(2, this.dependencies.concurrency ?? 4), async result => {
      const code = String(result.routeCode);
      try {
        await this.processDelivery(result);
      } catch {
        completed.delete(code);
        return;
      }
      if (!result.receiptUrl || result.receiptPending ||
        !await this.dependencies.store.hasSuccessfulCorrelation(`RECEIPT:${result.invoiceId}:${result.receiptId ?? result.receiptUrl}`)) {
        completed.delete(code);
      }
    });
    for (const code of completed) pending.delete(code);
    if (completed.size) await this.savePendingReceiptRoutes(pending);
    await this.log({ correlationId: `RECEIPT_DONE:${randomUUID()}`, status: "SUCCESS", direction: "WAYDATA_TO_CIGAM",
      durationMs: Date.now() - processing, message: `Conferência de canhotos concluída. ${completed.size} rota(s) com todos os comprovantes registrados. ${pending.size} rota(s) ainda pendentes.` });
  }

  private async savePendingReceiptRoutes(pending: Set<string>): Promise<void> {
    await this.dependencies.store.writePendingReceiptRoutes([...pending]);
    this.pendingReceiptRoutes = pending.size;
  }

  private requiresAttachment(): boolean {
    return Boolean(this.dependencies.cigam?.usesReceiptLinks && this.dependencies.requireReceiptAttachment !== false);
  }

  /** Processes one delivery, also used by scoped receipt validation outside a full cycle. */
  async processDelivery(result: DeliveryResult): Promise<void> {
    const key = result.receiptUrl
      ? JSON.stringify(["receipt", result.invoiceId, result.receiptId ?? result.receiptUrl])
      : JSON.stringify(["status", result.invoiceId, result.orderCode, result.status]);
    const existing = this.inFlightReceipts.get(key);
    if (existing) return existing;
    const task = this.deliver(result);
    this.inFlightReceipts.set(key, task);
    try { await task; } finally { this.inFlightReceipts.delete(key); }
  }

  private async deliver(result: DeliveryResult): Promise<void> {
    if (this.requiresAttachment() && !result.receiptUrl?.trim()) return;
    if (!shouldCreateDeliveryFollowUp(result.status, Boolean(result.receiptUrl))) {
      const skipKey = `DELIVERY:${result.invoiceId}:${result.orderCode}:${result.status}`;
      if (!(await this.dependencies.store.hasSuccessfulCorrelation(skipKey))) {
        await this.log({ correlationId: skipKey, status: "SUCCESS", entity: "ORDER", operation: "READ", direction: "WAYDATA_TO_CIGAM", message: "Status não informado sem canhoto; acompanhamento omitido.", reference: { invoice: result.invoiceId, order: result.orderCode, route: String(result.routeCode) } });
      }
      return;
    }
    const trackingKey = `DELIVERY:${result.invoiceId}:${result.orderCode}:${result.status}`;
    const receiptKey = `RECEIPT:${result.invoiceId}:${result.receiptId ?? result.receiptUrl ?? "none"}`;
    const tracked = await this.dependencies.store.hasSuccessfulCorrelation(trackingKey);
    const attached = await this.dependencies.store.hasSuccessfulCorrelation(receiptKey);
    if ((tracked && !result.receiptUrl) || (attached && (tracked || this.requiresAttachment()))) return;

    let receipt: { filename: string; contentType: string; contentBase64: string } | undefined;
    const hasNewReceipt = Boolean(result.receiptUrl && !attached);
    let downloading = hasNewReceipt && !this.dependencies.cigam!.usesReceiptLinks;
    try {
      if (downloading) {
        const downloaded = await this.dependencies.wayData!.downloadReceipt(result.receiptUrl!);
        downloading = false;
        const extension = downloaded.contentType === "application/pdf" ? "pdf" : downloaded.contentType === "image/png" ? "png" : "jpg";
        receipt = { filename: `canhoto-${result.invoiceId}.${extension}`, contentType: downloaded.contentType, contentBase64: Buffer.from(downloaded.bytes).toString("base64") };
      }

      if (hasNewReceipt) {
        // Separate key: successfully logging an attempt must never acknowledge the receipt.
        await this.log({ correlationId: `RECEIPT_ATTEMPT:${receiptKey}`, status: "SUCCESS", entity: "RECEIPT", operation: "READ", direction: "WAYDATA_TO_CIGAM",
          message: receipt ? "Envio do arquivo do canhoto ao CIGAM iniciado." : "Envio da URL do canhoto ao CIGAM iniciado.", reference: { invoice: result.invoiceId, order: result.orderCode, route: String(result.routeCode) },
          ...(this.dependencies.cigam!.usesReceiptLinks ? { request: { method: "POST", endpoint: "/Acompanhamento_Criar" } } : {}) });
      }
      await this.dependencies.cigam!.recordInvoiceFollowUp({ invoiceId: result.invoiceId, result, ...(receipt ? { receipt } : {}), idempotencyKey: hasNewReceipt ? receiptKey : trackingKey });
    } catch (error) {
      const classified = classifyHttpError(error);
      const step = downloading ? "Falha ao baixar o canhoto na WayData."
        : hasNewReceipt ? "Falha ao registrar o canhoto no CIGAM." : "Falha ao atualizar a entrega no CIGAM.";
      await this.log({ correlationId: hasNewReceipt ? receiptKey : trackingKey, status: "ERROR",
        entity: hasNewReceipt ? "RECEIPT" : "ORDER", operation: downloading ? "READ" : "UPDATE", direction: "WAYDATA_TO_CIGAM",
        message: `NF ${result.invoiceId} da rota ${result.routeCode}. ${step} ${classified.message}`,
        ...(downloading ? { guidance: "Confira se o link do canhoto está acessível e se o arquivo é válido." } : {}),
        reference: { invoice: result.invoiceId, order: result.orderCode, route: String(result.routeCode) },
        ...(classified.httpStatus != null ? { httpStatus: classified.httpStatus } : {}), errorCode: classified.kind });
      if (!downloading && classified.kind === "NOT_FOUND") return;
      throw error;
    }
    if (!tracked) {
      await this.log({ correlationId: trackingKey, status: "SUCCESS", entity: "ORDER", operation: "UPDATE", direction: "WAYDATA_TO_CIGAM", message: `Status de entrega atualizado: ${result.status}.`, reference: { invoice: result.invoiceId, order: result.orderCode, route: String(result.routeCode) } });
    }
    if (hasNewReceipt) {
      await this.log({ correlationId: receiptKey, status: "SUCCESS", entity: "RECEIPT", operation: "CREATE", direction: "WAYDATA_TO_CIGAM", message: "Canhoto registrado no acompanhamento da NF.", reference: { invoice: result.invoiceId, order: result.orderCode, route: String(result.routeCode) } });
    }
  }

  private async processReprocessQueue(before: string, evaluated: Map<string, boolean>): Promise<void> {
    const pending = (await this.dependencies.store.readReprocessRequests()).filter((item) => item.status === "PENDING" && (item.requestedBy !== "worker" || item.requestedAt < before));
    // Resolve old queue entries once per batch, not once per invoice.
    let history: Promise<LogEvent[]> | undefined;
    const getHistory = () => history ??= this.dependencies.store.readLogs("0000-01-01", "9999-12-31",
      new Set(pending.map(item => item.originalCorrelationId)));
    for (const item of pending) {
      await this.dependencies.store.updateReprocess({ ...item, status: "PROCESSING" });
      const deliveryReturn = Boolean(item.routeCode) || item.entity === "ORDER" || item.entity === "RECEIPT";
      try {
        let message = "Reprocessamento concluído.";
        if (deliveryReturn) {
          if (!item.routeCode || (item.entity !== "ROUTE" && !item.invoiceId)) {
            const original = (await getHistory()).find(event =>
              event.correlationId === item.originalCorrelationId && event.direction === "WAYDATA_TO_CIGAM");
            item.routeCode ??= original?.reference.route;
            item.invoiceId ??= original?.reference.invoice ?? (item.entity !== "ROUTE" ? item.reference : undefined);
          }
          message = await this.reprocessReceipt(item);
        } else if (item.entity === "ROUTE" && item.requestedBy === "worker" && evaluated.has(item.originalCorrelationId)) {
          if (!evaluated.get(item.originalCorrelationId)) throw new Error("Remessa já avaliada com falha neste ciclo. Consulte o evento da rota.");
          message = "Remessa já processada neste ciclo.";
        } else if (item.entity === "ROUTE") {
          const original = (await getHistory())
            .find(event => event.correlationId === item.originalCorrelationId && event.status === "SUCCESS" && event.direction === "CIGAM_TO_WAYDATA");
          if (original) {
            // An integrated shipment may no longer exist under its original CIGAM ID.
            // Resolve the execution route from covers, never from CodigoRoteirizacao.
            message = await this.reprocessShipmentReceipts(item, original.timestamp);
          } else {
            const route = cigamRouteSchema.parse(await this.dependencies.cigam!.getRoute(item.reference));
            if (!await this.processRoute(route)) throw new Error("Reprocessamento da carga não confirmado.");
          }
        } else throw new Error("Reprocessamento disponível para rotas, pedidos e canhotos");
        await this.dependencies.store.updateReprocess({ ...item, status: "DONE" });
        await this.log({ correlationId: `REPROCESS:${item.id}`, status: "SUCCESS", entity: item.entity, operation: "REPROCESS", message,
          direction: deliveryReturn ? "WAYDATA_TO_CIGAM" : "CIGAM_TO_WAYDATA",
          reference: !deliveryReturn ? { route: item.reference } : { ...(item.entity !== "ROUTE" ? { invoice: item.invoiceId ?? item.reference } : {}), ...(item.routeCode ? { route: item.routeCode } : {}) } });
      } catch (error) {
        const classified = classifyHttpError(error);
        await this.dependencies.store.updateReprocess({ ...item, status: "ERROR" });
        await this.log({ correlationId: `REPROCESS:${item.id}`, status: "ERROR", entity: item.entity, operation: "REPROCESS",
          message: `Reprocessamento da referência ${item.reference} interrompido. ${classified.message}`,
          direction: deliveryReturn ? "WAYDATA_TO_CIGAM" : "CIGAM_TO_WAYDATA",
          reference: !deliveryReturn ? { route: item.reference } : { ...(item.entity !== "ROUTE" ? { invoice: item.invoiceId ?? item.reference } : {}), ...(item.routeCode ? { route: item.routeCode } : {}) },
          ...(classified.httpStatus != null ? { httpStatus: classified.httpStatus } : {}), errorCode: classified.kind });
      }
    }
  }

  private async reprocessShipmentReceipts(item: ReprocessRequest, originalTimestamp: string): Promise<string> {
    const today = new Date();
    const from = new Date(today);
    from.setDate(from.getDate() - Math.max(1, this.dependencies.deliveryLookbackDays ?? 4) + 1);
    const originalDay = toAsmxDate(new Date(originalTimestamp));
    const covers = await this.dependencies.wayData!.listRouteCovers(toAsmxDate(from), toAsmxDate(today));
    if (originalDay < toAsmxDate(from)) {
      covers.push(...await this.dependencies.wayData!.listRouteCovers(originalDay, originalDay));
    }
    const codes = new Set<string>();
    for (const cover of covers) {
      const name = String(cover.nome ?? cover.Nome ?? "");
      if (name !== item.reference && !name.startsWith(`${item.reference}-`)) continue;
      const code = Number(cover.codigorota ?? cover.codigoRota ?? cover.CodigoRota ?? cover.codigo);
      if (!Number.isSafeInteger(code) || code <= 0) throw new Error("Capa WayData sem CodigoRota válido");
      codes.add(String(code));
    }
    if (!codes.size) throw new Error(`Rota de execução WayData não encontrada para a carga ${item.reference}; canhotos não verificados`);
    const messages: string[] = [];
    let failure: unknown;
    for (const code of codes) {
      // A shipment contains multiple NFs; the export log's first invoice is not a filter.
      try {
        messages.push(await this.reprocessReceipt({ ...item, routeCode: code, invoiceId: undefined }));
      } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
    return `Carga ${item.reference}: ${codes.size} rota(s) WayData consultada(s). ${[...new Set(messages)].join(" ")}`;
  }

  private async reprocessReceipt(item: ReprocessRequest): Promise<string> {
    const code = item.routeCode;
    const invoice = item.invoiceId;
    if (!code || !/^\d+$/.test(code)) throw new Error("Código da rota WayData ausente para consultar o canhoto");
    const pending = new Set(await this.dependencies.store.readPendingReceiptRoutes());
    if (!pending.has(code)) {
      pending.add(code);
      await this.savePendingReceiptRoutes(pending);
    }
    const results = mapIntegraWayDeliveries(await this.dependencies.wayData!.getRoute(code))
      .filter((result) => String(result.routeCode) === code && (invoice == null || result.invoiceId === invoice));
    let failure: unknown;
    for (const result of results) {
      try {
        await this.processDelivery(result);
        if (result.receiptUrl && !(await this.dependencies.store.hasSuccessfulCorrelation(`RECEIPT:${result.invoiceId}:${result.receiptId ?? result.receiptUrl}`))) {
          throw new Error("Canhoto ainda não registrado no CIGAM; rota mantida para nova tentativa");
        }
      } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
    return results.some((result) => result.receiptUrl)
      ? "Canhotos consultados e registros no CIGAM verificados."
      : "Canhoto ainda indisponível; rota mantida para verificação nos próximos ciclos.";
  }

  private async enqueueRetry(routeId: string, correlationId: string): Promise<void> {
    this.queuedRetries ??= this.dependencies.store.readReprocessRequests().then(items => new Set(items
      .filter(item => item.entity === "ROUTE" && !item.routeCode && (item.status === "PENDING" || item.status === "PROCESSING"))
      .map(item => item.originalCorrelationId)));
    const pending = await this.queuedRetries;
    if (pending.has(correlationId)) return;
    pending.add(correlationId);
    await this.dependencies.store.requestReprocess({
      id: randomUUID(),
      requestedAt: new Date().toISOString(),
      requestedBy: "worker",
      originalCorrelationId: correlationId,
      entity: "ROUTE",
      reference: routeId,
      status: "PENDING",
    });
  }

  private async completeRoute(route: CigamRoute, correlationId: string, message: string, status: "CANCELLED"): Promise<void> {
    await this.dependencies.cigam!.updateIntegrationStatus(route.id, { status, idempotencyKey: correlationId, synchronizedAt: new Date().toISOString() });
    await this.log({ correlationId, status, entity: "ROUTE", operation: "DELETE", message, reference: this.reference(route) });
  }

  private reference(route: CigamRoute): LogEvent["reference"] { return { company: route.company, branch: route.branch, route: route.id, order: route.orderCode }; }
  private isNotFound(error: unknown): boolean {
    return classifyHttpError(error).kind === "NOT_FOUND" || (error instanceof Error && /não encontrad/i.test(error.message));
  }

  private shouldMarkCigamError(error: unknown): boolean {
    const endpoint = error && typeof error === "object" && "endpoint" in error && typeof (error as { endpoint: unknown }).endpoint === "string"
      ? (error as { endpoint: string }).endpoint
      : "";
    return !/wayds\.net|waydatasolution|\/Roteirizacao\/|\/cliente|\/rota\b|\/pedido|\/remessa/i.test(endpoint);
  }

  private async log(input: Pick<LogEvent, "correlationId" | "status" | "message"> &
    Partial<Omit<LogEvent, "id" | "timestamp" | "attempt">>): Promise<void> {
    const event: LogEvent = {
      id: randomUUID(), timestamp: new Date().toISOString(),
      direction: input.entity && input.entity !== "SYSTEM" ? "CIGAM_TO_WAYDATA" : "INTERNAL",
      entity: "SYSTEM", operation: "SYNC", attempt: 1, reference: {}, ...input,
      message: String(sanitizeValue(input.status === "ERROR" ? cleanErrorText(input.message) : input.message)),
    };
    if (event.status === "ERROR") {
      const explanation = explainFailure(event);
      event.message = explanation.message.slice(0, 2000);
      event.guidance = String(sanitizeValue(cleanErrorText(explanation.guidance))).slice(0, 600);
    }
    await this.dependencies.store.writeLog(event);
    if (event.status === "ERROR" && this.dependencies.notifier) {
      const labels = { ROUTE: "rota", ORDER: "pedido", SYSTEM: "integração", RECEIPT: "canhoto", CLIENT: "cliente", SHIPMENT: "remessa" };
      const ref = event.reference;
      const details = [ref.route && `${event.direction === "WAYDATA_TO_CIGAM" ? "Rota" : "Remessa"} ${ref.route}`,
        event.externalCode && `Código WayData ${event.externalCode}`, ref.client && `Cliente ${ref.client}`,
        ref.invoice && `NF ${ref.invoice}`, ref.order && `Pedido ${ref.order}`, event.httpStatus && `HTTP ${event.httpStatus}`];
      // The event ID is safe to share. Receipt correlation keys can include signed URLs.
      void this.dependencies.notifier.send({
        key: `${event.direction}:${event.entity}:${event.errorCode ?? event.operation}`,
        subject: `[CIGAM × WayData] Falha de ${labels[event.entity]}`,
        text: [event.message, event.guidance, cleanErrorText(details.filter(Boolean).join(" · ")), `Evento ${event.id}`].filter(Boolean).join("\n\n"),
      }).catch(() => undefined);
    }
  }
}
