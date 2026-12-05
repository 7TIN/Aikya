import { rm, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { Sandbox } from "@vercel/sandbox";
import { createEventLog } from "../events/log.ts";
import { resolvePreviewContract, type PreviewContract } from "./contract.ts";
import {
  prepareCheckout,
  sandboxEnv,
  SANDBOX_STEPS,
  skippedStep,
  type ReviewFinding,
  type ReviewerOptions,
  type ReviewerResult,
  type SandboxBackend,
  type SandboxOptions,
  type SandboxResult,
  type SandboxStepResult,
  type ServeResult,
} from "./sandbox.ts";
import {
  renderValidateCommand,
  resolveWalkthroughRuntime,
  type WalkthroughRuntime,
} from "./walkthrough.ts";

/**
 * Vercel Sandbox backend for the repository preview runner.
 *
 * The backend is opt-in (`--backend vercel`) and **does not fall back to a
 * local sandbox** when it cannot clone or create the remote environment. It
 * also does not copy local credentials into the sandbox; the only values it
 * passes are explicit `options.env` (for example, a branch-scoped
 * `DATABASE_URL`).
 */

export interface SandboxCommandResult {
  exitCode: number;
  durationMs?: number;
  stdout(): Promise<string>;
  stderr(): Promise<string>;
}

export interface SandboxClient {
  name: string;
  runCommand(params: {
    cmd: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<SandboxCommandResult>;
  delete(options?: { deleteOrphanSnapshots?: boolean }): Promise<void>;
  /** Public URL for an exposed port (SDK `sandbox.domain(port)`). */
  domain?: (port: number) => string;
}

export type SandboxFactory = (
  params: Record<string, unknown>,
) => Promise<SandboxClient>;

export interface VercelSandboxDependencies {
  /** Inject the SDK (tests use a fake). */
  createSandbox?: SandboxFactory;
  /** Inject contract resolution (tests avoid cloning from a remote). */
  resolveContract?: (source: string, ref: string | null) => Promise<PreviewContract>;
  /** Inject HTTP probing (tests avoid the network). */
  reviewFetch?: typeof fetch;
  /** Inject sandbox lookup by name (tests avoid the network). */
  getSandbox?: (name: string) => Promise<SandboxClient>;
}

const DEFAULT_SANDBOX_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_STEP_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_OUTPUT_CHARS = 20_000;
const DEFAULT_SERVE_TIMEOUT_MS = 45 * 60_000;
/**
 * Vercel rejects a sandbox whose `timeout` exceeds the plan limit (45 minutes
 * on Hobby) and that error aborts the entire preview. Clamp both the VM
 * timeout and the advertised serve expiry to the same ceiling, so the review
 * link is never promised for longer than the sandbox can live. Teams on a
 * plan with a longer limit can raise it with AIKYA_SANDBOX_MAX_TIMEOUT_MS.
 */
const PLAN_MAX_SANDBOX_TIMEOUT_MS = 45 * 60_000;
const SERVE_LOG = "/tmp/aikya-serve.log";

function maxSandboxTimeoutMs(): number {
  const override = Number(process.env.AIKYA_SANDBOX_MAX_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0
    ? override
    : PLAN_MAX_SANDBOX_TIMEOUT_MS;
}

function sandboxLeaseMs(serveTimeoutMs: number | undefined): number {
  return Math.min(
    serveTimeoutMs ?? DEFAULT_SERVE_TIMEOUT_MS,
    maxSandboxTimeoutMs(),
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isGitUrl(source: string): boolean {
  return /^https?:\/\/.+/i.test(source);
}

function pathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** Name of the subdirectory Vercel creates when cloning a git source. */
export function repoDirFromSource(source: string): string {
  const segments = pathname(source)
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  const last = segments.at(-1)?.replace(/\.git$/i, "") ?? "repo";
  return last.replace(/[;&`$(){}<>|]/g, "-") || "repo";
}

/** Return the path if absolute, else resolve it against the process cwd. */
function absoluteSource(source: string): string {
  return isAbsolute(source) ? source : resolve(source);
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function gitRemoteOf(dir: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = Bun.spawn(
      ["git", "-C", dir, "remote", "get-url", "origin"],
      {
        env: sandboxEnv(),
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    void (async () => {
      const stdout = await new Response(
        proc.stdout as unknown as ReadableStream<Uint8Array>,
      ).text();
      const stderr = await new Response(
        proc.stderr as unknown as ReadableStream<Uint8Array>,
      ).text();
      const exitCode = await proc.exited;
      if (exitCode === 0) {
        resolvePromise(stdout.trim());
      } else {
        rejectPromise(
          new Error(stderr.trim() || `git remote get-url origin failed (exit ${exitCode})`),
        );
      }
    })();
  });
}

function assertHttpsSource(url: string, source: string): void {
  if (!/^https:\/\/.+/i.test(url)) {
    throw new Error(
      `Vercel Sandbox cannot clone "${source}". The source must be a public HTTPS git URL; ` +
        `got "${url}". Use a public HTTPS origin (for example https://github.com/owner/repo.git).`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid Vercel source URL: ${url}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Refusing to pass credentials embedded in a git URL to Vercel. " +
        "Use a public HTTPS repository or publish a tokenized source through your own tunnel.",
    );
  }
}

/**
 * Normalize a source for the remote sandbox:
 * public git URL, or a local git repo with a public HTTPS origin.
 */
async function resolveVercelSource(
  source: string,
): Promise<{ url: string; directory: string }> {
  if (isGitUrl(source)) {
    assertHttpsSource(source, source);
    return { url: source, directory: repoDirFromSource(source) };
  }

  const dir = absoluteSource(source);
  if (!(await directoryExists(dir))) {
    throw new Error(
      `Vercel backend source "${source}" is neither a public HTTPS git URL nor a local directory.`,
    );
  }
  if (!(await directoryExists(`${dir}/.git`))) {
    throw new Error(
      `Vercel backend cannot copy local directory "${dir}" into the remote sandbox. ` +
        "Commit it to a git remote and use the repository's HTTPS URL.",
    );
  }

  const remote = await gitRemoteOf(dir).catch((error: unknown) => {
    if (error instanceof Error && error.message.includes("origin")) {
      throw new Error(
        `Vercel backend cannot copy local repository "${dir}" because it has no "origin" remote. ` +
          "Add a public HTTPS origin, or pass the public repository URL directly.",
      );
    }
    throw error;
  });

  assertHttpsSource(remote, dir);
  return { url: remote, directory: repoDirFromSource(remote) };
}

function capOutput(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

async function doubleCapOutput(
  command: SandboxCommandResult,
  maxChars: number,
): Promise<string> {
  const [stdout, stderr] = await Promise.all([
    command.stdout(),
    command.stderr(),
  ]);
  return [capOutput(stdout.trimEnd(), maxChars), capOutput(stderr.trimEnd(), maxChars)]
    .filter((part) => part.length > 0)
    .join("\n");
}

function defaultSandboxFactory(params: Record<string, unknown>): Promise<SandboxClient> {
  return Sandbox.create(
    params as Parameters<typeof Sandbox.create>[0],
  ) as unknown as Promise<SandboxClient>;
}

function defaultSandboxLookup(name: string): Promise<SandboxClient> {
  return Sandbox.get({ name }) as unknown as Promise<SandboxClient>;
}

/**
 * Stop a preview session that outlived its run. The sandbox was kept alive for
 * a lease, so it is deleted by name rather than through the original handle.
 * Failures are reported, not thrown: the sandbox still auto-stops at its
 * timeout.
 */
export async function stopVercelSandbox(
  name: string,
  dependencies: Pick<VercelSandboxDependencies, "getSandbox"> = {},
): Promise<{ stopped: boolean; error?: string }> {
  const getSandbox = dependencies.getSandbox ?? defaultSandboxLookup;
  try {
    const sandbox = await getSandbox(name);
    await sandbox.delete({ deleteOrphanSnapshots: true });
    return { stopped: true };
  } catch (error) {
    return { stopped: false, error: errorMessage(error) };
  }
}

function defaultStepEnv(options: SandboxOptions): Record<string, string> {
  return {
    CI: "1",
    AIKYA_SANDBOX: "1",
    ...(options.env ?? {}),
  };
}

const DEFAULT_REVIEW_TIMEOUT_MS = 90_000;
const DEFAULT_REVIEW_PATHS = ["/", "/health"] as const;
const REVIEW_APP_LOG = "/tmp/aikya-review-app.log";
const REVIEW_DB_SCRIPT = "/tmp/aikya-review-db.ts";

function reviewBudget(options: SandboxOptions): { timeoutMs: number; maxOutputChars: number } {
  return {
    timeoutMs: options.review?.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
    maxOutputChars: options.review?.maxOutputChars ?? 5_000,
  };
}

function skippedReview(
  reason: string,
  budget: { timeoutMs: number; maxOutputChars: number },
): ReviewerResult {
  return {
    ran: false,
    status: "skipped",
    reason,
    appUrl: null,
    appPort: null,
    findings: [],
    durationMs: 0,
    budget,
  };
}

function normalizePaths(paths: string[] | undefined): string[] {
  const raw = paths?.length ? paths : [...DEFAULT_REVIEW_PATHS];
  const unique: string[] = [];
  for (const path of raw) {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    if (!unique.includes(normalized)) unique.push(normalized);
  }
  return unique;
}

async function runReviewCommand(
  sandbox: SandboxClient,
  command: string,
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
  maxOutputChars: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number; output: string }> {
  const result = await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", command],
    cwd,
    env,
    timeoutMs,
    signal,
  });
  return {
    exitCode: result.exitCode,
    output: await doubleCapOutput(result, maxOutputChars),
  };
}

/** Quote a value for `sh -c` so manifest paths cannot break the command. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * List `*.json` spec names in the manifest's `specsDir`. A failed listing is
 * not fatal: the caller falls back to the manifest's `defaultSpec`.
 */
async function discoverSpecs(
  sandbox: SandboxClient,
  specsDir: string,
  env: Record<string, string>,
  cwd: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const listing = await runReviewCommand(
    sandbox,
    `ls -1 ${shellQuote(specsDir)} 2>/dev/null || true`,
    env,
    cwd,
    10_000,
    4_000,
    signal,
  ).catch(() => ({ exitCode: 1, output: "" }));

  const names = listing.output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".json"))
    .map((line) => line.slice(0, -5))
    .filter((name) => name.length > 0);

  return [...new Set(names)];
}

async function waitForApp(
  fetchImpl: typeof fetch,
  baseUrl: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  while (Date.now() < deadline && !signal?.aborted) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4_000);
      try {
        await fetchImpl(baseUrl, { signal: controller.signal });
        return true;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      await Bun.sleep(1_000);
    }
  }
  return false;
}

/**
 * Deterministic reviewer explorer. Runs only inside the Vercel sandbox after
 * the deterministic steps pass. It can start the app, probe HTTP endpoints,
 * run one read-only schema query, and capture capped app logs. It never calls
 * Neon or GitHub management APIs and never changes the step outcome.
 */
async function runReviewer(input: {
  sandbox: SandboxClient;
  contract: PreviewContract | null;
  env: Record<string, string>;
  cwd: string;
  options: SandboxOptions;
  dependencies: VercelSandboxDependencies;
  stepsOk: boolean;
}): Promise<ReviewerResult | undefined> {
  const { sandbox, contract, env, cwd, options, dependencies, stepsOk } = input;
  const reviewOptions = options.review;
  if (!reviewOptions?.enabled) return undefined;

  const budget = reviewBudget(options);
  const startedAt = Date.now();
  const deadline = startedAt + budget.timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());

  if (!stepsOk) return skippedReview("deterministic steps failed", budget);
  if (!contract?.app) return skippedReview("contract has no app command", budget);
  if (options.signal?.aborted) return skippedReview("run was cancelled", budget);
  if (!sandbox.domain) {
    return skippedReview("sandbox does not expose app domains", budget);
  }

  const app = contract.app;
  const findings: ReviewFinding[] = [];
  const fetchImpl = dependencies.reviewFetch ?? fetch;
  let appUrl: string | null = null;
  let appPid: string | null = null;

  const finish = (status: ReviewerResult["status"], reason?: string): ReviewerResult => ({
    ran: true,
    status,
    reason,
    appUrl,
    appPort: app.port,
    findings,
    durationMs: Date.now() - startedAt,
    budget,
  });

  try {
    appUrl = sandbox.domain(app.port);

    const start = await runReviewCommand(
      sandbox,
      `nohup ${app.command} > ${REVIEW_APP_LOG} 2>&1 & echo $!`,
      env,
      cwd,
      Math.min(15_000, remaining()),
      1_000,
      options.signal,
    );
    appPid = start.output.trim().split(/\s+/).at(0) ?? null;

    findings.push({
      kind: "app",
      title: "Start preview app",
      status: start.exitCode === 0 && appPid ? "ok" : "failed",
      detail: start.exitCode === 0 && appPid ? `pid ${appPid}` : start.output || "process did not report a pid",
    });

    if (start.exitCode !== 0 || !appPid) {
      findings.push({
        kind: "app",
        title: "App readiness",
        status: "skipped",
        detail: "app process did not start",
      });
    } else {
      const ready = await waitForApp(fetchImpl, appUrl, Math.min(deadline, Date.now() + 30_000), options.signal);
      findings.push({
        kind: "app",
        title: "App readiness",
        status: ready ? "ok" : "failed",
        detail: ready ? `responded on port ${app.port}` : "no HTTP response before the readiness deadline",
      });
    }

    if (appUrl) {
      for (const path of normalizePaths(reviewOptions.paths)) {
        if (remaining() <= 0) {
          findings.push({ kind: "http", title: `GET ${path}`, status: "skipped", detail: "reviewer budget exhausted" });
          continue;
        }
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), Math.min(5_000, remaining()));
          let response: Response;
          try {
            response = await fetchImpl(`${appUrl}${path}`, { signal: controller.signal });
          } finally {
            clearTimeout(timer);
          }
          const body = await response.text().catch(() => "");
          findings.push({
            kind: "http",
            title: `GET ${path}`,
            status: response.status < 400 ? "ok" : "failed",
            detail: `HTTP ${response.status}`,
            evidence: capOutput(body.trim(), budget.maxOutputChars) || undefined,
          });
        } catch (error) {
          findings.push({
            kind: "http",
            title: `GET ${path}`,
            status: "failed",
            detail: errorMessage(error),
          });
        }
      }
    }

    if (contract.database.required && env.DATABASE_URL) {
      const dbCommand = [
        `cat > ${REVIEW_DB_SCRIPT} <<'EOF'`,
        "const sql = new Bun.SQL(process.env.DATABASE_URL);",
        "const rows = await sql`select table_name from information_schema.tables where table_schema='public' order by table_name limit 20`;",
        "console.log(JSON.stringify(rows));",
        "await sql.end();",
        "EOF",
        `bun run ${REVIEW_DB_SCRIPT}`,
      ].join("\n");

      try {
        const db = await runReviewCommand(
          sandbox,
          dbCommand,
          env,
          cwd,
          Math.min(15_000, remaining()),
          budget.maxOutputChars,
          options.signal,
        );
        findings.push({
          kind: "db",
          title: "Read preview schema (tables)",
          status: db.exitCode === 0 ? "ok" : "failed",
          detail: db.exitCode === 0 ? "select executed" : db.output || "schema query failed",
          evidence: db.exitCode === 0 ? db.output || undefined : undefined,
        });
      } catch (error) {
        findings.push({
          kind: "db",
          title: "Read preview schema (tables)",
          status: "failed",
          detail: errorMessage(error),
        });
      }
    } else {
      findings.push({
        kind: "db",
        title: "Read preview schema (tables)",
        status: "skipped",
        detail: contract.database.required
          ? "DATABASE_URL was not provided to the reviewer"
          : "contract does not require a database",
      });
    }

    try {
      const logs = await runReviewCommand(
        sandbox,
        `tail -n 50 ${REVIEW_APP_LOG}`,
        env,
        cwd,
        Math.min(5_000, remaining()),
        budget.maxOutputChars,
        options.signal,
      );
      findings.push({
        kind: "log",
        title: "App logs",
        status: logs.exitCode === 0 ? "ok" : "failed",
        evidence: logs.output || undefined,
      });
    } catch (error) {
      findings.push({
        kind: "log",
        title: "App logs",
        status: "failed",
        detail: errorMessage(error),
      });
    }

    return finish(findings.some((finding) => finding.status === "failed") ? "failed" : "ok");
  } catch (error) {
    findings.push({ kind: "app", title: "Reviewer", status: "failed", detail: errorMessage(error) });
    return finish("failed", errorMessage(error));
  } finally {
    if (appPid) {
      try {
        await sandbox.runCommand({
          cmd: "sh",
          args: ["-c", `kill ${appPid} 2>/dev/null || true`],
          cwd,
          env,
          timeoutMs: 2_000,
        });
      } catch {
        // The sandbox is deleted immediately after; the VM kills the process.
      }
    }
    appUrl = appUrl; // Kept in the artifact as the ephemeral preview URL.
  }
}

