import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  detectWalkthroughRuntime,
  renderValidateCommand,
  resolveWalkthroughRuntime,
  WalkthroughContractError,
} from "./walkthrough.ts";

const roots: string[] = [];

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "aikya-walkthrough-"));
  roots.push(root);

  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }

  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("resolveWalkthroughRuntime — manifest tier", () => {
  test("reads every field and applies defaults", async () => {
    const root = await fixture({
      ".aikya/walkthrough.yml": [
        "version: 1",
        "command: bun run dev",
        "port: 4100",
        "appPort: 3100",
        "validateCommand: bun run validate {name} http://127.0.0.1:{port}",
        "setupCommand: bunx playwright install chromium",
        "seedEndpoint: api/dev/seed",
        "defaultSpec: create-ticket",
        "",
      ].join("\n"),
    });

    const runtime = await resolveWalkthroughRuntime(root);

    expect(runtime).not.toBeNull();
    expect(runtime?.source).toBe("manifest");
    expect(runtime?.manifestPath).toBe(".aikya/walkthrough.yml");
    expect(runtime?.command).toBe("bun run dev");
    expect(runtime?.port).toBe(4100);
    expect(runtime?.appPort).toBe(3100);
    expect(runtime?.healthPath).toBe("/__walkthrough/health");
    expect(runtime?.specsDir).toBe("walkthroughs");
    expect(runtime?.validateCommand).toBe(
      "bun run validate {name} http://127.0.0.1:{port}",
    );
    expect(runtime?.setupCommand).toBe("bunx playwright install chromium");
    expect(runtime?.seedEndpoint).toBe("/api/dev/seed");
    expect(runtime?.defaultSpec).toBe("create-ticket");
    expect(runtime?.enabled).toBe(true);
  });

  test("supports a JSON manifest", async () => {
    const root = await fixture({
      ".aikya/walkthrough.json": JSON.stringify({
        version: 1,
        command: "npm run dev",
        port: 4000,
        specsDir: "specs",
      }),
    });

    const runtime = await resolveWalkthroughRuntime(root);
    expect(runtime?.source).toBe("manifest");
    expect(runtime?.specsDir).toBe("specs");
  });

  test("warns about unknown keys but keeps the runtime", async () => {
    const root = await fixture({
      ".aikya/walkthrough.yml": [
        "version: 1",
        "command: bun run dev",
        "port: 4000",
        "unknownThing: true",
        "",
      ].join("\n"),
    });

    const runtime = await resolveWalkthroughRuntime(root);
    expect(runtime?.warnings).toEqual([
      'Unknown manifest key "unknownThing" was ignored.',
    ]);
  });

  test("honors enabled: false", async () => {
    const root = await fixture({
      ".aikya/walkthrough.yml": [
        "version: 1",
        "enabled: false",
        "command: bun run dev",
        "port: 4000",
        "",
      ].join("\n"),
    });

    const runtime = await resolveWalkthroughRuntime(root);
    expect(runtime?.enabled).toBe(false);
  });

  test("rejects an invalid port with the manifest path", async () => {
    const root = await fixture({
      ".aikya/walkthrough.yml": [
        "version: 1",
        "command: bun run dev",
        "port: 99999",
        "",
      ].join("\n"),
    });

    await expect(resolveWalkthroughRuntime(root)).rejects.toThrow(
      WalkthroughContractError,
    );
    await expect(resolveWalkthroughRuntime(root)).rejects.toThrow(
      ".aikya/walkthrough.yml: port must be an integer between 1 and 65535",
    );
  });

  test("rejects a spec name that is not URL-safe", async () => {
    const root = await fixture({
      ".aikya/walkthrough.yml": [
        "version: 1",
        "command: bun run dev",
        "port: 4000",
        "defaultSpec: ../secrets",
        "",
      ].join("\n"),
    });

    await expect(resolveWalkthroughRuntime(root)).rejects.toThrow(
      "defaultSpec must match",
    );
  });

  test("rejects specsDir traversal", async () => {
    const root = await fixture({
      ".aikya/walkthrough.yml": [
        "version: 1",
        "command: bun run dev",
        "port: 4000",
        "specsDir: specs/../../outside",
        "",
      ].join("\n"),
    });

    await expect(resolveWalkthroughRuntime(root)).rejects.toThrow(
      "specsDir must stay inside the repository",
    );
  });
});

describe("detectWalkthroughRuntime — reference layout", () => {
  test("detects the baseline runner, proxy, and specs", async () => {
    const root = await fixture({
      "package.json": JSON.stringify({
        scripts: { dev: "bun run scripts/dev.ts" },
      }),
      "proxy/src/server.ts": "// proxy",
      "runner/build.ts": "// runner",
      "walkthroughs/create-ticket.json": JSON.stringify({
        name: "create-ticket",
        steps: [],
      }),
    });

    const runtime = await detectWalkthroughRuntime(root);

    expect(runtime?.source).toBe("detected");
    expect(runtime?.manifestPath).toBeNull();
    expect(runtime?.command).toBe("bun run dev");
    expect(runtime?.port).toBe(4000);
    expect(runtime?.appPort).toBe(3000);
    expect(runtime?.validateCommand).toBe(
      "bun run validate {name} http://127.0.0.1:{port}",
    );
    expect(runtime?.warnings[0]).toContain("No .aikya/walkthrough.yml");
  });

  test("returns null when the layout is incomplete", async () => {
    const root = await fixture({
      "package.json": JSON.stringify({ scripts: { dev: "next dev" } }),
      "proxy/src/server.ts": "// proxy",
      "runner/build.ts": "// runner",
    });

    expect(await resolveWalkthroughRuntime(root)).toBeNull();
  });

  test("returns null for a plain package with no walkthrough runtime", async () => {
    const root = await fixture({
      "package.json": JSON.stringify({ scripts: { dev: "vite" } }),
    });

    expect(await resolveWalkthroughRuntime(root)).toBeNull();
  });
});

describe("renderValidateCommand", () => {
  const runtime = {
    version: 1 as const,
    source: "manifest" as const,
    root: "/repo",
    manifestPath: ".aikya/walkthrough.yml",
    enabled: true,
    command: "bun run dev",
    port: 4000,
    appPort: 3000,
    healthPath: "/__walkthrough/health",
    specsDir: "walkthroughs",
    validateCommand: "bun run validate {name} http://127.0.0.1:{port}",
    setupCommand: null,
    seedEndpoint: null,
    defaultSpec: null,
    warnings: [],
  };

  test("replaces both placeholders", () => {
    expect(renderValidateCommand(runtime, "create-ticket", 4100)).toBe(
      "bun run validate create-ticket http://127.0.0.1:4100",
    );
  });

  test("returns null when no validator is configured", () => {
    expect(
      renderValidateCommand({ ...runtime, validateCommand: null }, "x", 4000),
    ).toBeNull();
  });

  test("rejects an unsafe spec name", () => {
    expect(() => renderValidateCommand(runtime, "../secrets", 4000)).toThrow(
      "Invalid walkthrough name",
    );
  });
});
