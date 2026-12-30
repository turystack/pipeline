<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/pipeline</h1>
  <p>Generates a Turystack repository's GitHub Actions workflows from one typed declaration.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/pipeline"><img src="https://img.shields.io/npm/v/@turystack/pipeline" alt="npm version" /></a>
    <a href="https://github.com/turystack/pipeline/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/pipeline/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/pipeline/actions/workflows/tests.yml"><img src="https://github.com/turystack/pipeline/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/pipeline/actions/workflows/build.yml"><img src="https://github.com/turystack/pipeline/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/pipeline/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/pipeline/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/pipeline">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/pipeline">npm</a> ·
    <a href="https://github.com/turystack/pipeline/issues">Issues</a>
  </p>
</div>

## What it solves

- **One declaration:** `pipeline/pipeline.ts` lists the apps, the domains and the packages.
- **A check against drift:** it fails when the YAML and the declaration disagree.
- **Only what changed runs:** `affected` reads which projects a change touches.
- **Deploy workflows** read from `infra/infra.ts`.

## Installation

```bash
pnpm add -D @turystack/pipeline
```

`turystack create` installs it and writes the declaration; `add domain` and
`add audience` add their project to it and regenerate.

## Usage

```ts
// pipeline/pipeline.ts
import { definePipeline } from '@turystack/pipeline'

export default definePipeline({
  apps: [
    { kind: 'api', name: 'api' },
    { kind: 'spa', name: 'console' },
    { kind: 'docs', name: 'blueprint' },
    { kind: 'next', name: 'landing' },
  ],
  baseBranch: 'main',
  domains: [{ name: 'iam' }, { name: 'order' }],
  node: '24',
  packages: [{ name: 'web-ui' }, { name: 'theme', unitTests: false }],
  pnpm: '10.34.10', // exact: with '10' a run takes the newest, published a minute ago or not
  project: 'acme',
  services: { postgres: '16-alpine' },
})
```

### Turning something off

Every app, domain and package takes `enabled` (`true` when left out), and so
do the two workflows a project may do without:

```ts
apps: [{ enabled: false, kind: 'docs', name: 'blueprint' }],
workflows: { nightly: { enabled: false }, rollback: { enabled: false } },
```

- **A project off** stays declared — `check` still asks for its folder — and
  runs nothing of its own: its Unit Tests, App Build, E2E, deploy and rollback
  stay in the list under their names, with `if: ${{ false }}`, so GitHub shows
  them as skipped. It has no place in the affected list, and no job waits for it. The jobs that
  cover the whole repository still see it: Package Build compiles every domain
  and package, since an app that is on may import one that is off, and Static
  Checks and Pattern Gates read every folder. A change in it still affects the
  projects that depend on it.
- **An app off here is off in `infra/infra.ts` too** (`amplify({ enabled: false, … })`);
  while the infra still deploys it, `check` fails and names the entry to
  change. The other way round is accepted: an app off only in the infra is
  tested and built, and its deploy, smoke and E2E Full are the disabled ones.
- **The API off** while an E2E suite or a native app that calls it is on is
  refused, by `generate` as by `check`.
- **The tests off** (`checks: { e2eTests: { enabled: false }, unitTests: {
  enabled: false } }`), in a pull request and in Main, every project's at once:
  the jobs stay listed as skipped and nothing waits for them, so a commit is
  built and deployed with no test behind it. Static Checks, Pattern Gates and
  the E2E Smoke of a deploy still run.
- **A workflow off** stays in the Actions list with every job disabled and no
  schedule. Without Rollback, the Release loses the guard that
  waits for one. Pull Request, Main and Release cannot be turned off.

### The first failure stops the run

In a pull request and in Main, a check (Static Checks, Pattern Gates, Unit
Tests, E2E Tests) or an App Build that fails cancels what is still running: the
commit has to change anyway. GitHub shows that run as cancelled; Discord still
gets the failure, with the job and the step. `failFast: false` lets each run to
its end, to see all that is wrong at once. The Nightly always runs everything,
and a pull request from a fork has a token that cannot cancel. A deploy is never
cancelled halfway: an app that fails lets the others finish.

