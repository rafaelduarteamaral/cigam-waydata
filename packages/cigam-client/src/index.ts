import { HttpClient } from "@cigam-waydata/http-client";
import {
  buildAcompanhamento,
  cigamRouteSchema,
  deliveryResultSchema,
  digits,
  mapCargaRowToRoute,
  mapEmpresaToDriver,
  mapEmpresaToWayDataClient,
  mapIntegrationStatusToSituacao,
  mapLimited,
  toAsmxDate,
  toAsmxTime,
  unwrapAsmx,
  type AsmxRecord,
  type CigamDriver,
  type CigamRoute,
  type DeliveryResult,
  type WayDataClient,
} from "@cigam-waydata/shared";
import { z } from "zod";

export interface CigamPaths {
  pendingRoutes: string;
  route: string;
  status: string;
  tracking: string;
  attachment: string;
  companies: string;
  routingCode: string;
}

export interface CigamAsmxOptions {
  unit: string;
  company?: string;
  lookbackDays?: number;
  /** Data mínima (YYYY-MM-DD) aceita na busca de cargas. */
  startDate?: string;
  page?: number;
  maxPages?: number;
}

const restPaths: CigamPaths = {
  pendingRoutes: "/integracoes/waydata/rotas",
  route: "/integracoes/waydata/rotas/{id}",
  status: "/integracoes/waydata/rotas/{id}/status",
  tracking: "/notas-fiscais/{id}/acompanhamentos",
  attachment: "/notas-fiscais/{id}/anexos",
  companies: "/clientes/{id}",
  routingCode: "/integracoes/waydata/rotas/{id}/codigo",
};

const asmxPaths: CigamPaths = {
  pendingRoutes: "/Cargas_Buscar",
  route: "/Cargas_BuscarDetalhes",
  status: "/Cargas_MudaSituacao",
  tracking: "/Acompanhamento_Criar",
  attachment: "/Acompanhamento_Criar",
  companies: "/Empresas",
  routingCode: "/CargasGravaRoteirizacao",
};

function at(path: string, id: string): string {
  return path.replace("{id}", encodeURIComponent(id));
}

// These ASMX methods may return HTTP 200 for an explicit business rejection.
// Older deployments also return an empty body on success.
function checkAsmxWrite(response: unknown): unknown {
  const rows = unwrapAsmx(response);
  const direct = response && typeof response === "object" ? (response as AsmxRecord) : {};
  const messages = [...rows.map(row => row.mensagem ?? row.Mensagem), direct.mensagem, direct.Mensagem,
    typeof direct.d === "string" ? direct.d : undefined, typeof response === "string" ? response : undefined];
  const failure = messages.find(value => typeof value === "string" && /^\s*(erro|falha|error)\b/i.test(value));
  if (failure) throw new Error(`CIGAM recusou a gravação: ${failure}`);
  return response;
}

function configuredStartDate(value: string | undefined): Date | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    throw new Error("CIGAM_START_DATE deve usar o formato YYYY-MM-DD");
  }
  // Meio-dia evita que uma conversão de fuso volte um dia ao serializar para o ASMX.
  const parsed = new Date(`${normalized}T12:00:00`);
  if (Number.isNaN(parsed.getTime()) || toAsmxDate(parsed) !== normalized) {
    throw new Error("CIGAM_START_DATE não contém uma data válida");
  }
  return parsed;
}

function companyCodesEqual(left: string, right: string): boolean {
  if (left === right) return true;
  const a = left.replace(/^0+/, "") || "0";
  const b = right.replace(/^0+/, "") || "0";
  return a === b;
}

