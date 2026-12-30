import { appendFile, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { logEventSchema, reprocessRequestSchema, sanitizeValue, type LogEvent, type ReprocessRequest } from "@cigam-waydata/shared";

let dateFormatter: { zone: string; formatter: Intl.DateTimeFormat };
function localDateKey(date: Date): string {
  const zone = process.env.TZ ?? "America/Sao_Paulo";
  if (dateFormatter?.zone !== zone) {
    dateFormatter = { zone, formatter: new Intl.DateTimeFormat("en-CA", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    }) };
  }
  return dateFormatter.formatter.format(date);
}

export class JsonlStore {
  private writeChain = Promise.resolve();

  private routeWrites = Promise.resolve();
  private healthWrites = Promise.resolve();
  private index?: { day: string; ids: Set<string>; ready: Promise<void> };

  constructor(private readonly dataDirectory: string) {}

  private async append(directory: string, prefix: string, value: unknown): Promise<void> {
    const dir = path.resolve(/* turbopackIgnore: true */ this.dataDirectory, directory);
    await mkdir(dir, { recursive: true });
    const filename = path.join(dir, `${prefix}-${localDateKey(new Date())}.jsonl`);
    const line = `${JSON.stringify(sanitizeValue(value))}\n`;
    const write = this.writeChain.then(() => appendFile(filename, line, { encoding: "utf8", mode: 0o640 }));
    this.writeChain = write.catch(() => undefined);
    await write;
  }

  async writeLog(event: LogEvent): Promise<void> {
    const parsed = logEventSchema.parse(event);
    await this.append("logs", "integration", parsed);
    if (parsed.status === "SUCCESS") this.index?.ids.add(parsed.correlationId);
  }

  async requestReprocess(request: ReprocessRequest): Promise<void> {
    await this.append("reprocess", "queue", reprocessRequestSchema.parse(request));
  }