### What the E2E Tests need beyond `.env.example`

```ts
e2e: {
  generated: ['PAYMENTS_WEBHOOK_SECRET'],
  secrets: { PAYMENTS_SECRET_KEY: 'PAYMENTS_TEST_SECRET_KEY' },
},
```

`secrets` maps a variable to the repository secret it comes from: an outside
service's test-mode key, never a stage's. `generated` gets a random value each
run. Only names are written; a value there is refused.

Each app lives in `apps/<name>`, but the `docs` app: it lives in the
blueprint's folder, the root `package.json`'s `turystack.blueprint` —
`blueprint/` at the root by default, `apps/blueprint/` when only that folder
exists, as in a project made before the blueprint moved to the root
(`resolveBlueprintFolder`, the rule the gates and `@turystack/infra` read).
The CLI resolves it before it renders, so the workflows build, test and
watch that folder, `check` holds it to a `package.json`, and `affected` reads
a change in it as that project's; the job names keep the app's name.

`services` names the containers a domain's tests (their database cases,
on `TEST_DATABASE_URL`) and the E2E Tests on the local target run against, by image tag. `turystack create` declares
Postgres alone. DynamoDB is what `turystack add dynamodb` adds
(`dynamodb: '2.5.2'`: `amazon/dynamodb-local`, with `DYNAMODB_ENDPOINT` and
`AWS_REGION`); Redis is what `turystack add redis --for …` adds
(`redis: '9.1.4-alpine'`: `valkey/valkey`, the image of the compose and the
engine of a stage, with `REDIS_URL`). A service left out is neither
started nor named in any job.

`floci` is the `floci/floci` tag the repository's `docker-compose.yml` pins
(`floci: '2.5.0-compat'`, as `turystack create` writes it): the local AWS a
running app always publishes to. Declared, the E2E Tests run where a
developer does — `pnpm docker:up` starts the repository's compose, Postgres
and Floci with its ready hooks (the bucket, the verified sender), and the
Lambda containers Floci starts through the runner's Docker socket join the
compose network beside Postgres. A service container could not do it:
GitHub starts those before the checkout, so they cannot mount the hooks,
and the functions Floci starts on the compose network would not reach a
job's service containers. The job starts no service container and sets no service variable — the
compose runs every local service and `.env.example` names their addresses,
as on a developer machine — and runs no `infra:local`: the suite's target
provisions its own workers stage (`nestjs-events local --stage e2e`) with
the functions on the E2E database. On a failure it prints the compose's
logs and the Lambda containers' (`floci-aws-…`). `check` fails when the
compose pins another Floci tag (a registry prefix or a digest is the same
pin), when it runs Floci and `floci` is not declared, when it runs another
version of a declared Postgres, DynamoDB or Redis than a domain's tests do,
or when the root `package.json` has no `docker:up`.

```bash
turystack-pipeline generate              # writes .github/workflows/*.yml
turystack-pipeline check                 # exit 1 on any drift
turystack-pipeline affected --base origin/main
turystack-pipeline lint --base origin/main
```

- **`generate`** writes every workflow the declaration renders, each opening
  with `# generated — do not edit`, and deletes a generated workflow it no
  longer renders. The output is byte-for-byte the same for the same
  declaration.
- **`check`** fails when a generated workflow is missing, edited by hand or
  stale; when `.github/workflows` holds a workflow without that header —
  every workflow is generated (`ARC-TOP-9`), so its work belongs in the
  declaration and the file is deleted (`generate` never deletes it for you);
  when a folder of `apps/`, `domains/` or `packages/` with a `package.json`
  is not in the declaration, or the declaration names a folder that is not
  there; and when a domain lacks `test:coverage`, the script its Unit Tests
  job runs. The gate `pipeline-in-sync` of
  `@turystack/proof-mode-gates` runs it.
- **`affected`** lists the project folders changed since the base and every
  project that depends on them. The changed files come from
  `git diff --name-only --no-renames`, so a file moved between two projects
  affects both; pnpm only answers who depends on them
  (`pnpm --filter "...{./<folder>}"`). A change in
  `.board/` affects the blueprint; any other change outside the project folders
  affects every project; a Markdown file at the root affects none. In a
  workflow it writes `projects=<json>` to
  `GITHUB_OUTPUT`.

