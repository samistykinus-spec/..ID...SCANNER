import type { IncomingMessage, ServerResponse } from "node:http";
import { createAppServer, readConfig } from "../server.ts";

interface VercelRequest extends IncomingMessage {
  body?: unknown;
}

const app = createAppServer(readConfig());

export default async function handler(request: VercelRequest, response: ServerResponse): Promise<void> {
  const incomingUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const route = incomingUrl.searchParams.get("path");
  request.url = route && /^[a-z0-9/_-]+$/iu.test(route) ? `/api/${route}` : "/invalid-api-route";
  await app.handleRequest(request, response, false);
}
