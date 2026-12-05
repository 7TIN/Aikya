import { getDatabase } from "../src/db/client.ts";
import { customers } from "../src/db/schema.ts";
import { collectDatabaseStats } from "../src/db/stats.ts";

/**
 * Vercel Function backing `/api/*`.
 *
 * Only the endpoints that work without the Neon CLI are implemented here:
 * health, stats, customers, and echo. The rest of the local server's surface
 * (`/api/branches`, `/api/previews`, `/api/events`, `/api/cost`, `/api/quotas`,
 * `/api/watch`, `/api/branches/prune`, `/api/branches/report`) shells out to the
 * `neon` CLI and reads a local JSONL event log, neither of which exists in a
 * serverless function. They answer 503 with an explanation instead of failing
 * obscurely.
 */

interface VercelRequestLike {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

interface VercelResponseLike {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: Uint8Array): void;
}

const LOCAL_ONLY =
  "This endpoint reads Neon branches through the Neon CLI and a local event log, " +
  "so it is only available from the Bun server (`bun run dev`). " +
  "Health, stats, customers, and echo work on this deployment.";

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function health(): Promise<Response> {
  const startedAt = performance.now();
  try {
    const { client } = getDatabase();
    const rows = (await client.unsafe(
      `select current_database() as database, version() as version`,
    )) as unknown as Array<{ database: string; version: string }>;

    const info = rows[0];
    return json({
      status: "ok",
      database: info?.database ?? "unknown",
      server: info?.version.split(",")[0] ?? "unknown",
      branch: process.env.NEON_BRANCH ?? null,
      latencyMs: Math.round(performance.now() - startedAt),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return json(
      {
        status: "error",
        error: errorMessage(error),
        latencyMs: Math.round(performance.now() - startedAt),
      },
      503,
    );
  }
}

async function stats(): Promise<Response> {
  try {
    const { client } = getDatabase();
    return json(await collectDatabaseStats(client));
  } catch (error) {
    return json({ error: errorMessage(error) }, 503);
  }
}

async function listCustomers(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const limit = Math.min(
      Math.max(Number(url.searchParams.get("limit") ?? 20), 1),
      100,
    );
    const offset = Math.max(Number(url.searchParams.get("offset") ?? 0), 0);
    const { db } = getDatabase();
    const rows = await db.select().from(customers).limit(limit).offset(offset);
    return json({ limit, offset, count: rows.length, data: rows });
  } catch (error) {
    return json({ error: errorMessage(error) }, 503);
  }
}

async function route(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();

  if (pathname === "/api" || pathname === "/api/") {
    return json({
      name: "db-branch",
      endpoints: ["/api/health", "/api/stats", "/api/customers", "/api/echo"],
      localOnly: [
        "/api/branches",
        "/api/previews",
        "/api/events",
        "/api/cost",
        "/api/quotas",
        "/api/watch",
        "/api/branches/prune",
        "/api/branches/report",
      ],
    });
  }

  if (pathname === "/api/health" && method === "GET") return health();
  if (pathname === "/api/stats" && method === "GET") return stats();
  if (pathname === "/api/customers" && method === "GET") return listCustomers(request);

  if (pathname === "/api/echo" && method === "POST") {
    return json({ received: await request.text() });
  }

  return json({ error: "Not available on this deployment", detail: LOCAL_ONLY, pathname }, 503);
}

function headersToObject(headers: Record<string, string | string[] | undefined>): Headers {
  const result = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    result.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  return result;
}

async function readBody(request: VercelRequestLike): Promise<Uint8Array | undefined> {
  if (typeof request.on !== "function") return undefined;

  const chunks: Uint8Array[] = [];
  await new Promise<void>((resolve, reject) => {
    request.on?.("data", (chunk: unknown) => {
      if (chunk instanceof Uint8Array) chunks.push(chunk);
      else if (typeof chunk === "string") chunks.push(new TextEncoder().encode(chunk));
    });
    request.on?.("end", () => resolve());
    request.on?.("error", (error: unknown) => reject(error));
  });

  if (chunks.length === 0) return undefined;

  const total = chunks.reduce((size, chunk) => size + chunk.byteLength, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function handleNode(request: VercelRequestLike, response: VercelResponseLike): Promise<void> {
  const host = request.headers.host;
  const url = new URL(request.url ?? "/", `https://${Array.isArray(host) ? host[0] : host ?? "localhost"}`);
  const method = (request.method ?? "GET").toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request);

  const init: RequestInit = {
    method,
    headers: headersToObject(request.headers),
  };
  if (body) init.body = body as unknown as NonNullable<RequestInit["body"]>;

  const result = await route(new Request(url.toString(), init));

  response.statusCode = result.status;
  result.headers.forEach((value, key) => response.setHeader(key, value));
  response.end(new Uint8Array(await result.arrayBuffer()));
}

/**
 * Vercel calls the default export with Node-style `(req, res)`. Accepting a Web
 * `Request` as well keeps the same function usable under `vercel dev` and any
 * runtime that passes a standard request.
 */
export default async function handler(
  requestOrReq: unknown,
  response?: VercelResponseLike,
): Promise<Response | void> {
  if (requestOrReq instanceof Request) return route(requestOrReq);
  if (!response) throw new Error("Expected a Web Request or a Node-style response");
  await handleNode(requestOrReq as VercelRequestLike, response);
}