/**
 * W6: start the repository's walkthrough runtime, expose its proxy port, and
 * keep the sandbox alive for a bounded lease. Serving is advisory: a failure
 * never changes the deterministic preview status.
 */
async function runServe(input: {
  sandbox: SandboxClient;
  walkthrough: WalkthroughRuntime | null;
  env: Record<string, string>;
  cwd: string;
  options: SandboxOptions;
  dependencies: VercelSandboxDependencies;
  stepsOk: boolean;
  startedAt: number;
}): Promise<ServeResult> {
  const { sandbox, walkthrough, env, cwd, options, dependencies, stepsOk } = input;
  const startedAt = new Date().toISOString();
  const base = {
    ran: true,
    url: null,
    port: walkthrough?.port ?? null,
    sandbox: sandbox.name,
    healthPath: walkthrough?.healthPath ?? "/__walkthrough/health",
    spec: walkthrough?.defaultSpec ?? null,
    specs: [],
    validation: null,
    startedAt,
    expiresAt: null,
  } satisfies Partial<ServeResult>;

  if (!walkthrough || !walkthrough.enabled) {
    return {
      ...base,
      ran: false,
      status: "skipped",
      reason: "repository does not declare a walkthrough runtime",
    };
  }
  if (!stepsOk) {
    return {
      ...base,
      ran: false,
      status: "skipped",
      reason: "deterministic steps failed",
    };
  }
  if (!sandbox.domain) {
    return {
      ...base,
      ran: false,
      status: "skipped",
      reason: "sandbox does not expose app domains",
    };
  }
  if (options.signal?.aborted) {
    return {
      ...base,
      ran: false,
      status: "skipped",
      reason: "run was cancelled",
    };
  }

  const leaseMs = sandboxLeaseMs(options.serveTimeoutMs);
  const expiresAt = new Date(Date.now() + leaseMs).toISOString();
  const url = sandbox.domain(walkthrough.port);
  const serveEnv = {
    ...env,
    PROXY_PORT: String(walkthrough.port),
    PROXY_ORIGIN: url,
    DEMO_ORIGIN: `http://127.0.0.1:${walkthrough.appPort ?? 3000}`,
    NEXT_PUBLIC_WALKTHROUGH: "1",
  };
  const fetchImpl = dependencies.reviewFetch ?? fetch;
  const events = createEventLog();
  const log = options.log ?? (() => {});
  const commandTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const commandOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  let pid: string | null = null;

  try {
    if (walkthrough.setupCommand) {
      try {
        const setup = await runReviewCommand(
          sandbox,
          walkthrough.setupCommand,
          serveEnv,
          cwd,
          commandTimeoutMs,
          4_000,
          options.signal,
        );
        if (setup.exitCode !== 0) {
          log(
            `[sandbox] setup exited ${setup.exitCode}: ${setup.output.slice(-400)}`,
          );
        }
      } catch (error) {
        log(`[sandbox] setup failed: ${errorMessage(error)}`);
      }
    }

    const start = await runReviewCommand(
      sandbox,
      `nohup ${walkthrough.command} > ${SERVE_LOG} 2>&1 & echo $!`,
      serveEnv,
      cwd,
      20_000,
      2_000,
      options.signal,
    );
    pid = start.output.trim().split(/\s+/).at(0) ?? null;

    if (start.exitCode !== 0 || !pid) {
      const tail = await runReviewCommand(
        sandbox,
        `tail -n 40 ${SERVE_LOG}`,
        serveEnv,
        cwd,
        5_000,
        4_000,
        options.signal,
      ).catch(() => ({ exitCode: 1, output: "" }));
      const error =
        start.output || tail.output || "serve process did not report a pid";
      await events.append({
        type: "preview.served",
        status: "failed",
        reason: error,
        detail: { url, port: walkthrough.port, sandbox: sandbox.name },
      });
      return {
        ...base,
        status: "failed",
        url,
        expiresAt,
        error,
        logTail: tail.output || undefined,
      };
    }

    const ready = await waitForApp(
      fetchImpl,
      `${url}${walkthrough.healthPath}`,
      Date.now() + 90_000,
      options.signal,
    );

    if (!ready) {
      const tail = await runReviewCommand(
        sandbox,
        `tail -n 40 ${SERVE_LOG}`,
        serveEnv,
        cwd,
        5_000,
        4_000,
        options.signal,
      ).catch(() => ({ exitCode: 1, output: "" }));
      await events.append({
        type: "preview.served",
        status: "failed",
        reason: "health check did not pass before the deadline",
        detail: { url, port: walkthrough.port, sandbox: sandbox.name },
      });
      return {
        ...base,
        status: "failed",
        url,
        expiresAt,
        error: "health check did not pass before the deadline",
        logTail: tail.output || undefined,
      };
    }

    const discovered = await discoverSpecs(
      sandbox,
      walkthrough.specsDir,
      serveEnv,
      cwd,
      options.signal,
    );
    const specs =
      discovered.length > 0
        ? discovered
        : walkthrough.defaultSpec
          ? [walkthrough.defaultSpec]
          : [];
    const spec =
      walkthrough.defaultSpec && specs.includes(walkthrough.defaultSpec)
        ? walkthrough.defaultSpec
        : (specs[0] ?? null);

    let validation: ServeResult["validation"] = "skipped";
    if (walkthrough.validateCommand && spec) {
      try {
        const command = renderValidateCommand(
          walkthrough,
          spec,
          walkthrough.port,
        );
        if (command) {
          const checked = await runReviewCommand(
            sandbox,
            command,
            serveEnv,
            cwd,
            commandTimeoutMs,
            commandOutputChars,
            options.signal,
          );
          validation = checked.exitCode === 0 ? "passed" : "failed";
          log(
            `[sandbox] validate ${validation}` +
              (checked.exitCode === 0 ? "" : ` (exit ${checked.exitCode})`),
          );
        }
      } catch (error) {
        validation = "failed";
        log(`[sandbox] validate failed: ${errorMessage(error)}`);
      }
    }

    await events.append({
      type: "preview.served",
      status: "ready",
      durationMs: Date.now() - input.startedAt,
      detail: {
        url,
        port: walkthrough.port,
        sandbox: sandbox.name,
        spec,
        specs,
        validation,
        expiresAt,
      },
    });

    return {
      ...base,
      status: "ready",
      url,
      spec,
      specs,
      validation,
      expiresAt,
    };
  } catch (error) {
    const message = errorMessage(error);
    if (pid) {
      await sandbox
        .runCommand({
          cmd: "sh",
          args: ["-c", `kill ${pid} 2>/dev/null || true`],
          cwd,
          env: serveEnv,
          timeoutMs: 2_000,
        })
        .catch(() => undefined);
    }
    await events.append({
      type: "preview.served",
      status: "failed",
      reason: message,
      detail: { url, port: walkthrough.port, sandbox: sandbox.name },
    });
    return {
      ...base,
      status: "failed",
      url,
      expiresAt,
      error: message,
    };
  }
}