  async readReprocessRequests(): Promise<ReprocessRequest[]> {
    const dir = path.resolve(this.dataDirectory, "reprocess");
    let files: string[];
    try { files = (await readdir(dir)).filter((file) => file.startsWith("queue-") && file.endsWith(".jsonl")).sort(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const latest = new Map<string, ReprocessRequest>();
    for (const file of files) {
      for (const line of (await readFile(path.join(dir, file), "utf8")).split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = reprocessRequestSchema.safeParse(JSON.parse(line));
          if (parsed.success) latest.set(parsed.data.id, parsed.data);
        } catch { /* tolerate an incomplete final line */ }
      }
    }
    return [...latest.values()].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  }

  async updateReprocess(request: ReprocessRequest): Promise<void> {
    await this.requestReprocess(request);
  }

  heartbeat(payload: Record<string, unknown>): Promise<void> {
    const write = this.healthWrites.then(() => this.writeHealth(payload));
    this.healthWrites = write.catch(() => undefined);
    return write;
  }

  private async writeHealth(payload: Record<string, unknown>): Promise<void> {
    const dir = path.resolve(this.dataDirectory, "runtime");
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, "worker-health.json");
    const temp = `${target}.${process.pid}.tmp`;
    const handle = await open(temp, "w", 0o640);
    try {
      await handle.writeFile(JSON.stringify(sanitizeValue(payload), null, 2));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  }

  async readHealth(): Promise<Record<string, unknown> | null> {
    try {
      return JSON.parse(await readFile(path.resolve(this.dataDirectory, "runtime", "worker-health.json"), "utf8"));
    } catch {
      return null;
    }
  }

  async readPendingReceiptRoutes(): Promise<string[]> {
    try {
      const value: unknown = JSON.parse(await readFile(path.resolve(this.dataDirectory, "runtime", "pending-receipt-routes.json"), "utf8"));
      if (!Array.isArray(value) || value.some((code) => typeof code !== "string" || !/^\d+$/.test(code))) {
        throw new Error("Arquivo de rotas com canhotos pendentes inválido");
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async writePendingReceiptRoutes(codes: string[]): Promise<void> {
    const dir = path.resolve(this.dataDirectory, "runtime");
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, "pending-receipt-routes.json");
    const temp = `${target}.${process.pid}.tmp`;
    const handle = await open(temp, "w", 0o640);
    try {
      await handle.writeFile(JSON.stringify([...new Set(codes)]));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  }

  private routeMapPath(): string {
    return path.resolve(this.dataDirectory, "runtime", "route-map.json");
  }

  async readRouteMap(): Promise<Record<string, number>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.routeMapPath(), "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
          || Object.values(parsed).some(value => !Number.isSafeInteger(value) || Number(value) <= 0)) {
        throw new Error("Mapa de roteirizações inválido. Criação suspensa para evitar duplicidade.");
      }
      return parsed as Record<string, number>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async getRouteExternalCode(key: string): Promise<number | undefined> {
    await this.routeWrites;
    return (await this.readRouteMap())[key];
  }

  setRouteExternalCode(key: string, code: number): Promise<void> {
    const write = this.routeWrites.then(() => this.saveRouteCode(key, code));
    this.routeWrites = write.catch(() => undefined);
    return write;
  }

  private async saveRouteCode(key: string, code: number): Promise<void> {
    if (!Number.isSafeInteger(code) || code <= 0) throw new Error("Código de roteirização inválido");
    const current = await this.readRouteMap();
    current[key] = code;
    const dir = path.resolve(this.dataDirectory, "runtime");
    await mkdir(dir, { recursive: true });
    const target = this.routeMapPath();
    const temp = `${target}.${process.pid}.tmp`;
    const handle = await open(temp, "w", 0o640);
    try {
      await handle.writeFile(JSON.stringify(current));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  }

  async readLogs(dateFrom: string, dateTo: string, correlations?: ReadonlySet<string>): Promise<LogEvent[]> {
    const dir = path.resolve(this.dataDirectory, "logs");
    let files: string[];
    try {
      files = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const selected = files
      .filter((file) => file.startsWith("integration-") && file.endsWith(".jsonl"))
      .filter((file) => {
        const key = file.slice("integration-".length, -".jsonl".length);
        return key >= dateFrom && key <= dateTo;
      })
      .sort();
    const events: LogEvent[] = [];
    for (const file of selected) {
      const content = await readFile(path.join(dir, file), "utf8");
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          if (correlations && !correlations.has(event?.correlationId)) continue;
          const parsed = logEventSchema.safeParse(event);
          if (parsed.success) events.push(parsed.data);
        } catch { /* tolerate a truncated line after interruption */ }
      }
    }
    return events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  // The worker is the sole writer of integration logs. Build once per local
  // day, one file at a time, without retaining payloads or sorting the history.
  private async successfulIds(): Promise<Set<string>> {
    const day = localDateKey(new Date());
    if (this.index?.day !== day) {
      const ids = new Set<string>();
      const ready = this.loadSuccessfulIds(day, ids);
      this.index = { day, ids, ready };
    }
    const current = this.index;
    try {
      await current.ready;
      return current.ids;
    } catch (error) {
      if (this.index === current) delete this.index;
      throw error;
    }
  }

  private async loadSuccessfulIds(day: string, ids: Set<string>): Promise<void> {
    const dir = path.resolve(this.dataDirectory, "logs");
    const from = localDateKey(new Date(Date.now() - 365 * 86_400_000));
    let files: string[];
    try { files = await readdir(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const file of files) {
      const key = /^integration-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)?.[1];
      if (!key || key < from || key > day) continue;
      for (const line of (await readFile(path.join(dir, file), "utf8")).split("\n")) {
        if (!line.trim()) continue;
        try {
          const event = logEventSchema.safeParse(JSON.parse(line));
          if (event.success && event.data.status === "SUCCESS") ids.add(event.data.correlationId);
        } catch { /* same truncated-line policy as readLogs */ }
      }
    }
  }

  async hasSuccessfulCorrelation(correlationId: string): Promise<boolean> {
    return (await this.successfulIds()).has(correlationId);
  }

  async successfulCorrelationIds(prefix: string): Promise<Set<string>> {
    return new Set([...(await this.successfulIds())].filter(id => id.startsWith(prefix)));
  }

  async purgeExpired(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const cutoff = localDateKey(new Date(Date.now() - retentionDays * 86_400_000));
    let removed = 0;
    for (const directory of ["logs", "reprocess", "tmp/receipts"] as const) {
      const dir = path.resolve(/* turbopackIgnore: true */ this.dataDirectory, directory);
      let files: string[];
      try { files = await readdir(/* turbopackIgnore: true */ dir); }
      catch { continue; }
      for (const file of files) {
        const match = file.match(/(\d{4}-\d{2}-\d{2})/);
        const day = match?.[1];
        const stale = day ? day < cutoff : directory.startsWith("tmp/");
        if (!stale) continue;
        try {
          await unlink(path.join(/* turbopackIgnore: true */ dir, file));
          if (directory === "logs") delete this.index;
          removed += 1;
        } catch { /* ignore files already removed */ }
      }
    }
    return removed;
  }
}
