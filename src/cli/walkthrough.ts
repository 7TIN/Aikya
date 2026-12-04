import { flagBool, flagString, parseArgs } from "../lib/args.ts";
import { bold, dim, paint } from "../lib/format.ts";
import { resolveWalkthroughRuntime } from "../preview/walkthrough.ts";

const { flags } = parseArgs(Bun.argv.slice(2));
const path = flagString(flags, "path") ?? ".";
const json = flagBool(flags, "json");

function fail(error: unknown): never {
  console.error("");
  console.error(
    paint("red", error instanceof Error ? error.message : String(error)),
  );
  console.error("");
  process.exit(1);
}

const runtime = await resolveWalkthroughRuntime(path).catch((error: unknown) =>
  fail(error),
);

if (json) {
  console.log(JSON.stringify(runtime, null, 2));
  process.exit(runtime ? 0 : 1);
}

if (!runtime) {
  console.log("");
  console.log(
    `No walkthrough runtime in ${path}. Add .aikya/walkthrough.yml or use the ` +
      "reference runner + proxy + walkthroughs layout.",
  );
  console.log("");
  process.exit(1);
}

console.log("");
console.log(bold(paint("cyan", "Walkthrough runtime")));
console.log("─".repeat(72));
console.log(`repo        ${runtime.root}`);
console.log(
  `source      ${runtime.source}${runtime.manifestPath ? ` (${runtime.manifestPath})` : ""}`,
);
console.log(`enabled     ${runtime.enabled ? "yes" : "no"}`);
console.log(`command     ${runtime.command}`);
console.log(`port        ${runtime.port}${runtime.appPort ? ` (app ${runtime.appPort})` : ""}`);
console.log(`health      ${runtime.healthPath}`);
console.log(`specs       ${runtime.specsDir}`);
console.log(`validator   ${runtime.validateCommand ?? dim("not configured")}`);
console.log(`setup       ${runtime.setupCommand ?? dim("not configured")}`);
console.log(`seed        ${runtime.seedEndpoint ?? dim("not configured")}`);
console.log(`default     ${runtime.defaultSpec ?? dim("none")}`);

if (runtime.warnings.length > 0) {
  console.log("");
  console.log(bold("Warnings"));
  for (const warning of runtime.warnings) {
    console.log(`  • ${warning}`);
  }
}

console.log("");