/**
 * Run the contract in a Vercel Sandbox microVM.
 *
 * The contract is resolved from a throwaway clone first (no repository code is
 * executed). The remote sandbox receives only its clone URL and explicit
 * step environment; Aikya's Neon and GitHub credentials are never passed.
 */
export async function runVercelSandbox(
  options: SandboxOptions,
  dependencies: VercelSandboxDependencies = {},
): Promise<SandboxResult> {
  const startedAt = Date.now();
  const ref = options.ref?.trim() || null;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const sandboxTimeoutMs = options.vercel?.sandboxTimeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS;
  const log = options.log ?? (() => {});

  let contract = options.contract ?? null;
  let walkthrough: WalkthroughRuntime | null | undefined = options.walkthrough;
  let remote: { url: string; directory: string } | null = null;

  const baseResult = (error: string | null): SandboxResult => ({
    ok: false,
    source: options.source,
    ref,
    backend: "vercel" satisfies SandboxBackend,
    dir: null,
    contract,
    steps: [],
    error,
    durationMs: Date.now() - startedAt,
  });

  try {
    if (options.signal?.aborted) {
      return { ...baseResult("Sandbox run was cancelled before it started."), backend: "vercel" };
    }

    remote = await resolveVercelSource(options.source);
    log(`[sandbox] vercel source ${remote.url}${ref ? ` @ ${ref}` : ""}`);

    const needsCheckout =
      !contract || (options.serve === true && walkthrough === undefined);
    if (needsCheckout) {
      const prepared = await prepareCheckout({
        source: options.source,
        ref: ref ?? undefined,
      });
      try {
        contract = contract ?? (await resolvePreviewContract(prepared.dir));
        if (options.serve === true && walkthrough === undefined) {
          walkthrough = await resolveWalkthroughRuntime(prepared.dir);
        }
      } finally {
        await rm(prepared.parent, { recursive: true, force: true });
      }
    }

    return await runVercelCommands({
      options,
      remote,
      contract,
      walkthrough: walkthrough ?? null,
      stepTimeoutMs,
      sandboxTimeoutMs,
      maxOutputChars,
      startedAt,
      dependencies,
    });
  } catch (error) {
    return {
      ...baseResult(errorMessage(error)),
      durationMs: Date.now() - startedAt,
    };
  }
}