An app of kind `next` is a Next.js app Amplify builds, one of `pages` in
`infra/infra.ts`: `apps/<name>`, unit tests (unless `unitTests: false`) and the
build in the pull request, a deploy and a rollback of its own. It has no E2E
suite here — those jobs read the API — so `e2eTests: true` is refused.

An app of kind `api`, `spa` or `workers` has an E2E suite against a stage
unless it is declared with `e2eTests: false` (a `docs` app has none unless
declared `e2eTests: true`): `test:smoke`, which E2E Smoke runs after every
deploy, and `test:e2e:full`, which E2E Full runs every night. An `api` and
an `spa` run the same suite on the local target too, in E2E Tests:
`test:e2e:smoke`, the critical cases alone, in every pull request and every
push to the base branch; `test:e2e`, every case, every night — the API
started inside the job; for a site, the API's local target started by its
Playwright config and every site built in the job and previewed. The suite
lives in `<app>/e2e/` for the API and every site alike — the API's
`apps/<api>/e2e/<audience>/<domain>/<resource>.e2e.test.ts` with
`apps/<api>/e2e/support/`, never under `src` — and writes its report to
`<app>/e2e-results/`; the jobs run the app's scripts and name no test file. `check` holds the flag to the scripts: a declared app missing one, and an
app with them declared `false`, both fail. `turystack create` writes the API and every
SPA with their suites — the API's over HTTP (Vitest), each SPA's in a browser
(Playwright, `@turystack/frontend-config/e2e`) — and `add audience` its app
the same way.

A domain's tests hold its unit cases and its database cases in the same
files (`withDatabase` of `@turystack/nestjs-testing/database`), so its
`Unit Tests · <domain>` job starts the declared service containers and runs
`test:coverage` once — there is no separate integration job and no
coverage merge.

Two projects whose job would carry one name — `domains/billing` and
`packages/billing` are both `Unit Tests · billing` — are refused: rename one
folder. The domain that joins the others keeps the `~` of its folder in the
declaration (`{ name: '~orchestration' }`); its job drops it, since GitHub
refuses a `~` in a job id: `Unit Tests · orchestration`.

`pipeline/pipeline.ts` is imported by Node with its types stripped, so it
needs Node 22.18 or later.

## Overview

Generates a Turystack repository's GitHub Actions workflows from one typed
declaration, `pipeline/pipeline.ts` — and, for the deploy, `infra/infra.ts`
— and fails when the YAML and the declarations disagree.

Documentation: https://tury.dev/libs/pipeline

## What it generates

`pull-request.yml` — **Pull Request**, stages 1 to 9 of roadmap 29. Every
job name is English, every word capitalised; a per-project job ends in
` · <project>`.

