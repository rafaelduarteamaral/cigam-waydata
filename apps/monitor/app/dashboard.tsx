"use client";

import type { IntegrationEntity, IntegrationStatus, LogEvent } from "@cigam-waydata/shared";
import { Activity, AlertTriangle, ArrowUpRight, CheckCircle2, Clock3, Download, Eye, Filter, LogOut, RefreshCw, RotateCcw, Search, ServerCog, Waypoints, X } from "lucide-react";
import { useEffect, useMemo, useState, useTransition } from "react";

import { monitorFailure } from "./messages";

type DashboardProps = {
  initialEvents: LogEvent[];
  logsUnavailable?: boolean;
  initialHealth: Record<string, unknown> | null;
  today: string;
};

const statusLabels: Record<IntegrationStatus, string> = {
  PENDING: "Pendente",
  PROCESSING: "Processando",
  SUCCESS: "Sucesso",
  ERROR: "Erro",
  CANCELLED: "Cancelado",
};

const entityLabels: Record<IntegrationEntity, string> = {
  CLIENT: "Cliente",
  SHIPMENT: "Remessa",
  ROUTE: "Rota",
  ORDER: "Pedido",
  RECEIPT: "Canhoto",
  SYSTEM: "Sistema",
};

const operationLabels = { CREATE: "Criação", READ: "Consulta", UPDATE: "Atualização", DELETE: "Exclusão", REPROCESS: "Reprocessamento", SYNC: "Sincronização" } as const;

function referenceOf(event: LogEvent): string {
  const reference = event.reference;
  return reference.invoice ?? reference.route ?? reference.order ?? reference.shipment ?? reference.client ?? event.correlationId;
}

const timeFormat = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "America/Sao_Paulo" });
function formatTime(timestamp: string): string {
  return Number.isFinite(Date.parse(timestamp)) ? timeFormat.format(new Date(timestamp)) : "horário indisponível";
}

function canReprocess(event: LogEvent): boolean {
  if (event.direction === "WAYDATA_TO_CIGAM") {
    return ["ROUTE", "RECEIPT", "ORDER"].includes(event.entity) && Boolean(event.reference.route || event.reference.invoice);
  }
  return event.direction === "CIGAM_TO_WAYDATA" && event.entity === "ROUTE" && Boolean(event.reference.route)
    && !event.correlationId.startsWith("EXTCODE:") && event.status !== "CANCELLED";
}

