import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyHttpError, HttpClient, HttpError } from "./index";

afterEach(() => vi.unstubAllGlobals());

describe("HttpClient", () => {
  it("distingue credenciais, permissão, validação e tempo de espera sem exibir a URL assinada", () => {
    const url = "https://user:secret@waydata.test/rota?key=hidden";
    const classify = (status: number) => classifyHttpError(new HttpError("erro", status, "<html>secret</html>", url));
    expect(classify(401).message).toContain("credencial");
    expect(classify(403).message).toContain("negou acesso");
    expect(classify(422)).toMatchObject({ kind: "VALIDATION", retryable: false });
    for (const status of [400, 401, 403, 404, 422, 500]) expect(classify(status).message).not.toMatch(/secret|hidden/);
    expect(classifyHttpError(new Error(`Timeout ao acessar ${url}`)).message).toMatch(/tempo de espera/);
    expect(classifyHttpError(new Error("fetch failed", { cause: { code: "ENOTFOUND" } })).message).toContain("DNS");
  });

  it("explica o campo inválido sem repetir o conteúdo rejeitado", () => {
    const error = Object.assign(new Error("valor sensível"), { issues: [{ code: "too_small", minimum: 1, path: ["cliente", "nome"] }] });
    expect(classifyHttpError(error)).toMatchObject({ kind: "VALIDATION", message: "cliente.nome é obrigatório" });
  });

  it("retries transient GET failures", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient({ baseUrl: "https://example.test", maxRetries: 1 });
    await expect(client.request("/health")).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries transient POST failures when retry is requested", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient({ baseUrl: "https://example.test", maxRetries: 1 });
    await expect(client.request("/Cargas_Buscar", { method: "POST", retry: true, body: "{}" })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry authentication failures", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("denied", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient({ baseUrl: "https://example.test", maxRetries: 3 });
    await expect(client.request("/health")).rejects.toBeInstanceOf(HttpError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry validation or conflict responses", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "payload inválido" }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "duplicado" }), { status: 409 }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient({ baseUrl: "https://example.test", maxRetries: 3 });
    await expect(client.request("/rota")).rejects.toMatchObject({ status: 400 });
    await expect(client.request("/rota")).rejects.toMatchObject({ status: 409 });
    await expect(client.request("/rota")).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("classifies 400, 404, 409 and 500 explicitly", () => {
    expect(classifyHttpError(new HttpError("HTTP 400", 400, { message: "campo obrigatório" }, "/rota"))).toMatchObject({ kind: "VALIDATION", retryable: false, httpStatus: 400 });
    expect(classifyHttpError(new HttpError("HTTP 404", 404, null, "/pedido"))).toMatchObject({ kind: "NOT_FOUND", retryable: false, httpStatus: 404 });
    expect(classifyHttpError(new HttpError("HTTP 409", 409, { message: "já existe" }, "/rota"))).toMatchObject({ kind: "CONFLICT", retryable: false, httpStatus: 409 });
    expect(classifyHttpError(new HttpError("HTTP 500", 500, null, "/rota"))).toMatchObject({
      kind: "SERVER",
      retryable: true,
      httpStatus: 500,
      message: "Falha temporária HTTP 500 em /rota",
    });
    expect(classifyHttpError(new HttpError("HTTP 405", 405, null, "https://wayds.net/integraway/api/v1/Roteirizacao/integracao"))).toMatchObject({
      kind: "UNKNOWN",
      retryable: false,
      httpStatus: 405,
      message: "HTTP 405 em https://wayds.net/integraway/api/v1/Roteirizacao/integracao",
    });
  });
});