| Job | Runs |
|---|---|
| Setup | checkout, pnpm, Node, `pnpm install --frozen-lockfile`, the pnpm store cached by the lockfile |
| Affected Projects | `turystack-pipeline affected`, read by every job after it |
| Package Build | `domains/*` and `packages/*` in graph order, from a clean checkout — no build output is restored from another commit; the `dist` is handed to the later jobs |
| Static Checks | Biome (the files the change touched; the whole project when a Biome config, or the version of Biome or of a config package, changed) · Typecheck · Contract Sync (regenerates the OpenAPI documents and each `~sdk`, the E2E suite's included, fails on a diff) · Pipeline Sync |
| Pattern Gates | `turystack-proof structure` |
| Unit Tests · `<project>` | `test:coverage` — the per-file floor on — of each affected app, package and domain, one run; a domain's job starts the declared service containers (Postgres; DynamoDB local and Redis only when declared) with `TEST_DATABASE_URL` for its database cases; uploads `<project>/coverage` as `coverage-unit-tests-<group>-<name>` |
| E2E Tests · `<api>` | `test:e2e:smoke` of the affected API: the critical cases of its E2E suite (every case, `test:e2e`, in the Nightly, with 60 minutes), against the API its own setup starts in the job on the declared service containers, with their variables — `E2E_DATABASE_URL` a `<api>_e2e` database the setup creates, migrates and seeds; `.env.example` copied for the shape, `ACCESS_SECRET` and `TEST_API_KEY` minted for the run; with `floci` declared, on the repository's compose instead (`Start Local Services`: `pnpm docker:up`; every local service and Floci, the addresses of `.env.example`, no service container, 25 minutes, the compose's and the Lambda containers' logs on a failure); uploads `e2e-results` as `e2e-tests-app-<api>` |
| E2E Tests · `<spa>` | `test:e2e:smoke` of a site: the `@smoke` cases of its Playwright suite (project `local-smoke`; every case, `test:e2e`, in the Nightly), against the API's local target (`e2e:serve`, the same database and services as the API's E2E Tests) and every site built (`Build Sites`) and behind `vite preview`, in Playwright's Chromium (`Install Browsers`); runs when the site, the API or any site changed; uploads `e2e-results` as `e2e-tests-app-<spa>` |
| App Build · `<app>` | the build of each affected app, after Package Build and every check; nothing is published |
| Pull Request Result | one required check: fails when any job failed or was cancelled |
| Notify Discord | posts a failure, see [Notices on Discord](#notices-on-discord) |

A per-project job not affected by the change is skipped.

The coverage floor holds once per project, on one run of its tests: unit and
database cases together; E2E never counts. `concurrency`
cancels the previous run of the same pull request; the token reads the
repository and nothing else.

## The deploy workflows

With `infra/infra.ts` — the declaration of `@turystack/infra` — the
generator also writes the four deploy workflows, and the Pull Request gains
**Infra Preview** and an **Infra Sync** step. The pipeline reads where each
app goes from that file instead of keeping a copy; `check` fails when an app
of kind `api`, `spa`, `docs`, `next` or `workers` has no entry there, an entry
deploys an app the pipeline does not declare, declares as another kind or has
with `enabled: false`, or
a repository with deployable apps has no `infra/infra.ts` at all
(`ARC-TOP-10`). Without it only `pull-request.yml` is written.

Every AWS step assumes a role through GitHub's OIDC token — no key is stored:
`<stage>-<project>-deploy` in a deploy job, which names the stage's
environment (`dev`, `stg`, `prd`); `<stage>-<project>-tests` in a job that
runs a suite's code — E2E Smoke, E2E Full, the Test Sweeper —
which names the stage's test environment (`dev-tests`, `stg-tests`,
`prd-tests`); `<project>-preview` (read-only) in Infra Preview. The test role
reads the suite's parameters by name and invokes the stage's handlers, and
deploys nothing: a dependency the suite installs never holds the deploy role,
whose token names another environment. Each role trusts its environment and
only the workflows that need it, read at their ref (`job_workflow_ref`, see
`@turystack/infra`, "Who may assume a role"); a test in this package checks
every generated job against that table. The account comes from the
repository variable `AWS_ACCOUNT`. Every `turystack-infra` call that acts on a
stage passes `--stage`.