interface RunCommandsInput {
  options: SandboxOptions;
  remote: { url: string; directory: string };
  contract: PreviewContract | null;
  walkthrough: WalkthroughRuntime | null;
  stepTimeoutMs: number;
  sandboxTimeoutMs: number;
  maxOutputChars: number;
  startedAt: number;
  dependencies: VercelSandboxDependencies;
}

async function runVercelCommands(
  input: RunCommandsInput,
): Promise<SandboxResult> {
  const {
    options,
    remote,
    contract,
    walkthrough,
    stepTimeoutMs,
    sandboxTimeoutMs,
    maxOutputChars,
    startedAt,
    dependencies,
  } = input;
  const log = options.log ?? (() => {});
  const ref = options.ref?.trim() || null;
  const vcpus = options.vercel?.vcpus;

  const reviewEnabled = options.review?.enabled === true;
  const reviewAppPort = reviewEnabled && contract?.app ? contract.app.port : undefined;
  const serveEnabled = options.serve === true && walkthrough?.enabled === true;
  const servePort = serveEnabled ? walkthrough?.port : undefined;
  const exposedPorts = [...new Set(
    [reviewAppPort, servePort].filter(
      (port): port is number => typeof port === "number",
    ),
  )];
  const leaseMs = sandboxLeaseMs(options.serveTimeoutMs);
  const planMaxTimeoutMs = maxSandboxTimeoutMs();
  const sandboxTimeout = Math.min(sandboxTimeoutMs, planMaxTimeoutMs);
  const effectiveTimeoutMs = serveEnabled
    ? Math.max(sandboxTimeout, leaseMs)
    : sandboxTimeout;

  if (sandboxTimeoutMs > sandboxTimeout) {
    log(
      `[sandbox] timeout clamped to ${Math.round(sandboxTimeout / 60_000)}m (Vercel plan limit)`,
    );
  } else if (serveEnabled && leaseMs < (options.serveTimeoutMs ?? 0)) {
    log(
      `[sandbox] serve lease clamped to ${Math.round(leaseMs / 60_000)}m (Vercel plan limit; set AIKYA_SANDBOX_MAX_TIMEOUT_MS to raise it)`,
    );
  }

  const params: Record<string, unknown> = {
    source: ref
      ? { type: "git", url: remote.url, revision: ref }
      : { type: "git", url: remote.url },
    image: options.vercel?.image,
    resources: vcpus === undefined ? undefined : { vcpus },
    networkPolicy: options.vercel?.networkPolicy ?? "allow-all",
    timeout: effectiveTimeoutMs,
    persistent: false,
    snapshotExpiration: 0,
    tags: { aikya: "preview" },
    ...(exposedPorts.length > 0 ? { ports: exposedPorts } : {}),
    ...(options.vercel?.region ? { region: options.vercel.region } : {}),
    ...(options.vercel?.name ? { name: options.vercel.name } : {}),
  };

  const createSandbox = dependencies.createSandbox ?? defaultSandboxFactory;
  let sandbox: SandboxClient | null = null;
  let keepAlive = false;
  const result: SandboxResult = {
    ok: false,
    source: options.source,
    ref,
    backend: "vercel",
    dir: null,
    contract,
    steps: [],
    error: null,
    durationMs: 0,
  };

  const events = createEventLog();

  try {
    sandbox = await createSandbox(params);
    log(`[sandbox] created ${sandbox.name}`);
    await events.append({
      type: "sandbox.created",
      repo: options.source,
      status: "created",
      detail: { sandbox: sandbox.name, source: remote.url },
    });

    const stepNames = [...(options.steps ?? SANDBOX_STEPS)];
    const env = defaultStepEnv(options);
    let failed = false;
    let cancelled = false;

    for (const name of stepNames) {
      if (options.signal?.aborted || cancelled) {
        cancelled = true;
        result.steps.push(skippedStep(name, "cancelled", true));
        continue;
      }
      if (failed) {
        result.steps.push(skippedStep(name, "skipped: previous step failed"));
        continue;
      }

      const command = contract?.[name];
      if (!command) {
        result.steps.push(skippedStep(name, "not configured by the contract"));
        continue;
      }

      log(`[sandbox] ${name}: ${command}`);
      const started = Date.now();
      let step: SandboxStepResult;
      try {
        const commandResult = await sandbox.runCommand({
          cmd: "sh",
          args: ["-c", command],
          cwd: remote.directory,
          env,
          timeoutMs: stepTimeoutMs,
          signal: options.signal,
        });
        const output = await doubleCapOutput(commandResult, maxOutputChars);
        const durationMs = commandResult.durationMs ?? Date.now() - started;
        const timedOut =
          stepTimeoutMs > 0 &&
          durationMs >= stepTimeoutMs - 50 &&
          commandResult.exitCode !== 0;
        const cancelledNow = options.signal?.aborted === true;
        step = {
          name,
          command,
          status:
            commandResult.exitCode === 0 && !timedOut && !cancelledNow
              ? "ok"
              : "failed",
          exitCode: commandResult.exitCode,
          durationMs,
          timedOut,
          cancelled: cancelledNow,
          output,
        };
        if (cancelledNow) cancelled = true;
      } catch (error) {
        const cancelledNow = options.signal?.aborted === true;
        step = {
          name,
          command,
          status: "failed",
          exitCode: null,
          durationMs: Date.now() - started,
          timedOut: false,
          cancelled: cancelledNow,
          output: cancelledNow
            ? "cancelled"
            : `failed to run command: ${errorMessage(error)}`,
        };
        if (cancelledNow) cancelled = true;
      }

      result.steps.push(step);
      if (step.status === "failed") failed = true;
    }

    const failedStep = result.steps.find((step) => step.status === "failed");
    if (failedStep) {
      result.error = `Step "${failedStep.name}" failed${
        failedStep.timedOut
          ? " (timed out)"
          : failedStep.cancelled
            ? " (cancelled)"
            : failedStep.exitCode !== null
              ? ` with exit code ${failedStep.exitCode}`
              : ""
      }.`;
    } else if (cancelled) {
      result.error = "Sandbox run was cancelled.";
    }

    const budget = reviewBudget(options);
    if (options.review?.enabled) {
      const review = await runReviewer({
        sandbox,
        contract,
        env,
        cwd: remote.directory,
        options,
        dependencies,
        stepsOk: result.error === null,
      });
      result.review = review;
      if (review) {
        log(
          `[sandbox] reviewer ${review.status}` +
            (review.appUrl ? ` at ${review.appUrl}` : ""),
        );
      }
    } else if (budget) {
      result.review = undefined;
    }

    if (options.serve === true) {
      const served = await runServe({
        sandbox,
        walkthrough,
        env,
        cwd: remote.directory,
        options,
        dependencies,
        stepsOk: result.error === null,
        startedAt,
      });
      result.serve = served;
      keepAlive = served?.status === "ready";
      if (served) {
        log(
          `[sandbox] serve ${served.status}` +
            (served.url ? ` at ${served.url}` : "") +
            (served.reason ? ` — ${served.reason}` : ""),
        );
      }
    }

    result.ok = result.error === null;
    result.durationMs = Date.now() - startedAt;
    return result;
  } catch (error) {
    return {
      ...result,
      error: `Vercel sandbox could not be created: ${errorMessage(error)}`,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (sandbox && !keepAlive) {
      const name = sandbox.name;
      try {
        await sandbox.delete({ deleteOrphanSnapshots: true });
        log(`[sandbox] deleted ${name}`);
        await events.append({
          type: "sandbox.deleted",
          status: "deleted",
          detail: { sandbox: name },
        });
      } catch {
        // The sandbox auto-stops after its timeout; report the path locally.
        log(`[sandbox] could not delete ${name} (it will stop at its timeout)`);
        await events.append({
          type: "sandbox.deleted",
          status: "failed",
          detail: { sandbox: name, reason: "delete failed; will stop at timeout" },
        });
      }
    } else if (sandbox && keepAlive) {
      log(`[sandbox] kept ${sandbox.name} for the preview lease`);
    }
  }
}
