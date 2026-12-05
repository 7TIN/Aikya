import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dashboardHtml } from "../src/dashboard.ts";

/**
 * Vercel build step.
 *
 * The dashboard is a single template string served by `Bun.serve` locally, so
 * the deployment cannot reuse `src/index.ts` (a long-lived Bun server). This
 * writes the same HTML to `public/index.html`, which Vercel serves as a static
 * asset at `/`. The `/api/*` routes come from `api/[[...path]].ts`.
 */
const output = join(process.cwd(), "public", "index.html");
await mkdir(dirname(output), { recursive: true });
await writeFile(output, dashboardHtml, "utf8");

console.log(`[build:vercel] wrote ${output} (${dashboardHtml.length} bytes)`);
