import { access, readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * W6: resolve how a repository serves guided walkthroughs.
 *
 * Tier 1 is `.aikya/walkthrough.yml` (or `.yaml` / `.json`). Tier 2 detects the
 * reference layout used by `7TIN/baseline` (runner + injecting proxy + specs).
 * Tier 3 returns `null`; the preview still passes, but no walkthrough is served.
 *
 * This module reads files only. It never starts the app and never executes
 * repository code.
 */
export const WALKTHROUGH_MANIFEST_PATHS = [
  ".aikya/walkthrough.yml",
  ".aikya/walkthrough.yaml",
  ".aikya/walkthrough.json",
] as const;

export const WALKTHROUGH_SPEC_NAME = /^[a-z0-9][a-z0-9-]*$/i;

export type WalkthroughSource = "manifest" | "detected";

export interface WalkthroughRuntime {
  version: 1;
  source: WalkthroughSource;
  /** Absolute path the runtime was resolved from. */
  root: string;
  /** Manifest path relative to `root`, or null when detected. */
  manifestPath: string | null;
  enabled: boolean;
  /** Starts the app and the injecting proxy. */
  command: string;
  /** Proxy port exposed by the sandbox. */
  port: number;
  /** Upstream app port, when declared. */
  appPort: number | null;
  healthPath: string;
  /** Directory containing `*.json` specs, relative to `root`. */
  specsDir: string;
  /** Headless validator; `{name}` and `{port}` are replaced by the caller. */
  validateCommand: string | null;
  /** One-time setup before validation (for example Playwright). */
  setupCommand: string | null;
  seedEndpoint: string | null;
  defaultSpec: string | null;
  warnings: string[];
}

export class WalkthroughContractError extends Error {
  constructor(
    message: string,
    readonly root: string,
    readonly manifestPath?: string,
  ) {
    super(message);
    this.name = "WalkthroughContractError";
  }
}

type JsonObject = Record<string, unknown>;

const MANIFEST_KEYS = new Set([
  "version",
  "enabled",
  "command",
  "port",
  "appPort",
  "healthPath",
  "specsDir",
  "validateCommand",
  "setupCommand",
  "seedEndpoint",
  "defaultSpec",
]);

const DEFAULT_HEALTH_PATH = "/__walkthrough/health";
const DEFAULT_SPECS_DIR = "walkthroughs";
const DEFAULT_PROXY_PORT = 4000;
const DEFAULT_APP_PORT = 3000;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function normalizeRelativeDir(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/\/+$/, "");
}

function normalizePath(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function manifestError(
  root: string,
  path: string,
  message: string,
): WalkthroughContractError {
  return new WalkthroughContractError(`${path}: ${message}`, root, path);
}

function parseYaml(text: string, root: string, path: string): unknown {
  const bun = Bun as unknown as {
    YAML?: { parse(input: string): unknown };
  };
  if (!bun.YAML) {
    throw manifestError(
      root,
      path,
      "Bun.YAML is unavailable in this runtime; use .aikya/walkthrough.json instead",
    );
  }
  return bun.YAML.parse(text);
}

function optionalString(
  raw: JsonObject,
  key: string,
  root: string,
  path: string,
): string | null {
  const value = raw[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw manifestError(root, path, `${key} must be a non-empty string`);
  }
  return value.trim();
}

function portValue(
  raw: JsonObject,
  key: string,
  root: string,
  path: string,
): number | null {
  const value = raw[key];
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > 65535
  ) {
    throw manifestError(
      root,
      path,
      `${key} must be an integer between 1 and 65535`,
    );
  }
  return value;
}

function parseManifest(
  raw: unknown,
  root: string,
  path: string,
): WalkthroughRuntime {
  if (!isObject(raw)) {
    throw manifestError(root, path, "manifest must be a YAML or JSON object");
  }

  if (raw.version !== 1) {
    throw manifestError(
      root,
      path,
      `unsupported version ${JSON.stringify(raw.version)}; expected 1`,
    );
  }

  const warnings: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_KEYS.has(key)) {
      warnings.push(`Unknown manifest key "${key}" was ignored.`);
    }
  }

  let enabled = true;
  if (raw.enabled !== undefined && raw.enabled !== null) {
    if (typeof raw.enabled !== "boolean") {
      throw manifestError(root, path, "enabled must be a boolean");
    }
    enabled = raw.enabled;
  }

  const command = optionalString(raw, "command", root, path);
  if (!command) {
    throw manifestError(root, path, "command is required");
  }

  const port = portValue(raw, "port", root, path);
  if (!port) {
    throw manifestError(root, path, "port is required");
  }

  const appPort = portValue(raw, "appPort", root, path);
  const healthPath = normalizePath(
    optionalString(raw, "healthPath", root, path) ?? DEFAULT_HEALTH_PATH,
  );
  const specsDir = normalizeRelativeDir(
    optionalString(raw, "specsDir", root, path) ?? DEFAULT_SPECS_DIR,
  );
  if (!specsDir || specsDir.split("/").includes("..")) {
    throw manifestError(root, path, "specsDir must stay inside the repository");
  }

  const validateCommand = optionalString(
    raw,
    "validateCommand",
    root,
    path,
  );
  const setupCommand = optionalString(raw, "setupCommand", root, path);

  const seedEndpointRaw = optionalString(raw, "seedEndpoint", root, path);
  const seedEndpoint = seedEndpointRaw
    ? normalizePath(seedEndpointRaw)
    : null;

  const defaultSpec = optionalString(raw, "defaultSpec", root, path);
  if (defaultSpec && !WALKTHROUGH_SPEC_NAME.test(defaultSpec)) {
    throw manifestError(
      root,
      path,
      `defaultSpec must match ${WALKTHROUGH_SPEC_NAME}`,
    );
  }

  return {
    version: 1,
    source: "manifest",
    root,
    manifestPath: path,
    enabled,
    command,
    port,
    appPort,
    healthPath,
    specsDir,
    validateCommand,
    setupCommand,
    seedEndpoint,
    defaultSpec,
    warnings,
  };
}

