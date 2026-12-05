import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SandboxStepName } from "./sandbox.ts";
import { repoDirFromSource, runVercelSandbox, type SandboxClient } from "./vercel.ts";
import type { PreviewContract } from "./contract.ts";

const roots: string[] = [];

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "aikya-vercel-test-"));
  roots.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { PATH: process.env.PATH, Path: process.env.Path },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`,
    );
  }
  return proc.stdout.toString();
}

function tempContract(
  commands: Partial<Record<SandboxStepName, string>>,
): PreviewContract {
  return {
    version: 1,
    source: "manifest",
    root: "fixture",
    manifestPath: ".aikya/preview.yml",
    runtime: "bun",
    packageManager: "bun",
    install: commands.install ?? null,
    migrate: commands.migrate ?? null,
    seed: commands.seed ?? null,
    build: commands.build ?? null,
    test: commands.test ?? null,
    app: null,
    envRequired: ["DATABASE_URL"],
    migrationsDir: "drizzle",
    database: { required: true, provider: "neon" },
    warnings: [],
  };
}

interface FakeCall {
  params: Record<string, unknown>;
  commands: Array<{
    cmd: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
  }>;
}

interface FakeCommand {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function fakeFactory(options: {
  onCommand?: (
    command: FakeCommand,
    index: number,
  ) => { exitCode: number; stdout: string; stderr: string; durationMs?: number };
  createError?: Error;
}): { factory: (params: Record<string, unknown>) => Promise<SandboxClient>; calls: FakeCall } {
  const calls: FakeCall = { params: {}, commands: [] };

  return {
    calls,
    factory: async (params) => {
      if (options.createError) throw options.createError;
      calls.params = params;

      return {
        name: "aikya-test-sandbox",
        domain: (port: number) => `https://preview-${port}.example.test`,
        async runCommand(command) {
          calls.commands.push({
            cmd: command.cmd,
            args: command.args ?? [],
            cwd: command.cwd,
            env: command.env,
            timeoutMs: command.timeoutMs,
          });

          const index = calls.commands.length - 1;
          const result = options.onCommand?.(command, index) ?? {
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            durationMs: 12,
          };
          return {
            exitCode: result.exitCode,
            durationMs: result.durationMs ?? 12,
            stdout: async () => result.stdout,
            stderr: async () => result.stderr,
          };
        },
        async delete() {
          calls.params = { ...calls.params, deleted: true, deleteOrphanSnapshots: true };
        },
      };
    },
  };
}

