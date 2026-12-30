import { cleanErrorText, explainFailure, sanitizeValue, type LogEvent } from "@cigam-waydata/shared";

export function forMonitor(event: LogEvent): LogEvent {
  // Signed URLs can be part of a legacy receipt key. The queue resolves
  // receipts by route and invoice. Keep the worker's original file intact.
  const safe = { ...event, correlationId: cleanErrorText(event.correlationId) };
  if (event.status !== "ERROR") return safe;
  const { message, guidance } = event.guidance ? event : explainFailure(event);
  return { ...safe, message: String(sanitizeValue(cleanErrorText(message))),
    guidance: String(sanitizeValue(cleanErrorText(guidance ?? ""))).slice(0, 600) };
}
