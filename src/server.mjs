import { createServer } from "node:http";
import { UsageService } from "./service.mjs";
import { listAccounts } from "./core/accounts.mjs";

export function startServer({ host = "127.0.0.1", port = 8765, service = new UsageService() } = {}) {
  const server = createServer(async (request, response) => {
    if (request.method !== "GET") {
      return sendJson(response, 405, { ok: false, error: "Método não permitido" });
    }

    const url = new URL(request.url || "/", `http://${host}:${port}`);
    const force = url.searchParams.get("refresh") === "1";
    const providerMatch = url.pathname.match(/^\/api\/usage\/(codex|claude)$/);

    try {
      if (url.pathname === "/health") {
        return sendJson(response, 200, { ok: true, service: "bandeja_limite" });
      }
      if (["/api/status", "/api/usage"].includes(url.pathname)) {
        return sendJson(response, 200, await service.get({ force }));
      }
      // Somente leitura, e sem token no corpo. Trocar de conta é ação da
      // bandeja ou da CLI — não de qualquer processo que alcance a porta local.
      if (url.pathname === "/api/accounts") {
        return sendJson(response, 200, { ok: true, ...(await listAccounts()) });
      }
      if (providerMatch) {
        const result = await service.get({ providerId: providerMatch[1], force: true });
        const provider = result.providers.find((item) => item.provider === providerMatch[1]);
        return sendJson(response, 200, { ...result, providers: undefined, ...provider });
      }
      return sendJson(response, 404, { ok: false, error: "Rota não encontrada" });
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: String(error).slice(0, 500) });
    }
  });

  server.listen(port, host, () => {
    console.log(`Bandeja Limite API: http://${host}:${port}`);
  });
  return server;
}

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body, (_, value) => (value === undefined ? undefined : value), 2));
}