async function readManifest(
  root: string,
): Promise<WalkthroughRuntime | null> {
  for (const relative of WALKTHROUGH_MANIFEST_PATHS) {
    const path = join(root, relative);
    if (!(await exists(path))) continue;

    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      throw manifestError(
        root,
        relative,
        `could not be read: ${errorMessage(error)}`,
      );
    }

    let raw: unknown;
    try {
      raw = relative.endsWith(".json")
        ? (JSON.parse(text) as unknown)
        : parseYaml(text, root, relative);
    } catch (error) {
      if (error instanceof WalkthroughContractError) throw error;
      throw manifestError(
        root,
        relative,
        `could not be parsed: ${errorMessage(error)}`,
      );
    }

    return parseManifest(raw, root, relative);
  }

  return null;
}

async function hasSpecs(root: string, specsDir: string): Promise<boolean> {
  const dir = join(root, specsDir);
  if (!(await isDirectory(dir))) return false;
  try {
    return (await readdir(dir)).some((entry) => entry.endsWith(".json"));
  } catch {
    return false;
  }
}

async function packageHasDevScript(root: string): Promise<boolean> {
  try {
    const text = await readFile(join(root, "package.json"), "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (!isObject(parsed) || !isObject(parsed.scripts)) return false;
    return typeof parsed.scripts.dev === "string";
  } catch {
    return false;
  }
}

/**
 * Detect the reference layout used by `7TIN/baseline`:
 * `proxy/src/server.ts` + `runner/` + at least one `walkthroughs/*.json` +
 * a `dev` script.
 */
export async function detectWalkthroughRuntime(
  root: string = process.cwd(),
): Promise<WalkthroughRuntime | null> {
  const absolute = resolve(root);

  const [proxy, runner, specs, dev] = await Promise.all([
    exists(join(absolute, "proxy", "src", "server.ts")),
    isDirectory(join(absolute, "runner")),
    hasSpecs(absolute, DEFAULT_SPECS_DIR),
    packageHasDevScript(absolute),
  ]);
  if (!proxy || !runner || !specs || !dev) return null;

  return {
    version: 1,
    source: "detected",
    root: absolute,
    manifestPath: null,
    enabled: true,
    command: "bun run dev",
    port: DEFAULT_PROXY_PORT,
    appPort: DEFAULT_APP_PORT,
    healthPath: DEFAULT_HEALTH_PATH,
    specsDir: DEFAULT_SPECS_DIR,
    validateCommand: `bun run validate {name} http://127.0.0.1:{port}`,
    setupCommand: "bunx playwright install --with-deps chromium",
    seedEndpoint: "/api/dev/seed",
    defaultSpec: null,
    warnings: [
      "No .aikya/walkthrough.yml; the reference walkthrough layout was detected. Commit a manifest to make serving reproducible.",
    ],
  };
}

/**
 * Resolve the walkthrough runtime for a checkout. Returns `null` when the
 * repository does not serve walkthroughs; callers record `walkthrough.skipped`
 * and keep the deterministic preview status.
 */
export async function resolveWalkthroughRuntime(
  root: string = process.cwd(),
): Promise<WalkthroughRuntime | null> {
  const absolute = resolve(root);
  const manifest = await readManifest(absolute);
  if (manifest) return manifest;
  return detectWalkthroughRuntime(absolute);
}

/** Replace the validator placeholders without shell-quoting surprises. */
export function renderValidateCommand(
  runtime: WalkthroughRuntime,
  name: string,
  port: number = runtime.port,
): string | null {
  if (!runtime.validateCommand) return null;
  if (!WALKTHROUGH_SPEC_NAME.test(name)) {
    throw new Error(`Invalid walkthrough name "${name}".`);
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid walkthrough port "${port}".`);
  }
  return runtime.validateCommand
    .replaceAll("{name}", name)
    .replaceAll("{port}", String(port));
}