| Workflow | Trigger | Jobs |
|---|---|---|
| `pull-request.yml` | a pull request | the table above · `Infra Preview` (comments `turystack-infra preview` and `nestjs-events diff` on the pull request; the only job with `pull-requests: write`; skipped for forks) |
| `main.yml` | a push to the base branch | the checks of the affected projects · `App Build · <app>` for **every** deployable app, storing its artifact under the commit's sha, once (the API's image in ECR, immutable tags, and with `runtime: 'serverless'` in any stage its functions, cut by `nestjs-serverless build`; the rest in the artifacts bucket, written with `If-None-Match` — a second build of the commit fails instead of replacing it; the blueprint's and a page's build only proves it builds, with no role) · `Deploy · Infra` → `Deploy · Database Migration` → `Deploy · Database Seed` (when the API declares `seed`) → `Deploy · <api>` (waits for `/health`) → `Deploy · <workers>` (with `realtime`, then the authorizer: `deploy-realtime` from the same workers artifact — until it runs every connect is refused) ∥ `Deploy · <site>` ∥ `Deploy · <blueprint>` ∥ `Deploy · <page>` (Amplify builds the run's commit; each job waits up to 50 minutes) → `Record Deployment` → `E2E Smoke · <app>` of every deployed app with an E2E suite, side by side (in `dev-tests`, under the test role), all in `dev` |
| `release.yml` | by hand, with a version (see "A Release") | `Resolve Version` · the same deploy into each stage of the project's own (`Qa …`), one after the other, then into `stg` (`Staging …`), and, once every staging smoke passed, into `prd` (`Production …`). Nothing of the web is built: the artifacts of the version's commit are promoted — but the blueprint and the pages, which Amplify builds from that commit in each stage, and each native app, built for `stg` and `prd` from that commit (see "Native apps") |
| `nightly.yml` | 05:00 UTC, or by hand from the base branch | every project whether it changed or not: `Dependency Audit`, `Unit Tests · <project>`, `E2E Tests · <app>` of the API and each site, every case on the local target, `E2E Full · <app>` of every app with an E2E suite against `dev`, `Infra Drift · dev/stg` (deploy role), `Test Sweeper · dev/stg/prd` (test role), `Nightly Result` |
| `rollback.yml` | by hand, with a stage (a fixed choice) | `Resolve Artifact` (the deploy before the current one) → `Rollback · <piece>` for the API, each site, the workers (and the realtime authorizer, with `realtime`) the blueprint and each page, from that commit's artifacts (these two: Amplify builds that commit) → `Record Deployment --rollback` |

### A Release

**Run workflow** on `release.yml`, from the base branch, with the version
(`v1.4.0`, or `v1.4.0-rc.1`). That click is the decision: nothing asks again
before `prd`, and whoever may write to the repository may press it.

`Resolve Version` runs first, with no AWS role, and every other job checks out
and deploys the commit it answers, never the one the run started on:

- a new version is the base branch's commit of the click, tagged by the job;
- a version that exists is its tag's commit, which must be on the base branch;
- either way Main must have passed on that commit.

Any other branch, text that is not a version, or a commit Main has not passed
on ends the run there, with what to do; no tag is left behind and no notice
is sent.

`Deploy · Database Migration` has one step per migration the API names in
`infra/infra.ts`, **Migrate Postgres** then **Migrate DynamoDB**, so a failure
says which one; a project without DynamoDB has only the first. With `migrate`
as one command the step is `Run Migration`.

`Deploy · Database Seed` runs the API's `seed` between the migration and the
API, so the new version starts with the records it needs. A project without
`seed` in `infra/infra.ts` has no such job.

Before `Deploy Workers`, `Release Stale Lock` frees the lock SST leaves when the
machine of an earlier deploy dies in the middle. One still within a deploy's
time stops the job, which says whose it is.

Deploys never cross, and a Rollback never waits. Main holds the group
`deploy-dev`, a Rollback `deploy-<stage>` (a Rollback of `dev` waits for
Main), the Release `release`. The Release and a Rollback are kept apart by
a guard, not a shared group: in one group GitHub keeps a single pending run
and cancels the pending one before it ("Control the concurrency of workflows
and jobs"), so a Rollback queued behind a Release could be dropped by the
next one, and would wait for the Release's smoke during an incident.

So every job that deploys starts with `refuseWhileRunning` (and reads
Actions, `actions: read`) — every one, because re-running a failed job
re-runs it and the jobs after it, not the ones before ("Re-running
workflows and jobs"):

- a Rollback job fails, with a message, while a Release is queued,
  requested, pending or in progress (`gh run list --workflow release.yml
  --status …`): cancel the Release, then run the Rollback again;
- a Release job that deploys a stage fails while a Rollback is
  queued, requested, pending, waiting or in progress: let it finish, then
  re-run the failed jobs.

The check is not atomic: two runs that start in the same seconds both pass
it; Pulumi's stack lock still fails a second `up` ("the stack is currently
locked"), not a second `deploy-api`.

The GitHub environments, which `turystack-infra bootstrap` creates and
converges (`@turystack/infra`, "The repository's side"), are `<stage>` and
`<stage>-tests` of each declared stage, limited to the base branch. The `prd`
role trusts `release.yml` and `rollback.yml` read there, and no other workflow
or branch. The roles are `@turystack/infra` 2's: run `turystack-infra
bootstrap` after updating it, or a Release is refused them.

`infra/infra.ts` names the same base branch (`baseBranch`, `main` by
default): `check` fails when the two differ, since the roles trust the
workflows of that branch.

The Test Sweeper posts `{}` as JSON to `/api/v1/test/sweeps` (the route
validates a JSON body; a POST with none is refused with 400). `curl
--fail-with-body` fails the job on any error status and prints the answer: a
sweep that leaves anything behind answers 500 `testing.sweep_incomplete` with
its report, which then reads in the job's log, fails the Nightly and is
kept as `test-sweep-<stage>` for the notice.

An E2E job assumes the stage's test role, builds the packages its app imports (`pnpm --filter
"./apps/<app>^..." run build` — a Release run has no Package Build to
download), reads the stage with `turystack-infra env` — `API_URL`,
`TEST_API_KEY` and the address of every site — runs with `STAGE` set, so
the suite's production edge knows where it is — a web app's job first
installs Playwright's Chromium and the system libraries it needs
(`pnpm exec playwright install --with-deps chromium`, in the app's folder,
at the version the app pins) — and uploads
`apps/<app>/e2e-results` (JUnit, the flaky cases of a retried run, a web
suite's traces) as `e2e-smoke-<stage>-app-<app>` or
`e2e-full-<stage>-app-<app>`, whatever the outcome.

A workers app's suite has the same two scripts: each flow seeds through the
test audience, invokes one deployed handler directly under the stage's test role
(which the E2E jobs assume before the suite runs, and which may invoke the
stage's functions and nothing else of them), and asserts the rule
(roadmap 01). The invoker roadmap 01 puts in `@turystack/nestjs-events/testing`
does not exist yet, `turystack create` generates no workers app and there is
no `add workers`, so the jobs appear only once `pipeline/pipeline.ts`
declares an app of kind `workers` — with those scripts, or `check` fails —
and `infra/infra.ts` deploys it.

### Declared stages

The deploy workflows follow `stages` of `infra/infra.ts` (`dev`, `stg` and
`prd` by default). A stage the project names (`qa`) goes where `stg` does:
the Release deploys it before staging, the Nightly checks it, Rollback offers
it. Main alone deploys `dev`. With `stages: ['prd']`:

- **Main** checks and builds every app, and its App Build stores the
  artifacts under the `prd` deploy role (environment `prd`, the build stage
  of `@turystack/infra`); no job deploys and its concurrency group is
  `main`. A native app's `dev` release is not built.
- **Release** has no `Staging …` job: `Resolve
  Version`, then `Production …`. Without `prd` it ends at
  the last stage's smoke; with only `dev`, `release.yml` is not
  rendered (and `generate` deletes it).
- **Nightly** runs every case on the local target whatever the stages, E2E
  Full on `dev`, the Test Sweeper on every declared stage, and Infra Drift on
  each but `prd`, whose deploy role trusts no schedule.
- **Rollback** offers only the declared stages; the **Pull Request** has
  no Infra Preview without `dev`.

When any declared stage runs the API (or Postgres) on the host
(`apiArchitecture` is `arm64`), the API's App Build runs on
`ubuntu-24.04-arm`, so `turystack-infra image` builds the Graviton image
natively.

## Notices on Discord

Every workflow ends in `Notify Discord`, which runs `turystack-pipeline
notify`. Each channel has its own webhook, a repository secret:

| Channel | Secret | What it gets |
|---|---|---|
| `#production` | `DISCORD_WEBHOOK_PRODUCTION` | a smoke that failed after the deploy; a version or a rollback that failed |
| `#deploys` | `DISCORD_WEBHOOK_DEPLOYS` | `main` ready for production, a published version, a rollback done |
| `#pipeline` | `DISCORD_WEBHOOK_PIPELINE` | a pull request that failed, `main` broken or back, the night, test data left behind |

A job gets the address of its own channels only.

Two more channels are posted to by AWS, not by a workflow: `#alerts`, the
alarms, and `#budget`, what the account spends (`@turystack/infra`). Their
addresses are secrets here too, `DISCORD_WEBHOOK_ALERTS` and, with `budget()`
in `infra/infra.ts`, `DISCORD_WEBHOOK_BUDGET`: `Deploy · Infra` writes them to
SSM before `up`. A missing one leaves what SSM has, and the log says so. An
environment secret of the same name gives a stage a channel of its own.

Choose the language:

```ts
definePipeline({
  // …
  notifications: { locale: 'pt-BR' }, // 'en' by default
})
```

| Message | When |
|---|---|
| PR #42 failed | a job of a pull request failed: the jobs, the step each one stopped at, the author |
| main is broken · main is back to normal | a push failed; the first that passes after it |
| main is ready for production | a push that passed, with `prd` declared and `release.yml` on: the latest version, the commits since it and the link to Run workflow |
| v1.2.0 is in production | what was deployed and the commits since the version before |
| v1.2.0 was not published · is only partly in production | what is in, what is not, the step that failed |
| Production has a problem after v1.2.0 | only the smoke failed: its scenarios and the link to Rollback |
| Production is back on v1.1.0 · The rollback of production failed | from which version to which, and who asked |
| The nightly run failed | tests, drift or the dependency audit |
| Test data was left in production | what the sweep could not remove, per stage |

A pull request or a night that passed posts nothing, and neither does a run
somebody cancelled — but a Release or a Rollback, which may have
stopped halfway.

- **It never fails the run.** Without a channel's secret the job says so,
  for that channel, and ends well; so it does when Discord answers an error. The address is never in a
  log.
- **It needs no AWS.** The secrets are GitHub's, so a notice leaves even when
  what failed is the way into the account — or the lockfile: its install does
  not insist on it.
- **What somebody else wrote** — a pull request's title, a commit's message —
  reaches the command as a variable, and Discord as plain words that mention
  nobody.
- A pull request from a fork, or by Dependabot, gets no secret and posts
  nothing.

Every text is in `src/notify/messages.ts`, one entry per kind and language.

## Native apps

An app of kind `ios` or `android` (`apps/<app>-ios`, `apps/<app>-android`)
is a native one (roadmap 29, §3), declared with its `identifier` — the
bundle id or application id in `prd`, reverse DNS:

```ts
{ identifier: 'com.acme.customer', kind: 'ios', name: 'customer-ios' }
```

Its jobs run on its platform's runner — `macos-latest` for iOS,
`ubuntu-latest` with the JDK (Temurin 21, Gradle's cache) for Android. In a
pull request and in Main they run only when the app or the API changed,
since the API's folder holds the OpenAPI documents Molda reads. No web job
waits for one.

A native binary carries its stage's config, so — unlike the web, the API
and the workers, built once and promoted — it is built once per stage from
the same commit: Main builds `dev`, the Release builds `stg` and `prd` from
the version's commit. Each stage's build gets its own identifier
(`<identifier>.dev`, `<identifier>.stg`, `<identifier>`), so the three
install side by side and each store record takes one stage's builds.

| Job | Workflow | Runs |
|---|---|---|
| Static Checks · `<app>` | Pull Request, Main | Contract Sync — `molda generate` in the app, failing on any diff of its folder (the generated client is committed) — then the app's `lint` script |
| Unit Tests · `<app>` | Pull Request, Main, Nightly (every app) | the app's `test` script; none when declared `unitTests: false` |
| App Build · `<app>` | Main | the `dev` release (below), sent to TestFlight (`Upload To TestFlight`) or the Play internal track (`Upload To Play Internal Track`) |
| Staging App Build · `<app>` | Release | the `stg` release, beside the staging deploy; stored, not published; `prd` waits for it |
| Production App Build · `<app>` | Release | once staging passed, the `prd` release, sent to App Store review (`Submit For App Review`) or a draft on the Play production track (`Upload To Play Production Draft`) |

A release job, under its stage's deploy role and environment: reads the
stage's `API_URL` from SSM (`turystack-infra env`), installs the stage's
signing (`turystack-infra mobile signing`), runs `build:release` with
`STAGE`, `APP_IDENTIFIER` (the stage's identifier) and `BUILD_NUMBER` (the
run's number), stores what it wrote in `apps/<app>/release` under
`<stage>/<platform>/<version>+<run number>/` of the mobile artifacts bucket,
each file once (`turystack-infra mobile upload`), and — in `dev` and `prd` —
installs Ruby 3.3 (`ruby/setup-ruby`) and fastlane 2.241.2 and publishes
(`turystack-infra mobile publish`: fastlane `pilot`, `deliver` or `supply`
with the stage's store credentials; see `@turystack/infra`, "Signing and
publishing a native app").

fastlane is pinned to 2.241.2, published on RubyGems on 2026-10-26 — the
newest release at least two weeks old on 2026-11-24 (2.242.0 is of
2026-11-16). It is installed with `gem install fastlane --version 2.241.2`
rather than from a Gemfile and its lock: the repository has no Ruby
project, and a lock no one resolved would pin nothing. Its own
dependencies resolve within fastlane's constraints on each run; a
committed `Gemfile.lock` would pin them too, once a generated native app
carries one.

The scripts hold the commands only the app knows — its scheme, its module:

| Script | iOS | Android |
|---|---|---|
| `lint` | the build with warnings as errors | `./gradlew lint`, warnings as errors |
| `test` | `swift test` of the packages, the UI tests on a simulator | `./gradlew test`, the Compose tests on Robolectric |
| `build:release` | `xcodebuild archive` and `-exportArchive` into a signed `.ipa` in `release/`, with the stage's `xcconfig` (its API, its bundle id) | `bundleRelease` into a signed `.aab` in `release/`, with the stage's flavor (its API, its application id) |

`check` fails when a native app's `package.json` lacks one of the scripts
its jobs run (they run without `--if-present`), has a `test` script while
declared `unitTests: false`, has no `molda.config.ts`, or has a `version`
that is not `<major>.<minor>.<patch>` — the version both stores show and
the bucket keys the build under. A native app without an `identifier` is
refused, and so is an `identifier` on any other kind. A native app has no
E2E suite yet (`e2eTests: true` is refused) and no entry in
`infra/infra.ts`.

The Rollback does nothing for a native app: a store build cannot be taken
back — App Store Connect and Play accept only a higher build number, and
what users installed stays installed — so the fix of a native release is
a new version. `turystack create` generates no native app yet; the jobs appear
once `pipeline/pipeline.ts` declares one.

Not exercised for real yet: no workflow has run on GitHub and no stage has
been deployed.

## Architecture

`definePipeline` also records the declaration for the project's architecture
document; `@turystack/pipeline/architecture` reads it back as plain data:

```ts
import { describeArchitecture } from '@turystack/pipeline/architecture'

describeArchitecture()
// [{ section: 'pipeline', source: '@turystack/pipeline', version: 1,
//    items: [{ id: 'workflow:main', kind: 'workflow', name: 'Main', file: 'main.yml',
//              trigger, projects: 'affected', requires: 'infra', stages: ['Setup', …] },
//            { id: 'app:api', kind: 'app', appKind: 'api', directory: 'apps/api',
//              unitTests: true, e2eTests: true },
//            { id: 'domain:iam', … }, { id: 'package:web-ui', … }, …],
//    meta: { project, baseBranch, node, pnpm, services } }]
```

Every workflow the generator writes, with what starts it and the stages it
runs, and every project the declaration names with the jobs it gets
(defaults resolved; `enabled: false` on one that is off), sorted by id. Nothing is read from the environment.
The record lives on `globalThis` under
`Symbol.for('@turystack/pipeline:architecture')`; the last `definePipeline`
wins, and no call means no section. `pipeline/pipeline.ts` is not imported
by an app at boot: the project's architecture collector imports it as a root
of its own.

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/pipeline**

## Development

```bash
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/pipeline/blob/main/LICENSE) © Turystack
