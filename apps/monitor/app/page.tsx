import path from "node:path";
import { JsonlStore } from "@cigam-waydata/file-logger";
import { redirect } from "next/navigation";
import { hasMonitorSession, isMonitorLoginEnabled } from "./auth";
import { Dashboard } from "./dashboard";
import { forMonitor } from "./for-monitor";

export const dynamic = "force-dynamic";

function dateKey(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: process.env.TZ ?? "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export default async function Home() {
  if (isMonitorLoginEnabled() && !await hasMonitorSession()) redirect("/login");
  const store = new JsonlStore(path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIRECTORY ?? "../../data"));
  const today = dateKey(new Date());
  const [events, health] = await Promise.all([store.readLogs(today, today).catch(() => null), store.readHealth()]);
  return <Dashboard initialEvents={events?.map(forMonitor) ?? []} logsUnavailable={events === null} initialHealth={health} today={today} />;
}
