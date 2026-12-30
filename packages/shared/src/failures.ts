import type { LogEvent } from "./schemas";

type Failure = Pick<LogEvent, "message" | "httpStatus" | "errorCode" | "guidance" | "direction" | "entity" | "externalCode">;

// Old logs predate the split between sending a route and recording its invoice note.
// Never infer that a shipment failed solely from an attachment rejection.
export function explainFailure(event: Failure) {
  const attachment = /anexos?\s+n[aã]o\s+(?:pode|podem)\s+(?:ser|estar)\s+em\s+branco/i.test(event.message);
  const message = attachment
    ? event.message.replace(/(?:CIGAM não confirmou a gravação do acompanhamento:\s*)?(?:ERRO:\s*)?Anexos?\s+n[aã]o\s+(?:pode|podem)\s+(?:ser|estar)\s+em\s+branco\.?/i,
      "O CIGAM recusou o acompanhamento da nota porque faltou o anexo.")
    : event.message;

  let action = event.guidance;
  if (!action && attachment) {
    action = event.direction === "CIGAM_TO_WAYDATA"
      ? "A rota pode já existir na WayData. Confira o código de roteirização e o acompanhamento da nota antes de reenviar a carga."
      : "Verifique se a WayData disponibilizou o link do canhoto para esta nota. Confira o acompanhamento no CIGAM antes de reprocessar.";
  }
  if (!action && event.entity === "ROUTE" && event.externalCode && event.direction === "CIGAM_TO_WAYDATA") {
    action = "Confira o vínculo e a situação da carga no CIGAM. Não crie outra rota sem verificar o código na WayData.";
  }
  let cause = "";
  if (event.httpStatus === 401) cause = "Confira se a credencial da integração está válida.";
  else if (event.httpStatus === 403) cause = "Confira se a conta de integração tem permissão para esta operação.";
  else if (event.httpStatus === 429) cause = "Aguarde a liberação do limite de requisições da API.";
  else if (event.httpStatus === 409) cause = "Confira se já existe um registro com a mesma referência no destino.";
  else if (event.errorCode === "VALIDATION" && !attachment) cause = "Corrija os campos indicados no cadastro de origem.";
  else if (event.errorCode === "SERVER") cause = "Confira se o serviço voltou a responder.";
  return { message, guidance: [cause, action].filter(Boolean).join(" ") ||
    "Consulte os eventos da mesma referência e confira o último registro confirmado antes de repetir a operação." };
}

// Error messages can contain echoed request data, including signed receipt URLs.
export function cleanErrorText(message: string): string {
  return message
    .replace(/https?:\/\/[^\s<>"']+/gi, url => url.split(/[?#]/)[0]!.replace(/(https?:\/\/)[^/]*@/i, "$1"))
    .replace(/["']?\b(authorization|api[-_]?key|[a-z_]*token|password|senha|secret|cookie)["']?\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=<REDACTED>")
    .replace(/\s+/g, " ").trim();
}
