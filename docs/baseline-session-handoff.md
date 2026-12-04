# Baseline session handoff — walkthrough previews (W6)

Paste this into the baseline session (`Next.js walkthrough proxy demo`,
`ses_de1f87845ffeii0o5NqJkQ30UL`) when it is time to prepare the subject side of
W6.

The goal: make `7TIN/baseline` the first repository that Aikya can serve as a
deployed preview with a real-action walkthrough. Aikya does the branch, the
contract, the sandbox, and the dashboard. baseline provides the proxy, the
runner, the specs, and the validation command.

**Do not implement Aikya here.** This session only changes baseline. Aikya is a
separate repository (`D:\db-branch`) and the user handles its commits.

---

## 1. What Aikya will do with this repository

1. Watch an open PR and create `preview/7tin-baseline-pr-<n>` in Neon.
2. Run the contract from `.aikya/preview.yml` inside a Vercel Sandbox.
3. If it passes, start `.aikya/walkthrough.yml`'s `command` in the sandbox.
4. Expose the proxy `port`, wait for `healthPath`, and keep the sandbox alive.
5. Pick a spec (committed change → pinned spec → generated spec).
6. Validate it headlessly, then show
   `https://<sandbox-domain>/?walkthrough=<name>` in the dashboard.

Aikya will pass these environment variables into the serve process:

```bash
DATABASE_URL=postgres://...        # the PR's Neon branch
DATABASE_URL_UNPOOLED=postgres://...
NEON_BRANCH=preview/7tin-baseline-pr-<n>
PROXY_PORT=4000
PROXY_ORIGIN=https://<sandbox-domain>
DEMO_ORIGIN=http://127.0.0.1:3000
```

`PROXY_ORIGIN` is the public sandbox URL. The proxy must use it for redirects
and WebSocket upgrades; `localhost` inside the sandbox is not reachable from
the human's browser.

---

## 2. Add `.aikya/preview.yml`

```yaml
version: 1
runtime: bun
packageManager: bun
database:
  # Keep false for the first demo (the demo currently uses demo/data/db.json).
  # Set true after the Neon adapter in section 5.
  required: false
commands:
  install: bun install && bun run --cwd demo install
  build: bun run build:runner
  test: bun run typecheck
app:
  # Starts the Next.js demo on :3000 and the proxy on :4000.
  command: bun run dev
  port: 4000
env:
  required: []
```

Notes:

- `app.port` is the **proxy** port. The reviewer and the walkthrough both use
  the proxy, not the raw Next.js app.
- `bun run dev` builds the runner first, then starts both processes.
- If `bun run dev` is too slow in the sandbox, use a production-ish pair:
  `build: bun run build:runner && bun run --cwd demo build`,
  `app.command: bun run --cwd demo start & bun run proxy/src/server.ts`.
  Keep the proxy as the exposed port either way.

---

## 3. Add `.aikya/walkthrough.yml`

```yaml
version: 1
enabled: true
command: bun run dev
port: 4000
appPort: 3000
healthPath: /__walkthrough/health
specsDir: walkthroughs
validateCommand: bun run validate {name} http://127.0.0.1:{port}
setupCommand: bunx playwright install --with-deps chromium
seedEndpoint: /api/dev/seed
defaultSpec: create-ticket
```

The placeholders are replaced by Aikya. `setupCommand` is allowed to be slow;
it runs once before validation, not before serving.

---

## 4. Confirm the proxy interface

Aikya depends on these routes. They already exist; verify them after any
refactor:

| Route | Expected |
| --- | --- |
| `GET /__walkthrough/health` | JSON with `proxy`, `upstream`, `walkthroughs` |
| `GET /walkthroughs/<name>.json` | the spec, `no-store` |
| `POST /api/dev/seed` | `{ seed, user, logout? }` → resets data and signs in |
| `POST /api/walkthrough/report` | `{ name, markdown, results? }` → saves a report |

Also confirm:

- `Bun.serve` binds `0.0.0.0` (the default), not `127.0.0.1`.
- `PROXY_ORIGIN` is used in `rewriteLocation` and `carryWalkthroughParams`.
- The proxy injects the runner into HTML responses and rewrites upstream
  redirects.
- `/walkthroughs/<name>.json` rejects names outside `[a-z0-9-]`.

If the proxy needs a small change to honor `PROXY_ORIGIN` or to bind publicly,
make it in this repository and commit it.

---

## 5. Optional but recommended: make the walkthrough use the Neon branch

Today `demo/src/lib/db.ts` reads and writes `demo/data/db.json`. The Neon branch
is created but unused. To make the walkthrough prove the branch, add a
Postgres-backed document store behind `DATABASE_URL` and keep the JSON file as
the local fallback.

The smallest change that preserves the current data layer:

