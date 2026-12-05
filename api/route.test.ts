import { describe, expect, test } from "bun:test";
import handler from "./[[...path]].ts";

function call(path: string, init?: RequestInit): Promise<Response> {
  return handler(new Request(`https://example.test${path}`, init)) as Promise<Response>;
}

describe("Vercel API dispatcher", () => {
  test("lists the endpoints available on the deployment", async () => {
    const response = await call("/api");
    const body = (await response.json()) as { endpoints: string[]; localOnly: string[] };

    expect(response.status).toBe(200);
    expect(body.endpoints).toContain("/api/health");
    expect(body.localOnly).toContain("/api/branches");
  });

  test("explains why CLI-backed endpoints are unavailable", async () => {
    const response = await call("/api/branches");
    const body = (await response.json()) as { error: string; detail: string };

    expect(response.status).toBe(503);
    expect(body.error).toBe("Not available on this deployment");
    expect(body.detail).toContain("Neon CLI");
  });

  test("echoes a POST body", async () => {
    const response = await call("/api/echo", { method: "POST", body: "hello" });
    const body = (await response.json()) as { received: string };

    expect(response.status).toBe(200);
    expect(body.received).toBe("hello");
  });
});