afterEach(async () => {
  delete process.env.AIKYA_TEST_AMBIENT_SECRET;
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("repoDirFromSource", () => {
  test("derives the repository directory from HTTPS URLs", () => {
    expect(repoDirFromSource("https://github.com/owner/repo.git")).toBe("repo");
    expect(repoDirFromSource("https://github.com/owner/repo/")).toBe("repo");
    expect(repoDirFromSource("https://example.com/path/to/my-repo.git/")).toBe("my-repo");
  });
});

describe("runVercelSandbox", () => {
  test("denies a plain local directory before creating a sandbox", async () => {
    const root = await tempDir();
    const fixture = join(root, "plain");
    await mkdir(fixture);
    const { factory, calls } = fakeFactory({});

    const result = await runVercelSandbox({
      source: fixture,
      backend: "vercel",
      contract: tempContract({ test: "echo ok" }),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Commit it to a git remote");
    expect(calls.params).toEqual({});
    expect(calls.commands).toEqual([]);
  });

  test("uses a local git repo's public HTTPS origin and passes only explicit secrets", async () => {
    const root = await tempDir();
    const fixture = join(root, "repo");
    await mkdir(fixture);
    await writeFile(join(fixture, ".gitkeep"), "x");
    git(fixture, ["init", "--quiet"]);
    git(fixture, ["remote", "add", "origin", "https://github.com/example/repo.git"]);

    process.env.AIKYA_TEST_AMBIENT_SECRET = "must-not-pass";
    const { factory, calls } = fakeFactory({});

    const result = await runVercelSandbox(
      {
        source: fixture,
        backend: "vercel",
        ref: "0123456789abcdef0123456789abcdef01234567",
        contract: tempContract({
          migrate: "bun run migrate.ts",
          test: "bun run test.ts",
        }),
        env: { DATABASE_URL: "postgres://subject-branch" },
        steps: ["install", "migrate", "test"],
        stepTimeoutMs: 5_000,
      },
      { createSandbox: factory },
    );

    expect(result.ok).toBe(true);
    expect(calls.params).toMatchObject({
      source: {
        type: "git",
        url: "https://github.com/example/repo.git",
        revision: "0123456789abcdef0123456789abcdef01234567",
      },
      persistent: false,
      snapshotExpiration: 0,
      networkPolicy: "allow-all",
      deleted: true,
      deleteOrphanSnapshots: true,
    });
    expect(calls.commands.map((command) => command.cmd)).toEqual(["sh", "sh"]);
    expect(calls.commands[0]?.args).toEqual(["-c", "bun run migrate.ts"]);
    expect(calls.commands[0]?.cwd).toBe("repo");
    expect(calls.commands[0]?.env?.DATABASE_URL).toBe("postgres://subject-branch");
    expect(calls.commands[0]?.env?.AIKYA_TEST_AMBIENT_SECRET).toBeUndefined();
    expect(result.steps.map((step) => step.name)).toEqual([
      "install",
      "migrate",
      "test",
    ]);
    expect(result.steps[0]?.status).toBe("skipped");
    expect(result.steps[1]?.output).toContain("ok");
    expect(result.dir).toBeNull();
    expect(result.backend).toBe("vercel");
  });

  test("stops after a failed command and deletes the sandbox", async () => {
    const { factory, calls } = fakeFactory({
      onCommand: (_command, index) =>
        index === 0
          ? { exitCode: 1, stdout: "before failure", stderr: "boom" }
          : { exitCode: 0, stdout: "must-not-run", stderr: "" },
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ migrate: "bun run migrate.ts", test: "bun test" }),
        steps: ["migrate", "test"],
      },
      { createSandbox: factory },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("migrate");
    expect(result.steps.map((step) => step.status)).toEqual(["failed", "skipped"]);
    expect(result.steps[0]?.output).toContain("boom");
    expect(calls.commands).toHaveLength(1);
    expect(calls.params.deleted).toBe(true);
  });

  test("marks a command that reaches its timeout as timed out", async () => {
    const { factory } = fakeFactory({
      onCommand: () => ({
        exitCode: 137,
        stdout: "",
        stderr: "killed",
        durationMs: 1_000,
      }),
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ migrate: "sleep 60" }),
        steps: ["migrate"],
        stepTimeoutMs: 900,
      },
      { createSandbox: factory },
    );

    expect(result.steps[0]?.timedOut).toBe(true);
    expect(result.error).toContain("timed out");
  });

  test("honors a pre-aborted run without contacting Vercel", async () => {
    const controller = new AbortController();
    controller.abort();
    const { factory } = fakeFactory({});

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ test: "echo ok" }),
        signal: controller.signal,
      },
      { createSandbox: factory },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(result.steps).toEqual([]);
  });

  test("marks a run cancelled when the signal aborts during a command", async () => {
    const controller = new AbortController();
    const { factory } = fakeFactory({
      onCommand: () => {
        controller.abort();
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ test: "echo ok" }),
        signal: controller.signal,
      },
      { createSandbox: factory },
    );

    expect(result.ok).toBe(false);
    expect(result.steps.find((step) => step.name === "test")?.cancelled).toBe(true);
    expect(result.error).toContain("cancelled");
  });

  test("reports a Vercel creation failure instead of falling back locally", async () => {
    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ test: "echo ok" }),
      },
      { createSandbox: async () => {
        throw new Error("authentication failed");
      } },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("could not be created: authentication failed");
    expect(result.backend).toBe("vercel");
    expect(result.dir).toBeNull();
  });

  test("reviewer probes the app HTTP endpoints and read-only schema query without changing ok", async () => {
    const contract = tempContract({ test: "bun test" });
    contract.app = { command: "bun run dev", port: 3000 };
    const { factory, calls } = fakeFactory({
      onCommand: (command) => {
        if (command.args?.[1]?.includes("nohup")) {
          return { exitCode: 0, stdout: "4242", stderr: "" };
        }
        if (command.args?.[1]?.includes("information_schema")) {
          return { exitCode: 0, stdout: '[{"table_name":"customers"}]', stderr: "" };
        }
        if (command.args?.[1]?.includes("tail")) {
          return { exitCode: 0, stdout: "server listening", stderr: "" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract,
        steps: ["test"],
        env: { DATABASE_URL: "postgres://preview-branch" },
        review: { enabled: true, paths: ["/", "/health"], timeoutMs: 10_000 },
      },
      {
        createSandbox: factory,
        reviewFetch: (async () =>
          new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as unknown as typeof fetch,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.review?.ran).toBe(true);
    expect(result.review?.status).toBe("ok");
    expect(result.review?.appPort).toBe(3000);
    expect(result.review?.appUrl).toBe("https://preview-3000.example.test");
    expect(result.review?.findings.some((f) => f.kind === "http" && f.title === "GET /health" && f.status === "ok")).toBe(true);
    expect(result.review?.findings.some((f) => f.kind === "db" && f.status === "ok")).toBe(true);
    expect(calls.params.ports).toEqual([3000]);
  });

  test("reviewer HTTP failures are advisory and never fail the deterministic run", async () => {
    const contract = tempContract({ test: "bun test" });
    contract.app = { command: "bun run dev", port: 3000 };
    const { factory } = fakeFactory({});

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract,
        steps: ["test"],
        review: { enabled: true, paths: ["/"], timeoutMs: 5_000 },
      },
      {
        createSandbox: factory,
        reviewFetch: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.review?.status).toBe("failed");
    expect(result.review?.findings.some((f) => f.kind === "http" && f.status === "failed")).toBe(true);
  });

  test("reviewer is skipped when deterministic steps fail", async () => {
    const contract = tempContract({ test: "exit 1" });
    contract.app = { command: "bun run dev", port: 3000 };
    const { factory } = fakeFactory({
      onCommand: () => ({ exitCode: 1, stdout: "", stderr: "boom" }),
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract,
        steps: ["test"],
        review: { enabled: true },
      },
      { createSandbox: factory },
    );

    expect(result.ok).toBe(false);
    expect(result.review?.status).toBe("skipped");
    expect(result.review?.reason).toContain("deterministic steps failed");
  });

  test("serves the walkthrough proxy and keeps the sandbox alive", async () => {
    const { factory, calls } = fakeFactory({
      onCommand: (command) => {
        const script = command.args?.[1] ?? "";
        if (script.includes("nohup")) {
          return { exitCode: 0, stdout: "4242\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ test: "echo ok" }),
        steps: ["test"],
        serve: true,
        walkthrough: {
          version: 1,
          source: "manifest",
          root: "/repo",
          manifestPath: ".aikya/walkthrough.yml",
          enabled: true,
          command: "bun run dev",
          port: 4000,
          appPort: 3000,
          healthPath: "/__walkthrough/health",
          specsDir: "walkthroughs",
          validateCommand: null,
          setupCommand: null,
          seedEndpoint: null,
          defaultSpec: "create-ticket",
          warnings: [],
        },
      },
      {
        createSandbox: factory,
        reviewFetch: (async () =>
          new Response('{"proxy":"ok"}', { status: 200 })) as unknown as typeof fetch,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.serve?.status).toBe("ready");
    expect(result.serve?.url).toBe("https://preview-4000.example.test");
    expect(result.serve?.spec).toBe("create-ticket");
    expect(result.serve?.specs).toEqual(["create-ticket"]);
    expect(result.serve?.validation).toBe("skipped");
    expect(result.serve?.expiresAt).not.toBeNull();
    expect(calls.params.ports).toEqual([4000]);
    expect(calls.params.deleted).toBeUndefined();
    expect(calls.params.timeout).toBe(2_700_000);
  });

  test("clamps a long serve lease to the Vercel plan limit", async () => {
    const { factory, calls } = fakeFactory({
      onCommand: (command) => {
        const script = command.args?.[1] ?? "";
        if (script.includes("nohup")) {
          return { exitCode: 0, stdout: "4242\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ test: "echo ok" }),
        steps: ["test"],
        serve: true,
        serveTimeoutMs: 10_800_000,
        walkthrough: {
          version: 1,
          source: "manifest",
          root: "/repo",
          manifestPath: ".aikya/walkthrough.yml",
          enabled: true,
          command: "bun run dev",
          port: 4000,
          appPort: 3000,
          healthPath: "/__walkthrough/health",
          specsDir: "walkthroughs",
          validateCommand: null,
          setupCommand: null,
          seedEndpoint: null,
          defaultSpec: "create-ticket",
          warnings: [],
        },
      },
      {
        createSandbox: factory,
        reviewFetch: (async () =>
          new Response('{"proxy":"ok"}', { status: 200 })) as unknown as typeof fetch,
      },
    );

    expect(result.serve?.status).toBe("ready");
    expect(calls.params.timeout).toBe(2_700_000);
    const remainingMs = new Date(result.serve?.expiresAt ?? 0).getTime() - Date.now();
    expect(remainingMs).toBeGreaterThan(2_600_000);
    expect(remainingMs).toBeLessThanOrEqual(2_700_000);
  });

  test("runs setup, discovers specs, and validates the linked spec", async () => {
    const { factory, calls } = fakeFactory({
      onCommand: (command) => {
        const script = command.args?.[1] ?? "";
        if (script.includes("nohup")) {
          return { exitCode: 0, stdout: "4242\n", stderr: "" };
        }
        if (script.includes("playwright")) {
          return { exitCode: 0, stdout: "chromium installed", stderr: "" };
        }
        if (script.includes("ls -1")) {
          return {
            exitCode: 0,
            stdout: "login-flow.json\ncreate-ticket.json\n",
            stderr: "",
          };
        }
        if (script.includes("bun run validate")) {
          return { exitCode: 0, stdout: "validation passed", stderr: "" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ test: "echo ok" }),
        steps: ["test"],
        serve: true,
        walkthrough: {
          version: 1,
          source: "manifest",
          root: "/repo",
          manifestPath: ".aikya/walkthrough.yml",
          enabled: true,
          command: "bun run dev",
          port: 4000,
          appPort: 3000,
          healthPath: "/__walkthrough/health",
          specsDir: "walkthroughs",
          validateCommand: "bun run validate {name} http://127.0.0.1:{port}",
          setupCommand: "bunx playwright install chromium",
          seedEndpoint: null,
          defaultSpec: "create-ticket",
          warnings: [],
        },
      },
      {
        createSandbox: factory,
        reviewFetch: (async () =>
          new Response('{"proxy":"ok"}', { status: 200 })) as unknown as typeof fetch,
      },
    );

    expect(result.serve?.status).toBe("ready");
    expect(result.serve?.specs).toEqual(["login-flow", "create-ticket"]);
    expect(result.serve?.spec).toBe("create-ticket");
    expect(result.serve?.validation).toBe("passed");

    const scripts = calls.commands.map((call) => call.args[1] ?? "");
    expect(scripts.some((script) => script.includes("playwright install"))).toBe(true);
    expect(
      scripts.some((script) =>
        script.includes(
          "bun run validate create-ticket http://127.0.0.1:4000",
        ),
      ),
    ).toBe(true);
  });

  test("serve is skipped when the contract fails", async () => {
    const { factory, calls } = fakeFactory({
      onCommand: () => ({ exitCode: 1, stdout: "", stderr: "boom" }),
    });

    const result = await runVercelSandbox(
      {
        source: "https://github.com/example/repo.git",
        backend: "vercel",
        contract: tempContract({ test: "exit 1" }),
        steps: ["test"],
        serve: true,
        walkthrough: {
          version: 1,
          source: "manifest",
          root: "/repo",
          manifestPath: ".aikya/walkthrough.yml",
          enabled: true,
          command: "bun run dev",
          port: 4000,
          appPort: 3000,
          healthPath: "/__walkthrough/health",
          specsDir: "walkthroughs",
          validateCommand: null,
          setupCommand: null,
          seedEndpoint: null,
          defaultSpec: null,
          warnings: [],
        },
      },
      { createSandbox: factory },
    );

    expect(result.ok).toBe(false);
    expect(result.serve?.status).toBe("skipped");
    expect(result.serve?.reason).toContain("deterministic steps failed");
    expect(calls.params.deleted).toBe(true);
  });
});