export function Dashboard({ initialEvents, initialHealth, today, logsUnavailable = false }: DashboardProps) {
  const [unavailable, setUnavailable] = useState(logsUnavailable);
  const [health, setHealth] = useState(initialHealth);
  const [healthUnavailable, setHealthUnavailable] = useState(false);
  const [events, setEvents] = useState(initialEvents);
  const [dateFrom, setDateFrom] = useState(today);
  const [dateTo, setDateTo] = useState(today);
  const [status, setStatus] = useState("ALL");
  const [entity, setEntity] = useState("ALL");
  const [operation, setOperation] = useState("ALL");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<LogEvent | null>(null);
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const filtered = useMemo(() => events.filter((event) => {
    if (status !== "ALL" && event.status !== status) return false;
    if (entity !== "ALL" && event.entity !== entity) return false;
    if (operation !== "ALL" && event.operation !== operation) return false;
    if (!search) return true;
    const haystack = [event.id, event.correlationId, ...Object.values(event.reference), event.externalCode,
      event.message, event.guidance, event.errorCode, event.httpStatus].join(" ").toLowerCase();
    return haystack.includes(search.toLowerCase());
  }), [entity, events, operation, search, status]);

  const metrics = useMemo(() => ({
    success: new Set(events.filter(event => event.status === "SUCCESS" && event.direction === "CIGAM_TO_WAYDATA"
      && event.entity === "ROUTE" && event.correlationId.startsWith("ROUTE:")
      && (event.operation === "CREATE" || event.operation === "UPDATE")).map(event => event.correlationId)).size,
    errors: events.filter((event) => event.status === "ERROR").length,
    pending: events.filter((event) => event.status === "PENDING" || event.status === "PROCESSING").length,
  }), [events]);
  const pageSize = 25;
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const visibleEvents = filtered.slice((page - 1) * pageSize, page * pageSize);
  const isReadOnly = health?.syncMode === "READ_ONLY" || health?.syncMode === "DISABLED";
  const apiBase = process.env.NEXT_PUBLIC_BASE_PATH ?? "/WayData/monitor";
  useEffect(() => setPage(1), [dateFrom, dateTo, status, entity, operation, search]);

  useEffect(() => {
    const controller = new AbortController();
    const poll = async () => {
      try {
        const response = await fetch(`${apiBase}/api/health`, { cache: "no-store", signal: controller.signal });
        if (response.status === 401) setNotice(monitorFailure("refresh", 401));
        if (!response.ok) throw new Error();
        const { worker } = await response.json();
        setHealth(worker);
        const limit = worker?.status === "RUNNING" ? 120_000 : Number(worker?.intervalMs ?? 1800000) + 120_000;
        setHealthUnavailable(Boolean(worker) && !(Date.now() - Date.parse(worker.lastSeenAt) <= limit));
      } catch { if (!controller.signal.aborted) setHealthUnavailable(true); }
    };
    void poll();
    const timer = setInterval(poll, 30_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [apiBase]);

  function validPeriod() {
    if (dateFrom && dateTo && dateFrom <= dateTo) return true;
    setNotice(monitorFailure("refresh", 400));
    return false;
  }

  function refresh() {
    if (!validPeriod()) return;
    startTransition(async () => {
      try {
        const response = await fetch(`${apiBase}/api/logs?from=${dateFrom}&to=${dateTo}`, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
        if (!response.ok) { setNotice(monitorFailure("refresh", response.status)); return; }
        const data = await response.json();
        if (!Array.isArray(data?.events)) throw new Error();
        setEvents(data.events);
        setUnavailable(false);
        setPage(1);
        setNotice("Dados atualizados agora.");
      } catch { setNotice(monitorFailure("refresh")); }
    });
  }

  function reprocess(event: LogEvent) {
    startTransition(async () => {
      try {
        const response = await fetch(`${apiBase}/api/reprocess`, {
          method: "POST", signal: AbortSignal.timeout(30_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ correlationId: event.correlationId, entity: event.entity,
            reference: event.entity === "ROUTE" ? event.reference.route ?? referenceOf(event) : referenceOf(event),
            ...(event.direction === "WAYDATA_TO_CIGAM" && event.reference.route ? { routeCode: event.reference.route } : {}),
            ...(event.reference.invoice ? { invoiceId: event.reference.invoice } : {}),
          }),
        });
        setNotice(response.status === 202 ? `Reprocessamento de ${referenceOf(event)} incluído na fila. Acompanhe o resultado nos eventos.`
          : monitorFailure("reprocess", response.status));
      } catch { setNotice(monitorFailure("reprocess")); }
    });
  }

  function exportLogs() {
    if (!validPeriod()) return;
    window.location.assign(`${apiBase}/api/export?from=${dateFrom}&to=${dateTo}`);
  }

  function logout() {
    void fetch(`${apiBase}/api/auth/logout`, { method: "POST" }).finally(() => window.location.assign(`${apiBase}/login`));
  }

  const pendingRoutes = typeof health?.pendingReceiptRoutes === "number" ? health.pendingReceiptRoutes : null;
  const workerSeen = typeof health?.lastSeenAt === "string" ? formatTime(health.lastSeenAt) : "sem sinal";
  const labels: Record<string, string> = { IDLE: "em espera", DISCOVERY: "consultando", SENDING: "enviando", REPROCESS: "reprocessando", SCANNING: "consultando", PROCESSING: "processando" };
  const stage = healthUnavailable ? "Sinal atrasado ou indisponível" : health?.shipmentStage
    ? `Cargas ${labels[String(health.shipmentStage)] ?? "—"} · Canhotos ${labels[String(health.receiptStage)] ?? "—"}`
    : "Etapas indisponíveis";
  const syncMode = health?.syncMode === "READ_ONLY" ? "Somente leitura" : health?.syncMode === "WRITE" ? "Escrita ativa" : "Desativado";

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand-mark"><Waypoints size={23} strokeWidth={2.4} /></div>
        <div className="brand-copy">
          <span className="eyebrow">OPERAÇÃO LOGÍSTICA</span>
          <h1>CIGAM <span>×</span> WayData</h1>
        </div>
        <div className="worker-state">
          {health && !healthUnavailable ? <span className="pulse" /> : <AlertTriangle size={16} />}
          <div><strong>Worker {healthUnavailable ? "sem sinal" : health ? "conectado" : "aguardando"}</strong><small>{syncMode} · último sinal: {workerSeen}</small></div>
        </div>
        <button className="logout-button" onClick={logout} title="Sair do monitor"><LogOut size={15} />Sair</button>
      </header>

      <section className="hero">
        <div>
          <span className="section-tag"><Activity size={14} /> Monitor de integração</span>
          <h2>Controle cada envio.<br /><em>Resolva o que importa.</em></h2>
          <p>Rastreabilidade operacional entre o ERP e a execução de entregas.</p>
        </div>
        <div className="hero-orbit" aria-hidden="true"><ServerCog /><span /><ArrowUpRight /></div>
      </section>

      <section className="filter-panel">
        <div className="panel-title"><Filter size={16} /><strong>Filtros operacionais</strong><span>{filtered.length} ocorrências</span></div>
        <div className="filter-grid">
          <label>Data inicial<input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} /></label>
          <label>Data final<input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} /></label>
          <label>Status<select value={status} onChange={(event) => setStatus(event.target.value)}><option value="ALL">Todos</option>{Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>Entidade<select value={entity} onChange={(event) => setEntity(event.target.value)}><option value="ALL">Todas</option>{Object.entries(entityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>Operação<select value={operation} onChange={(event) => setOperation(event.target.value)}><option value="ALL">Todas</option>{Object.entries(operationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="search-field">Referência<Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Rota, pedido, NF ou cliente" /></label>
          <button className="primary-button" onClick={refresh} disabled={isPending}><RefreshCw size={16} className={isPending ? "spin" : ""} />Atualizar</button>
          <button className="secondary-button" onClick={exportLogs}><Download size={16} />Exportar</button>
        </div>
      </section>

      <section className="metrics">
        <article className="metric metric-success"><span><CheckCircle2 /></span><div><small>ROTAS SINCRONIZADAS</small><strong>{metrics.success.toLocaleString("pt-BR")}</strong><p>Rotas distintas no período</p></div></article>
        <article className="metric metric-error"><span><AlertTriangle /></span><div><small>ERROS</small><strong>{metrics.errors.toLocaleString("pt-BR")}</strong><p>Precisam de atenção</p></div></article>
        <article className="metric metric-pending"><span><Clock3 /></span><div><small>ROTAS PENDENTES</small><strong>{pendingRoutes?.toLocaleString("pt-BR") ?? "—"}</strong><p>{pendingRoutes == null ? "Fila de canhotos indisponível" : "Fila de canhotos no último sinal"}</p></div></article>
        <article className="metric metric-sync"><span><RefreshCw /></span><div><small>ÚLTIMO SINAL</small><strong className="metric-time">{workerSeen}</strong><p>{stage}</p></div></article>
      </section>

      {notice && !selected && <button aria-live="polite" className="notice" onClick={() => setNotice(null)}>{notice}<span>×</span></button>}

      <section className="log-panel">
        <div className="log-heading"><div><span className="live-dot" />Fluxo de integração</div><small>Eventos mais recentes primeiro</small></div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Data / hora</th><th>Operação</th><th>Tipo</th><th>Referência</th><th>Tent.</th><th>Status</th><th>Mensagem</th><th>Ação</th></tr></thead>
            <tbody>
              {visibleEvents.map((event) => (
                <tr key={event.id}>
                  <td className="mono">{formatTime(event.timestamp)}</td>
                  <td><span className="method">{event.request?.method ?? operationLabels[event.operation]}</span><small className="endpoint">{event.request?.endpoint ?? event.direction}</small></td>
                  <td>{entityLabels[event.entity]}</td>
                  <td className="reference">{referenceOf(event)}</td>
                  <td className="mono">{String(event.attempt).padStart(2, "0")}</td>
                  <td><span className={`status status-${event.status.toLowerCase()}`}>{statusLabels[event.status]}</span></td>
                  <td className="message">
                    {event.httpStatus && <strong>HTTP {event.httpStatus} · </strong>}{event.message}
                    {event.guidance && <small className="guidance">{event.guidance}</small>}
                  </td>
                  <td><div className="row-actions">
                    <button className="reprocess" onClick={() => { setNotice(null); setSelected(event); }}><Eye size={14} />Detalhes</button>
                    {canReprocess(event) && <button className="reprocess" onClick={() => reprocess(event)} disabled={isPending || isReadOnly}
                      title={isReadOnly ? "O serviço está com a escrita desativada" : undefined}><RotateCcw size={14} />Reprocessar</button>}
                  </div></td>
                </tr>
              ))}
              {filtered.length === 0 && <tr><td colSpan={8}><div className="empty">
                {unavailable ? <><AlertTriangle /><strong>Não foi possível ler os eventos</strong><span>Confira o diretório de dados e as permissões do serviço. Depois clique em Atualizar.</span></>
                  : <><Waypoints /><strong>Nenhum evento encontrado</strong><span>Confira as datas e os filtros. Clique em Atualizar para consultar o período.</span></>}
              </div></td></tr>}
            </tbody>
          </table>
        </div>
        <footer className="table-footer"><span>Total: <strong>{filtered.length}</strong></span><span>Rotas sincronizadas: <strong>{metrics.success}</strong></span><span>Erro: <strong>{metrics.errors}</strong></span><span>Eventos pendentes: <strong>{metrics.pending}</strong></span><div className="pagination"><button onClick={() => setPage((value) => Math.max(1, value - 1))} disabled={page === 1}>Anterior</button><span>Página <strong>{page}</strong> de <strong>{pageCount}</strong></span><button onClick={() => setPage((value) => Math.min(pageCount, value + 1))} disabled={page === pageCount}>Próxima</button></div></footer>
      </section>
      {selected && <aside className="detail-drawer" aria-label="Detalhes do evento">
        <header>
          <div><small>EVENTO DE INTEGRAÇÃO</small><strong>{referenceOf(selected)}</strong></div>
          <button aria-label="Fechar detalhes" onClick={() => setSelected(null)}><X /></button>
        </header>
        <dl>
          <div className="detail-message"><dt>{selected.status === "ERROR" ? "O que aconteceu" : "Mensagem"}</dt><dd>{selected.message}</dd></div>
          {selected.guidance && <div className="detail-message guidance"><dt>Próximo passo</dt><dd>{selected.guidance}</dd></div>}
          {selected.reference.route && <div><dt>{selected.direction === "WAYDATA_TO_CIGAM" ? "Rota" : "Remessa"}</dt><dd>{selected.reference.route}</dd></div>}
          {selected.externalCode && <div><dt>Código WayData</dt><dd>{selected.externalCode}</dd></div>}
          {selected.reference.invoice && <div><dt>Nota fiscal</dt><dd>{selected.reference.invoice}</dd></div>}
          {selected.reference.client && <div><dt>Cliente</dt><dd>{selected.reference.client}</dd></div>}
          {selected.reference.order && <div><dt>Pedido</dt><dd>{selected.reference.order}</dd></div>}
          <div><dt>Data e hora</dt><dd>{formatTime(selected.timestamp)}</dd></div>
          <div><dt>Direção</dt><dd>{selected.direction}</dd></div>
          <div><dt>Entidade</dt><dd>{entityLabels[selected.entity]}</dd></div>
          <div><dt>Operação</dt><dd>{operationLabels[selected.operation]}</dd></div>
          <div><dt>Tentativa</dt><dd>{selected.attempt}</dd></div>
          <div><dt>Status HTTP</dt><dd>{selected.httpStatus ?? "—"}</dd></div>
          <div><dt>Duração</dt><dd>{selected.durationMs != null ? `${selected.durationMs} ms` : "—"}</dd></div>
          <div><dt>Correlação</dt><dd>{selected.correlationId}</dd></div>
          <div><dt>Evento</dt><dd>{selected.id}</dd></div>
          {selected.requestPayload != null && <div className="detail-payload"><dt>Dados da tentativa</dt><dd><pre>{JSON.stringify(selected.requestPayload, null, 2)}</pre></dd></div>}
        </dl>
        {notice && <button aria-live="polite" className="notice" onClick={() => setNotice(null)}>{notice}<span>×</span></button>}
        {canReprocess(selected) && <footer><button className="primary-button" disabled={isReadOnly || isPending} onClick={() => reprocess(selected)}>
          <RotateCcw size={15} />{isReadOnly ? "Escrita desativada" : "Reprocessar evento"}
        </button></footer>}
      </aside>}
    </main>
  );
}