function shipmentIdsFromRow(row: AsmxRecord): string[] {
  const routeCode = Number(row.codigoRoteirizacao);
  if (Number.isInteger(routeCode) && routeCode > 0) return [String(routeCode)];
  const vehicles = Array.isArray(row.veiculosRoteirizacao) ? row.veiculosRoteirizacao : [];
  const ids = new Set<string>();
  for (const vehicle of vehicles) {
    if (!vehicle || typeof vehicle !== "object" || Array.isArray(vehicle)) continue;
    const rawShipments = (vehicle as AsmxRecord).remessas;
    const shipments: unknown[] = Array.isArray(rawShipments) ? rawShipments : [];
    for (const shipment of shipments) {
      if (!shipment || typeof shipment !== "object" || Array.isArray(shipment)) continue;
      const id = String((shipment as AsmxRecord).numeroRemessa ?? "").trim();
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

function rowForShipment(row: AsmxRecord, shipmentId: string): AsmxRecord {
  const sourceVehicles = Array.isArray(row.veiculosRoteirizacao)
    ? row.veiculosRoteirizacao
    : Array.isArray(row.veiculoRoteirizacao)
      ? row.veiculoRoteirizacao
      : [];
  const vehicles = sourceVehicles.flatMap((vehicle) => {
    if (!vehicle || typeof vehicle !== "object" || Array.isArray(vehicle)) return [];
    const record = vehicle as AsmxRecord;
    const remessas = Array.isArray(record.remessas)
      ? record.remessas.filter((shipment) => shipment && typeof shipment === "object" && !Array.isArray(shipment) && String((shipment as AsmxRecord).numeroRemessa ?? "").trim() === shipmentId)
      : [];
    return remessas.length ? [{ ...record, remessas }] : [];
  });
  return { ...row, codigoRoteirizacao: Number(shipmentId) || shipmentId, veiculosRoteirizacao: vehicles };
}

export class CigamPageError extends Error {
  constructor(readonly page: number, cause: unknown) {
    super(`Falha na página ${page} de Cargas_Buscar.`, { cause });
  }
}

export class CigamClient {
  private readonly http: HttpClient;
  private readonly paths: CigamPaths;
  private readonly asmx: CigamAsmxOptions | undefined;
  private readonly companyByCode = new Map<string, WayDataClient>();
  private readonly companyLookups = new Map<string, Promise<WayDataClient | null>>();
  private nextCompanyPage = 1;
  private companyPages = 1;
  private indexing: Promise<void> | undefined;
  private readonly driverByCode = new Map<string, CigamDriver>();

  constructor(options: { baseUrl: string; token: string; authorizationScheme?: "bearer" | "raw"; timeoutMs?: number; maxRetries?: number; paths?: Partial<CigamPaths>; asmx?: CigamAsmxOptions }) {
    this.http = new HttpClient({ baseUrl: options.baseUrl, ...(options.authorizationScheme === "raw" ? { authorizationHeader: options.token } : { token: options.token }), ...(options.timeoutMs != null ? { timeoutMs: options.timeoutMs } : {}), ...(options.maxRetries != null ? { maxRetries: options.maxRetries } : {}) });
    this.asmx = options.asmx;
    this.paths = { ...(options.asmx ? asmxPaths : restPaths), ...Object.fromEntries(Object.entries(options.paths ?? {}).filter(([, value]) => value)) };
  }

  get usesReceiptLinks(): boolean {
    return Boolean(this.asmx);
  }

  private rememberCompany(client: WayDataClient): void {
    this.companyByCode.set(client.codigo, client);
    const stripped = client.codigo.replace(/^0+/, "") || "0";
    if (stripped !== client.codigo) this.companyByCode.set(stripped, client);
  }

  private cachedCompany(code: string): WayDataClient | undefined {
    return this.companyByCode.get(code) ?? this.companyByCode.get(code.replace(/^0+/, "") || "0");
  }

  private async fetchEmpresaRows(extra: Record<string, string>): Promise<AsmxRecord[]> {
    const raw = await this.http.request<unknown>(this.paths.companies, {
      method: "POST",
      retry: true,
      body: JSON.stringify({ filtros: { pagina: "1", ...extra } }),
    });
    const rows = unwrapAsmx(raw);
    this.rememberDrivers(rows);
    return rows;
  }

  private rememberDrivers(rows: AsmxRecord[]): void {
    for (const row of rows) {
      const code = String(row.cd_empresa ?? row.Cd_empresa ?? "").trim();
      const driver = code ? mapEmpresaToDriver(row) : null;
      if (driver) this.driverByCode.set(code.replace(/^0+/, "") || "0", driver);
    }
  }

  /** Motorista (CPF e nome) cadastrado no CIGAM sob o código `codigoMotorista` da carga. */
  async getDriver(code: string | number): Promise<CigamDriver | null> {
    if (!this.asmx) return null;
    const key = String(code).trim().replace(/^0+/, "") || "0";
    if (!this.driverByCode.has(key)) await this.getCompany({ code: String(code).trim() });
    return this.driverByCode.get(key) ?? null;
  }

  /** Completa `cpfMotorista`/`nomeMotorista` a partir do cadastro CIGAM; falhas na busca não bloqueiam a integração. */
  async withDriverData(route: CigamRoute): Promise<CigamRoute> {
    const vehicles = (route.routing as { veiculosRoteirizacao?: unknown } | undefined)?.veiculosRoteirizacao;
    if (!this.asmx || !Array.isArray(vehicles)) return route;
    const enriched = await mapLimited(vehicles, 2, async (vehicle) => {
      const record = vehicle && typeof vehicle === "object" && !Array.isArray(vehicle) ? vehicle as AsmxRecord : undefined;
      if (!record || record.cpfMotorista || record.codigoMotorista === undefined) return vehicle;
      try {
        const driver = await this.getDriver(record.codigoMotorista as string | number);
        return driver ? { ...record, cpfMotorista: driver.cpf, nomeMotorista: driver.nome } : vehicle;
      } catch {
        return vehicle;
      }
    });
    return { ...route, routing: { ...route.routing, veiculosRoteirizacao: enriched } };
  }

  private findCompanyInRows(rows: AsmxRecord[], code: string): WayDataClient | null {
    for (const row of rows) {
      const rowCode = String(row.cd_empresa ?? row.Cd_empresa ?? "").trim();
      if (!rowCode || !companyCodesEqual(rowCode, code)) continue;
      const mapped = mapEmpresaToWayDataClient(row, code);
      if (mapped) {
        this.rememberCompany(mapped);
        return mapped;
      }
    }
    return null;
  }

  private async indexNextCompanyPage(): Promise<void> {
    const rows = await this.fetchEmpresaRows({ pagina: String(this.nextCompanyPage) });
    if (this.nextCompanyPage === 1) {
      const declared = Number(rows[0]?.qtdpaginas ?? rows[0]?.Paginas ?? 1);
      this.companyPages = Number.isInteger(declared) && declared > 0 ? Math.min(declared, 500) : 1;
    }
    for (const row of rows) {
      const mapped = mapEmpresaToWayDataClient(row, String(row.cd_empresa ?? row.Cd_empresa ?? ""));
      if (mapped) this.rememberCompany(mapped);
    }
    this.nextCompanyPage++;
  }

  private async lookupCompany(code: string): Promise<WayDataClient | null> {
    // Some ASMX installations ignore cd_empresa. Share each fallback page and
    // stop paging as soon as every waiting caller has found its own record.
    for (const variant of new Set([code, code.replace(/^0+/, "")].filter(Boolean))) {
      const hit = this.findCompanyInRows(await this.fetchEmpresaRows({ cd_empresa: variant }), code);
      if (hit) return hit;
    }
    while (!this.cachedCompany(code) && this.nextCompanyPage <= this.companyPages) {
      this.indexing ??= this.indexNextCompanyPage().finally(() => { this.indexing = undefined; });
      await this.indexing;
    }
    return this.cachedCompany(code) ?? null;
  }

  async listPendingRoutes(since?: string, options: {
    deferDrivers?: boolean;
    concurrency?: number;
    onPageLimit?: (last: number, declared: number) => Promise<void>;
    onInvalidRoute?: (id: string, error: unknown) => Promise<void>;
  } = {}): Promise<CigamRoute[]> {
    if (this.asmx) {
      const to = new Date();
      const requestedFrom = since ? new Date(since) : new Date(to.getTime() - Math.max(0, (this.asmx.lookbackDays ?? 4) - 1) * 86_400_000);
      const startDate = configuredStartDate(this.asmx.startDate);
      const from = startDate && requestedFrom < startDate ? startDate : requestedFrom;
      const firstPage = Math.max(1, this.asmx.page ?? 1);
      const maxPages = Math.max(1, this.asmx.maxPages ?? 50);
      const filters = { dt_inicial: toAsmxDate(from), dt_final: toAsmxDate(to), UN: this.asmx.unit };
      const readPage = async (page: number) => {
        try {
          const raw = await this.http.request<unknown>(this.paths.pendingRoutes, {
            method: "POST", retry: true, body: JSON.stringify({ filtros: { ...filters, Pagina: String(page) } }),
          });
          const rows = unwrapAsmx(raw);
          if (!rows.length && (page !== firstPage || !(Array.isArray(raw) || Array.isArray((raw as AsmxRecord | null)?.d)))) {
            throw new Error("O CIGAM não devolveu a lista esperada. Confira o período e a resposta da API.");
          }
          const rejection = rows.find(row => /^\s*(erro|falha|error)\b/i.test(String(row.mensagem ?? row.Mensagem)));
          if (rejection) throw new Error(String(rejection.mensagem ?? rejection.Mensagem));
          return rows;
        } catch (error) {
          throw new CigamPageError(page, error);
        }
      };
      const rows = await readPage(firstPage);
      const declaredPages = Number(rows[0]?.Paginas ?? rows[0]?.qtdpaginas ?? firstPage);
      const last = Number.isSafeInteger(declaredPages) ? Math.min(declaredPages, firstPage + maxPages - 1) : firstPage;
      if (last < declaredPages) await options.onPageLimit?.(last, declaredPages);
      // Keep deterministic page order even when later responses finish first.
      const pages = Array.from({ length: Math.max(0, last - firstPage) }, (_, i) => firstPage + 1 + i);
      const batches = await mapLimited(pages, Math.min(2, options.concurrency ?? 2), readPage);
      for (const batch of batches) rows.push(...batch);

      const candidates = new Map<string, { row: AsmxRecord; useSummary: boolean }>();
      for (const row of rows) {
        const hasCigamRoutingCode = Number.isInteger(Number(row.codigoRoteirizacao)) && Number(row.codigoRoteirizacao) > 0;
        for (const id of shipmentIdsFromRow(row)) {
          // Quando o CIGAM ainda não tem código de roteirização, a listagem já
          // traz os dados da remessa. Processamos essa remessa diretamente, em
          // vez de consultar Cargas_BuscarDetalhes com um código inexistente.
          candidates.set(id, {
            row: hasCigamRoutingCode ? { ...row, codigoRoteirizacao: Number(id) || id } : rowForShipment(row, id),
            useSummary: !hasCigamRoutingCode,
          });
        }
      }
      if (candidates.size === 0 && Number.isFinite(declaredPages) && declaredPages > 1) {
        throw new Error(`CIGAM informou ${declaredPages} página(s), mas Cargas_Buscar não retornou codigoRoteirizacao nem numeroRemessa válidos`);
      }
      const routes: CigamRoute[] = [];
      for (const [id, candidate] of candidates) {
        try {
          routes.push(mapCargaRowToRoute(candidate.row, { company: this.asmx.company ?? "PANEBRAS", branch: this.asmx.unit, includeRouting: candidate.useSummary }));
        } catch (error) {
          if (!options.onInvalidRoute) throw error;
          await options.onInvalidRoute(id, error);
        }
      }
      return options.deferDrivers ? routes : mapLimited(routes, 4, route => this.withDriverData(route));
    }
    const separator = this.paths.pendingRoutes.includes("?") ? "&" : "?";
    const query = since ? `${separator}updatedSince=${encodeURIComponent(since)}` : "";
    const raw = await this.http.request<unknown>(`${this.paths.pendingRoutes}${query}`);
    const list = Array.isArray(raw) ? raw : z.object({ items: z.array(z.unknown()) }).parse(raw).items;
    return z.array(cigamRouteSchema).parse(list);
  }

  async getRoute(id: string): Promise<CigamRoute> {
    if (this.asmx) {
      const raw = await this.http.request<unknown>(this.paths.route, {
        method: "POST",
        retry: true,
        body: JSON.stringify({ filtros: { codigoRoteirizacao: Number(id) || id } }),
      });
      const row = unwrapAsmx(raw)[0];
      if (!row) throw new Error(`Carga ${id} não encontrada no CIGAM`);
      return this.withDriverData(mapCargaRowToRoute(row, { company: this.asmx.company ?? "PANEBRAS", branch: this.asmx.unit, includeRouting: true }));
    }
    return cigamRouteSchema.parse(await this.http.request(at(this.paths.route, id)));
  }

  async getCompany(input: { code?: string; cnpj?: string }): Promise<WayDataClient | null> {
    if (this.asmx) {
      if (input.cnpj) {
        const cnpj = digits(input.cnpj);
        if (cnpj) {
          const rows = await this.fetchEmpresaRows({ cnpjcpf: cnpj });
          const mapped = rows.map((row) => mapEmpresaToWayDataClient(row, input.code ?? cnpj)).find(Boolean) ?? null;
          if (mapped) {
            this.rememberCompany(mapped);
            return mapped;
          }
        }
      }
      if (!input.code) return null;
      const cached = this.cachedCompany(input.code);
      if (cached) return cached;

      const code = input.code;
      let lookup = this.companyLookups.get(code);
      if (!lookup) {
        lookup = this.lookupCompany(code).finally(() => this.companyLookups.delete(code));
        this.companyLookups.set(code, lookup);
      }
      return lookup;
    }
    if (!input.code) return null;
    try {
      const raw = await this.http.request<unknown>(at(this.paths.companies, input.code));
      return mapEmpresaToWayDataClient(raw && typeof raw === "object" ? raw as Record<string, unknown> : {}, input.code);
    } catch {
      return null;
    }
  }

  updateIntegrationStatus(id: string, payload: Record<string, unknown>): Promise<unknown> {
    if (this.asmx) {
      const now = new Date();
      return this.http.request(this.paths.status, {
        method: "POST",
        body: JSON.stringify({
          Situacao: {
            codigoRoteirizacao: String(id),
            carga: String(id),
            situacao: mapIntegrationStatusToSituacao(String(payload.status ?? "A")),
            data: toAsmxDate(now),
            hora: toAsmxTime(now),
          },
        }),
      }).then(checkAsmxWrite);
    }
    return this.http.request(at(this.paths.status, id), { method: "PATCH", body: JSON.stringify(payload) });
  }

  recordRoutingCode(numeroRemessa: string, codigoRoteirizacao: number): Promise<unknown> {
    if (this.asmx) {
      return this.http.request(this.paths.routingCode, {
        method: "POST",
        body: JSON.stringify({
          Roteirizacao: {
            codigoRoteirizacao,
            numeroRemessa: String(numeroRemessa),
          },
        }),
      }).then(checkAsmxWrite);
    }
    return this.http.request(at(this.paths.routingCode, numeroRemessa), {
      method: "PATCH",
      body: JSON.stringify({ codigoRoteirizacao }),
    });
  }

  addInvoiceTracking(invoiceId: string, result: DeliveryResult, idempotencyKey: string): Promise<unknown> {
    return this.recordInvoiceFollowUp({ invoiceId, result, idempotencyKey });
  }

  attachInvoiceReceipt(invoiceId: string, payload: { filename: string; contentType: string; contentBase64: string }, idempotencyKey: string): Promise<unknown> {
    return this.recordInvoiceFollowUp({ invoiceId, result: { routeCode: 0, orderCode: invoiceId, invoiceId, status: "ENTREGUE" }, receipt: payload, idempotencyKey });
  }

  recordInvoiceFollowUp(input: {
    invoiceId: string;
    result: DeliveryResult;
    receipt?: { filename: string; contentType: string; contentBase64: string };
    idempotencyKey: string;
    titleCode?: string;
    history?: string;
  }): Promise<unknown> {
    if (this.asmx) {
      const acompanhamento = buildAcompanhamento({
        invoiceNumber: input.result.invoiceId || input.invoiceId,
        companyCode: input.result.companyCode ?? input.invoiceId,
        ...(input.result.occurredAt ? { occurredAt: input.result.occurredAt } : {}),
        history: input.history ?? (input.result.receiptUrl
          ? `ANEXO CANHOTO WAYDATA ${input.result.receiptUrl} | Status WayData: ${input.result.status}`
          : `Status WayData: ${input.result.status}`),
        ...(input.titleCode ? { titleCode: input.titleCode } : {}),
      });
      acompanhamento.Anexos = input.result.receiptUrl ?? "";
      return this.http.request(this.paths.tracking, {
        method: "POST",
        headers: { "Idempotency-Key": input.idempotencyKey },
        body: JSON.stringify({ acompanhamento }),
      }).then((response) => {
        const rows = unwrapAsmx(response);
        const messages = rows.map((row) => String(row.mensagem ?? "").trim());
        if (!messages.length || messages.some((message) => !/^(SUCESSO\b|ok$)/i.test(message))) {
          throw new Error(`CIGAM não confirmou a gravação do acompanhamento: ${messages.filter(Boolean).join("; ") || "resposta sem mensagem de sucesso"}`);
        }
        return response;
      });
    }
    const tracking = this.http.request(at(this.paths.tracking, input.invoiceId), {
      method: "POST",
      headers: { "Idempotency-Key": input.idempotencyKey },
      body: JSON.stringify(deliveryResultSchema.parse(input.result)),
    });
    if (!input.receipt) return tracking;
    return tracking.then(() => this.http.request(at(this.paths.attachment, input.invoiceId), {
      method: "POST",
      headers: { "Idempotency-Key": `${input.idempotencyKey}:receipt` },
      body: JSON.stringify(input.receipt),
    }));
  }
}