```ts
// demo/src/lib/db.ts (sketch)
import postgres from "postgres";

const sql = process.env.DATABASE_URL
  ? postgres(process.env.DATABASE_URL, { max: 1, prepare: false })
  : null;

const TABLE = "orbit_state";
const ROW_ID = "orbit";

async function ensureTable() {
  if (!sql) return;
  await sql`
    create table if not exists orbit_state (
      id text primary key,
      data jsonb not null,
      updated_at timestamptz not null default now()
    )
  `;
}

export async function readDb(): Promise<Database> {
  if (!sql) return readDbFile();
  await ensureTable();
  const rows = await sql<{ data: Database }[]>`
    select data from orbit_state where id = ${ROW_ID}
  `;
  if (rows.length === 0) {
    const db = createEmptyDb();
    await writeDb(db);
    return db;
  }
  return normalizeDb(rows[0].data);
}

export async function writeDb(db: Database): Promise<void> {
  if (!sql) return writeDbFile(db);
  await ensureTable();
  await sql`
    insert into orbit_state (id, data)
    values (${ROW_ID}, ${sql.json(db)})
    on conflict (id) do update
      set data = excluded.data, updated_at = now()
  `;
}

export async function mutateDb<T>(fn: (db: Database) => T): Promise<T> {
  if (!sql) {
    const db = readDbFile();
    const result = fn(db);
    writeDbFile(db);
    return result;
  }
  // Serialize writers with a row lock so two API routes cannot lose updates.
  return sql.begin(async (tx) => {
    const rows = await tx<{ data: Database }[]>`
      select data from orbit_state where id = ${ROW_ID} for update
    `;
    const db = rows.length ? normalizeDb(rows[0].data) : createEmptyDb();
    const result = fn(db);
    await tx`
      insert into orbit_state (id, data)
      values (${ROW_ID}, ${tx.json(db)})
      on conflict (id) do update
        set data = excluded.data, updated_at = now()
    `;
    return result;
  });
}
```

Then convert the call sites to `await`:

- `readDb()` → `await readDb()` in server components and route handlers.
- `mutateDb(fn)` → `await mutateDb(fn)`.
- `authenticate`, `createSession`, `getUserForToken`, `deleteSession` → async.
- `getCurrentUser` already awaits `cookies()`; add `await getUserForToken(...)`.
- `seedDatabase` in `proxy/src/server.ts` → `await seedDatabase(...)`.

Add `postgres` to `demo/package.json`. The seed endpoint can keep its current
behavior: it builds a fresh `Database` and calls `writeDb`, which replaces the
single row. The branch is then reset on every Restart.

When this works, change `.aikya/preview.yml`:

```yaml
database:
  required: true
  provider: neon
commands:
  install: bun install && bun run --cwd demo install
  migrate: bun run --cwd demo db:migrate
  seed: bun run --cwd demo db:seed
  build: bun run build:runner
  test: bun run typecheck
env:
  required: [DATABASE_URL]
```

Add the migration/seed scripts to `demo/package.json`. The migration creates
`orbit_state`; the seed writes the `workspace-with-data` scenario. Aikya passes
the branch `DATABASE_URL`, so the walkthrough's writes stay on the PR branch.

If this is too large for the first demo, skip it. The preview and walkthrough
still work; the branch is just not exercised yet.

---

## 6. Add a demo PR that proves the loop

The PR should change something visible and either update a committed spec or add
a new one. Keep it small.

Example:

1. Add a priority badge to the ticket detail page with
   `data-testid="ticket-priority-badge"`.
2. Add a step to `walkthroughs/create-ticket.json` that asserts the badge shows
   `Urgent`.
3. Or add `walkthroughs/ticket-priority.json` with 6–10 steps: open the ticket,
   change the priority, assert the badge, navigate back to the list, assert the
   row.

Rules from `AGENTS.md` still apply:

- Do not put runner code in `demo/`.
- Do not branch or push. Commit on `main`.
- Do not override the git identity.
- Do not commit generated output.
- Add stable `data-testid` names (`area-thing-action`).
- Run `bun run typecheck` and `bun run validate <name>` before finishing.

---

## 7. Verify locally

```bash
bun install
bun run --cwd demo install
bunx playwright install chromium
bun run dev
```

In another terminal:

```bash
curl http://localhost:4000/__walkthrough/health
bun run validate create-ticket
```

Then open:

```text
http://localhost:4000/?walkthrough=create-ticket
```

Press **Next** once per step. The runner should perform real clicks and typing,
and the report should be saved under `reports/`.

If the Neon adapter is in place, point `DATABASE_URL` at a scratch branch and
repeat; the writes should appear on that branch, not in `demo/data/db.json`.

---

## 8. What to report back to the Aikya session

Send these facts:

1. The final `.aikya/preview.yml` and `.aikya/walkthrough.yml`.
2. The spec name that the demo PR uses, and whether it is committed or
   generated.
3. Whether the Neon adapter is in place (`database.required: true`) or deferred.
4. Any proxy changes needed for `PROXY_ORIGIN`, `0.0.0.0`, or health.
5. The exact `validate` command and its expected base URL.
6. Any missing `data-testid` values the generator would need.
7. The commit SHA of the demo PR head.

---

## 9. Paste-ready prompt

Use this if the baseline session needs a single instruction:

> Aikya is adding deployed previews with guided walkthroughs. In this repository,
> add `.aikya/preview.yml` and `.aikya/walkthrough.yml` exactly as described in
> the handoff doc, verify the proxy routes and `PROXY_ORIGIN` behavior, and add a
> small demo PR that changes a visible ticket flow plus a walkthrough spec.
> Keep the runner out of `demo/`, commit on `main`, use the repository git
> identity, and do not push. Run `bun run typecheck` and
> `bun run validate <name>`. If the Neon adapter is feasible, add the
> `DATABASE_URL`-backed JSONB store and report whether `database.required` can
> be true; otherwise leave it false and say so.
