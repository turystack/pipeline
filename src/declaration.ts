import type { MobilePlatform, Stage, WorkflowId } from '@turystack/infra'

import { recordPipelineArchitecture } from './architecture.js'
import { NOTICE_LOCALES, type NoticeLocale } from './notify/messages.js'

/**
 * How an app is delivered, which decides what its jobs run.
 *
 * - `api` — the Nest API: unit tests, a build. Deployed to ECS Fargate.
 * - `workers` — the Lambda handlers: unit tests, a build. Deployed by SST.
 * - `spa` — a Vite app: unit tests, a build. Deployed to S3 and CloudFront.
 * - `docs` — the blueprint: a build. Deployed to Amplify.
 * - `next` — a Next.js app with a server, one of the infra's `pages`: unit
 *   tests, a build. Deployed to Amplify.
 *
 * Where each of these five goes is `infra/infra.ts`'s to say.
 * - `ios`, `android` — a native app (roadmap 29, §3): its jobs run on a
 *   macOS runner (iOS) or a Linux one (Android), only when the app or the
 *   contract it reads changed; Main signs its release and stores it in the
 *   mobile artifacts bucket. `infra/infra.ts` deploys none.
 */
export type AppKind =
	| 'android'
	| 'api'
	| 'docs'
	| 'ios'
	| 'next'
	| 'spa'
	| 'workers'

export const APP_KINDS: readonly AppKind[] = [
	'android',
	'api',
	'docs',
	'ios',
	'next',
	'spa',
	'workers',
]

/** The kinds whose jobs run on Linux with the web's steps. */
const WEB_KINDS: readonly AppKind[] = [
	'api',
	'docs',
	'next',
	'spa',
	'workers',
]

/** The native kinds: an app of one of these is built on its own runner. */
export const NATIVE_KINDS: readonly AppKind[] = [
	'android',
	'ios',
]

export type PipelineApp = {
	/**
	 * `false` keeps the app declared and renders no job for it: no checks of
	 * its own, no build, no deploy, no E2E. On by default. An app
	 * `infra/infra.ts` deploys is turned off there too.
	 */
	enabled?: boolean
	/**
	 * Whether it has an E2E suite against a stage: `test:smoke` (E2E Smoke,
	 * after every deploy) and `test:e2e:full` (E2E Full, every night) in its
	 * `package.json`. Defaults to true for `api`, `spa` and `workers`, false
	 * for `docs`; `turystack-pipeline check` fails when the scripts and this
	 * flag disagree. A native app has none (roadmap 29, §3: the mobile E2E
	 * comes later) and neither has a `next` one, whose suite would read an API
	 * it may not have, so `true` there is refused.
	 */
	e2eTests?: boolean
	/**
	 * A native app's bundle id (iOS) or application id (Android) in `prd`,
	 * reverse DNS (`com.acme.customer`); `dev` and `stg` build it with
	 * `.dev` and `.stg` after it ({@link nativeStageIdentifier}), so the
	 * three install side by side and each store record takes one stage's
	 * builds. Required for `ios` and `android`, refused on any other kind.
	 */
	identifier?: string
	kind: AppKind
	/** The folder under `apps/`. */
	name: string
	/** Whether it has unit tests to run. Defaults to true, except for `docs`. */
	unitTests?: boolean
}

export type PipelinePackage = {
	/** `false` renders no Unit Tests for it; Package Build still builds it for who imports it. */
	enabled?: boolean
	/** The folder under `packages/`. */
	name: string
	/** Whether it has unit tests to run. Defaults to true. */
	unitTests?: boolean
}

export type PipelineDomain = {
	/** `false` renders no Unit Tests for it; Package Build still builds it for who imports it. */
	enabled?: boolean
	/** The folder under `domains/`: `order`, or `~orchestration`, the one that joins the others. */
	name: string
}

/**
 * The containers the tests of the domains (their database cases) and the E2E
 * Tests on the local target run against, as image tags. A service left out is not
 * started, and no variable names it. `turystack create` declares Postgres
 * alone; DynamoDB is what `turystack add dynamodb` adds, and Redis is
 * declared by hand by a project that adopts it (roadmap 31, D.5 and item 21).
 */
export type PipelineServices = {
	/** `amazon/dynamodb-local` tag, e.g. `2.5.2`: starts it and sets `DYNAMODB_ENDPOINT` and `AWS_REGION`. */
	dynamodb?: string
	/**
	 * The `floci/floci` tag the repository's `docker-compose.yml` pins, e.g.
	 * `2.5.0-compat`: the local AWS a running app always publishes to. The
	 * E2E Tests then run on the repository's own compose (`pnpm docker:up`)
	 * as a developer machine does — Postgres and Floci with its ready hooks,
	 * the Lambda containers Floci starts through the runner's Docker socket
	 * on the compose network, beside Postgres — instead of service
	 * containers, with the addresses `.env.example` names. The suite's target
	 * provisions its own workers stage there. `check` fails when the compose
	 * file pins another tag, pins Floci while this is left out, or runs
	 * another version of a declared service than a domain's tests do.
	 */
	floci?: string
	/** `postgres` tag, e.g. `16-alpine`. */
	postgres?: string
	/** `valkey/valkey` tag, e.g. `9.1.4-alpine`: starts it and sets `REDIS_URL`. */
	redis?: string
}

/**
 * The variables of the E2E Tests on the local target that `.env.example`
 * leaves empty. No value is written here: only names.
 */
export type PipelineE2e = {
	/** Variables with a random value, a new one each run: what the app signs and the suite checks. */
	generated?: readonly string[]
	/**
	 * A variable and the repository secret it comes from, e.g.
	 * `{ PAYMENTS_SECRET_KEY: 'PAYMENTS_TEST_SECRET_KEY' }`: an outside
	 * service's test-mode key, never a stage's.
	 */
	secrets?: Readonly<Record<string, string>>
}

/**
 * `pipeline/pipeline.ts`: everything the workflows are generated from.
 *
 * Every project of the repository is named here — each app with its kind,
 * each domain, each package — so `turystack-pipeline check` can say which
 * folder has no pipeline, and the workflows depend on this file alone.
 */
export type PipelineDeclaration = {
	apps: readonly PipelineApp[]
	/** The branch pull requests target and `main.yml` deploys from. */
	baseBranch: string
	/**
	 * The blueprint's folder, repository-relative, where the `docs` app
	 * lives: the root `package.json`'s `turystack.blueprint` as the CLI
	 * resolves it (`resolveBlueprintFolder`) — `blueprint` by default,
	 * `apps/blueprint` in a project made before the blueprint moved to the
	 * root. Written by the loader, never in `pipeline.ts`; without it the
	 * `docs` app is `apps/<name>` like every other.
	 */
	blueprint?: string
	/**
	 * The tests a pull request and Main may do without, every project's at
	 * once: listed and always skipped, so a commit is built and deployed
	 * with no test behind it. The Nightly and the E2E Smoke of a deploy are
	 * not theirs to turn off.
	 */
	checks?: {
		e2eTests?: OptionalCheck
		unitTests?: OptionalCheck
	}
	/** The folders under `domains/`: Unit Tests each, on the declared services. */
	domains: readonly PipelineDomain[]
	/** What the E2E Tests on the local target read beyond `.env.example`. */
	e2e?: PipelineE2e
	/**
	 * Whether the first check or App Build that fails stops the run, in a pull
	 * request and in Main. Defaults to true; with `false` each runs to its end,
	 * to see all that is wrong at once. The Nightly always runs everything.
	 */
	failFast?: boolean
	/** The Node major the jobs run on. */
	node: string
	/**
	 * What the runs post to Discord, through the repository's secrets
	 * `DISCORD_WEBHOOK_PRODUCTION`, `DISCORD_WEBHOOK_DEPLOYS` and
	 * `DISCORD_WEBHOOK_PIPELINE`; a channel without its secret gets nothing.
	 */
	notifications?: {
		/** The language of the messages. Defaults to `en`. */
		locale?: NoticeLocale
	}
	packages: readonly PipelinePackage[]
	/**
	 * The pnpm the jobs install with: exact (`'10.34.10'`), so a release of
	 * pnpm never reaches a run by itself, or a major (`'10'`), the newest of it.
	 */
	pnpm: string
	/** The repository's name. */
	project: string
	services: PipelineServices
	/** The workflows a project may do without. Pull Request, Main and Release always run. */
	workflows?: {
		nightly?: OptionalWorkflow
		rollback?: OptionalWorkflow
	}
}

/** `enabled: false` keeps the workflow listed with every job disabled. On by default. */
export type OptionalWorkflow = {
	enabled?: boolean
}

/** The language the notices are written in. */
export function notificationLocale(
	declaration: Pick<PipelineDeclaration, 'notifications'>,
): NoticeLocale {
	return declaration.notifications?.locale ?? 'en'
}

export type OptionalCheck = {
	/** `false` lists its jobs and never runs them. */
	enabled: boolean
}

/** The tests `checks` may turn off. */
export const OPTIONAL_CHECKS = [
	'e2eTests',
	'unitTests',
] as const

/** The workflows `workflows` may turn off. */
const OPTIONAL_WORKFLOWS = [
	'nightly',
	'rollback',
] as const

/** Whether a workflow runs. */
export function isWorkflowEnabled(
	declaration: Pick<PipelineDeclaration, 'workflows'>,
	id: WorkflowId,
): boolean {
	const optional = OPTIONAL_WORKFLOWS.find((name) => name === id)

	return !optional || declaration.workflows?.[optional]?.enabled !== false
}

/** Whether an app, a domain or a package has jobs: every one, unless declared `enabled: false`. */
export function isEnabled(project: { enabled?: boolean }): boolean {
	return project.enabled !== false
}

/**
 * The declaration with only the projects that are on: what every workflow is
 * rendered from, so nothing waits for a project that is off.
 */
export function enabledProjects(
	declaration: PipelineDeclaration,
): PipelineDeclaration {
	return {
		...declaration,
		apps: declaration.apps.filter(isEnabled),
		domains: declaration.domains.filter(isEnabled),
		packages: declaration.packages.filter(isEnabled),
	}
}

/**
 * Typed identity: what `pipeline/pipeline.ts` exports by default. It also
 * records the declaration for the architecture document
 * (`@turystack/pipeline/architecture`); the declaration comes back
 * unchanged.
 */
export function definePipeline(
	declaration: PipelineDeclaration,
): PipelineDeclaration {
	recordPipelineArchitecture(declaration)

	return declaration
}

const PROJECT_NAME = /^[a-z][a-z0-9-]*$/
/** A domain's folder: the one that joins the others opens with `~` (`~orchestration`). */
const DOMAIN_FOLDER = /^~?[a-z][a-z0-9-]*$/
const MAJOR = /^[0-9]+$/

/** An exact version keeps a release of pnpm out of a run; a major takes the newest. */
const PNPM_VERSION = /^[0-9]+(\.[0-9]+\.[0-9]+)?$/
const VARIABLE_NAME = /^[A-Z][A-Z0-9_]*$/
const IMAGE_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
/** A bundle id both stores take: reverse DNS, each part a letter first, no dash (Android refuses one). */
const APP_IDENTIFIER = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/

/**
 * Everything wrong with a declaration, one line each; empty when it can be
 * rendered. `pipeline.ts` is evaluated without a type check, so this is what
 * stands between a typo and a workflow that names a folder nobody has.
 */
export function declarationProblems(declaration: unknown): string[] {
	const problems: string[] = []

	if (typeof declaration !== 'object' || declaration === null) {
		return [
			'pipeline/pipeline.ts: the default export is not a declaration — export default definePipeline({ … })',
		]
	}

	const value = declaration as Record<string, unknown>
	const text = (key: string, pattern: RegExp, example: string) => {
		const field = value[key]
		const valid = typeof field === 'string' && pattern.test(field)

		if (!valid) {
			problems.push(`${key}: expected ${example}, got ${JSON.stringify(field)}`)
		}
	}

	text('project', PROJECT_NAME, "a lowercase name ('acme')")
	text('node', MAJOR, "a major version ('24')")
	text('pnpm', PNPM_VERSION, "a version ('10.34.10'), or a major one ('10')")
	text('baseBranch', BRANCH, "a branch name ('main')")

	const names = (
		group: string,
		entries: unknown,
		nameOf: (entry: unknown) => unknown,
		pattern: RegExp = PROJECT_NAME,
	) => {
		if (!Array.isArray(entries)) {
			problems.push(`${group}: expected a list`)

			return
		}

		const seen = new Set<string>()

		for (const entry of entries) {
			const name = nameOf(entry)
			const valid = typeof name === 'string' && pattern.test(name)

			if (!valid) {
				problems.push(
					`${group}: ${JSON.stringify(name)} is not a folder name (lowercase, digits and dashes)`,
				)
				continue
			}

			if (seen.has(name)) {
				problems.push(`${group}: ${name} is declared twice`)
			}

			seen.add(name)
		}
	}

	names('apps', value.apps, (entry) => (entry as PipelineApp | null)?.name)
	names(
		'domains',
		value.domains,
		(entry) => (entry as PipelineDomain | null)?.name,
		DOMAIN_FOLDER,
	)
	names(
		'packages',
		value.packages,
		(entry) => (entry as PipelinePackage | null)?.name,
	)

	if (value.failFast !== undefined && typeof value.failFast !== 'boolean') {
		problems.push(`failFast: ${JSON.stringify(value.failFast)} — true or false`)
	}

	for (const [name, check] of Object.entries(value.checks ?? {})) {
		const known = OPTIONAL_CHECKS.some((optional) => optional === name)

		if (!known) {
			problems.push(
				`checks: ${name} cannot be turned off — only ${OPTIONAL_CHECKS.join(' and ')} are optional`,
			)
		} else if (typeof (check as OptionalCheck | null)?.enabled !== 'boolean') {
			problems.push(
				`checks: ${name} is ${JSON.stringify(check)} — expected { enabled: true } or { enabled: false }`,
			)
		}
	}

	const e2e = value.e2e as PipelineE2e | undefined
	const secrets = Object.entries(e2e?.secrets ?? {})

	// The message quotes the variable, never what is beside it: that may be
	// the key itself, pasted.
	for (const [name, secret] of secrets) {
		if (!VARIABLE_NAME.test(secret)) {
			problems.push(
				`e2e: ${name} names no secret — write the variable and the repository secret by name, in capitals, never a value`,
			)
		}
	}

	for (const name of [
		...(e2e?.generated ?? []),
		...secrets.map(([name]) => name),
	]) {
		if (!VARIABLE_NAME.test(name)) {
			problems.push(
				`e2e: ${JSON.stringify(name)} is not a variable's name — in capitals, as the app reads it`,
			)
		}
	}

	if (Array.isArray(value.apps)) {
		for (const app of value.apps as PipelineApp[]) {
			const known = APP_KINDS.includes(app?.kind)

			if (!known) {
				problems.push(
					`apps: ${app?.name} has kind ${JSON.stringify(app?.kind)} — one of ${APP_KINDS.join(', ')}`,
				)
			}
		}
	}

	if (Array.isArray(value.apps)) {
		for (const app of value.apps as PipelineApp[]) {
			const flag = app?.e2eTests
			const valid = flag === undefined || typeof flag === 'boolean'

			if (!valid) {
				problems.push(
					`apps: ${app?.name} has e2eTests ${JSON.stringify(flag)} — true or false`,
				)
			}

			const identifier = app?.identifier
			const native = NATIVE_KINDS.includes(app?.kind)

			if (
				native &&
				!(typeof identifier === 'string' && APP_IDENTIFIER.test(identifier))
			) {
				problems.push(
					`apps: ${app?.name} is a native app (${app?.kind}) with identifier ${JSON.stringify(identifier)} — its bundle id or application id in prd, reverse DNS ('com.acme.customer')`,
				)
			}

			if (!native && identifier !== undefined) {
				problems.push(
					`apps: ${app?.name} (${app?.kind}) has an identifier — only a native app has one`,
				)
			}

			if (flag === true && app?.kind === 'next') {
				problems.push(
					`apps: ${app?.name} (next) is declared with e2eTests — the E2E jobs run a suite against the API, which a page has none of; remove e2eTests`,
				)
			}

			if (flag === true && native) {
				problems.push(
					`apps: ${app?.name} is a native app (${app?.kind}) declared with e2eTests — the mobile E2E is not part of the pipeline yet (roadmap 29, §3); remove e2eTests`,
				)
			}
		}
	}

	problems.push(...enabledProblems(value))
	problems.push(...notificationProblems(value.notifications))

	const services = value.services

	if (typeof services !== 'object' || services === null) {
		problems.push('services: expected { postgres?, redis?, dynamodb?, floci? }')
	} else {
		for (const [name, tag] of Object.entries(services)) {
			const known = [
				'dynamodb',
				'floci',
				'postgres',
				'redis',
			].includes(name)

			if (!known) {
				problems.push(`services: ${name} is not a service the jobs know`)
				continue
			}

			const validTag = typeof tag === 'string' && IMAGE_TAG.test(tag)

			if (!validTag) {
				problems.push(
					`services: ${name} needs an image tag, got ${JSON.stringify(tag)}`,
				)
			}
		}
	}

	if (problems.length === 0) {
		const declared = value as PipelineDeclaration

		problems.push(...jobNameCollisions(enabledProjects(declared)))
		problems.push(...disabledApiProblems(declared))
	}

	return problems
}

/** Every `enabled` that is not a boolean, and every workflow that cannot be turned off. */
function enabledProblems(value: Record<string, unknown>): string[] {
	const isFlag = (flag: unknown) =>
		flag === undefined || typeof flag === 'boolean'
	const problems = [
		'apps',
		'domains',
		'packages',
	].flatMap((group) => {
		const entries = value[group]

		return Array.isArray(entries)
			? (entries as (PipelineApp | null)[])
					.filter((entry) => !isFlag(entry?.enabled))
					.map(
						(entry) =>
							`${group}: ${entry?.name} has enabled ${JSON.stringify(entry?.enabled)} — true or false`,
					)
			: []
	})
	const { workflows } = value

	if (workflows === undefined) {
		return problems
	}

	if (typeof workflows !== 'object' || workflows === null) {
		return [
			...problems,
			'workflows: expected { nightly?: { enabled }, rollback?: { enabled } }',
		]
	}

	for (const [name, workflow] of Object.entries(workflows)) {
		const optional = OPTIONAL_WORKFLOWS.some((entry) => entry === name)

		if (!optional) {
			problems.push(
				`workflows: ${name} cannot be turned off — only ${OPTIONAL_WORKFLOWS.join(' and ')} are optional`,
			)
		} else if (
			typeof workflow !== 'object' ||
			workflow === null ||
			!isFlag(workflow.enabled)
		) {
			problems.push(
				`workflows: ${name} is ${JSON.stringify(workflow)} — expected { enabled: true } or { enabled: false }`,
			)
		}
	}

	return problems
}

/** A `notifications` that is not a language the messages exist in. */
function notificationProblems(notifications: unknown): string[] {
	if (notifications === undefined) {
		return []
	}

	const locale =
		typeof notifications === 'object' && notifications !== null
			? (notifications as Record<string, unknown>).locale
			: notifications
	const known =
		typeof notifications === 'object' &&
		notifications !== null &&
		(locale === undefined || NOTICE_LOCALES.some((entry) => entry === locale))

	return known
		? []
		: [
				`notifications: ${JSON.stringify(locale)} — expected { locale }, one of ${NOTICE_LOCALES.join(', ')}`,
			]
}

/** The apps whose jobs call the API: an E2E suite, or a native build, which carries its address. */
export function appsThatCallTheApi(
	declaration: PipelineDeclaration,
): PipelineApp[] {
	return enabledProjects(declaration).apps.filter(
		(app) => app.kind !== 'api' && (isNativeApp(app) || appHasE2eTests(app)),
	)
}

/** An API that is off while the jobs of another app call it: they could never pass. */
function disabledApiProblems(declaration: PipelineDeclaration): string[] {
	const { apps } = declaration
	const api = apps.find((app) => app.kind === 'api' && !isEnabled(app))
	const callers = appsThatCallTheApi(declaration).map((app) => app.name)

	return api &&
		!apps.some((app) => app.kind === 'api' && isEnabled(app)) &&
		callers.length > 0
		? [
				`apps: ${api.name} has enabled: false, but the jobs of ${callers.join(', ')} call it — set enabled: false there too, or turn ${api.name} on`,
			]
		: []
}

/**
 * Two projects of different groups whose job GitHub would show under one
 * name — `domains/billing` and `packages/billing` are both `Unit Tests ·
 * billing`. A job is named by its folder alone, so the folders decide.
 */
function jobNameCollisions(declaration: PipelineDeclaration): string[] {
	const byName = new Map<string, string[]>()

	for (const project of [
		...unitTestProjects(declaration),
		...nativeApps(declaration),
	]) {
		byName.set(project.name, [
			...(byName.get(project.name) ?? []),
			project.directory,
		])
	}

	return [
		...byName,
	]
		.filter(([, directories]) => directories.length > 1)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(
			([name, directories]) =>
				`Unit Tests · ${name}: named by ${directories.sort().join(' and ')} — two jobs, one name; rename one of the folders`,
		)
}

/** One project a per-project job runs for. */
export type PipelineTarget = {
	/** `apps/console`: what the affected list holds and pnpm filters by. */
	directory: string
	/** `app-console`: unique across apps, domains and packages. */
	id: string
	/** `console`: what the job name ends in. */
	name: string
}

/**
 * How a job says a project: its folder, without the `~` of `~orchestration`.
 * GitHub refuses a `~` in a job id.
 */
export function projectLabel(folder: string): string {
	return folder.replace(/^~/, '')
}

function target(
	group: 'app' | 'domain' | 'package',
	name: string,
): PipelineTarget {
	const label = projectLabel(name)

	return {
		directory: `${group}s/${name}`,
		id: `${group}-${label}`,
		name: label,
	}
}

/**
 * An app's folder: the blueprint's for the `docs` app when the loader
 * resolved it, else `apps/<name>`.
 */
export function appDirectory(
	declaration: Pick<PipelineDeclaration, 'blueprint'>,
	app: Pick<PipelineApp, 'kind' | 'name'>,
): string {
	return app.kind === 'docs' && declaration.blueprint
		? declaration.blueprint
		: `apps/${app.name}`
}

/** An app's target: its folder, with the `app-<name>` id every job name keeps. */
function appTarget(
	declaration: Pick<PipelineDeclaration, 'blueprint'>,
	app: PipelineApp,
): PipelineTarget {
	return {
		...target('app', app.name),
		directory: appDirectory(declaration, app),
	}
}

function byDirectory(left: PipelineTarget, right: PipelineTarget): number {
	return left.directory.localeCompare(right.directory)
}

/** Every project with a `Unit Tests · <name>` job, by folder. */
export function unitTestProjects(
	declaration: PipelineDeclaration,
): PipelineTarget[] {
	return [
		...declaration.apps
			.filter((app) => isWebApp(app) && appHasUnitTests(app))
			.map((app) => appTarget(declaration, app)),
		...declaration.domains.map((domain) => target('domain', domain.name)),
		...declaration.packages
			.filter((workspacePackage) => workspacePackage.unitTests ?? true)
			.map((workspacePackage) => target('package', workspacePackage.name)),
	].sort(byDirectory)
}

/** Every web app with an `App Build · <name>` job, by folder. */
export function appBuildProjects(
	declaration: PipelineDeclaration,
): PipelineTarget[] {
	return declaration.apps
		.filter(isWebApp)
		.map((app) => appTarget(declaration, app))
		.sort(byDirectory)
}

/** Whether a pull request and Main run a kind of test: unless turned off, yes. */
export function isCheckEnabled(
	declaration: Pick<PipelineDeclaration, 'checks'>,
	check: (typeof OPTIONAL_CHECKS)[number],
): boolean {
	return declaration.checks?.[check]?.enabled !== false
}

/** Whether the first check or App Build that fails stops the run: as declared, else yes. */
export function stopsOnFailure(declaration: PipelineDeclaration): boolean {
	return declaration.failFast ?? true
}

/**
 * The script of a project's coverage: `test:coverage`, one run of its tests —
 * unit and database cases together — with the per-file floor on. What `Unit
 * Tests · <project>` runs for every app, domain and package.
 */
export const COVERAGE_SCRIPT = 'test:coverage'

/** Whether a project is a domain: its tests run on the declared services. */
export function isDomainTarget(target: PipelineTarget): boolean {
	return target.id.startsWith('domain-')
}

/** The scripts an app with E2E tests runs: E2E Smoke's, then E2E Full's. */
export const E2E_SCRIPTS = [
	'test:smoke',
	'test:e2e:full',
] as const

/**
 * The script of an E2E suite's critical cases on the local target — the ones
 * marked `smoke` — which a pull request and a push to the base branch run, in
 * `E2E Tests · <app>`.
 */
export const LOCAL_SMOKE_SCRIPT = 'test:e2e:smoke'

/**
 * The script of an E2E suite on the local target, every case — what the
 * Nightly runs, in `E2E Tests · <app>`. The API's starts the app in the job on disposable services; a web app's
 * starts the API's local target the same way and previews the built sites,
 * in a browser. The same suite runs against a stage as `test:smoke` and
 * `test:e2e:full`.
 */
export const LOCAL_E2E_SCRIPT = 'test:e2e'

/**
 * The root script that starts the repository's compose — Postgres and the
 * local AWS (Floci) — and waits until each is healthy: what the E2E Tests
 * run before the suite when `services.floci` is declared, the same command
 * a developer runs.
 */
export const LOCAL_SERVICES_SCRIPT = 'docker:up'

/** The compose file the local services and `services.floci` are read from. */
export const COMPOSE_FILE = 'docker-compose.yml'

/** The kinds whose E2E suite also runs on the local target: the API's and each site's. */
const LOCAL_E2E_KINDS: readonly AppKind[] = [
	'api',
	'spa',
]

/** Whether an app runs its E2E suite on the local target: an API or a site with one. */
export function appHasLocalE2eTests(app: PipelineApp): boolean {
	return LOCAL_E2E_KINDS.includes(app.kind) && appHasE2eTests(app)
}

/** The apps with an E2E suite on the local target: what runs `E2E Tests · <app>` before any deploy. */
export function localE2eApps(
	declaration: PipelineDeclaration,
): PipelineTarget[] {
	return declaration.apps
		.filter(appHasLocalE2eTests)
		.map((app) => appTarget(declaration, app))
		.sort(byDirectory)
}

/** The sites, by folder: what a web app's local target may preview, so `E2E Tests` builds them all. */
export function siteApps(declaration: PipelineDeclaration): PipelineTarget[] {
	return declaration.apps
		.filter((app) => app.kind === 'spa')
		.map((app) => appTarget(declaration, app))
		.sort(byDirectory)
}

/** The kinds with an E2E suite unless declared otherwise. */
const E2E_KINDS: readonly AppKind[] = [
	'api',
	'spa',
	'workers',
]

/** Whether an app has an E2E suite: as declared, else `api`, `spa` and `workers`. */
export function appHasE2eTests(app: PipelineApp): boolean {
	return app.e2eTests ?? E2E_KINDS.includes(app.kind)
}

/** Every web app with `E2E Smoke · <name>` and `E2E Full · <name>` jobs, by folder. */
export function e2eTestApps(
	declaration: PipelineDeclaration,
): PipelineTarget[] {
	return declaration.apps
		.filter((app) => isWebApp(app) && appHasE2eTests(app))
		.map((app) => appTarget(declaration, app))
		.sort(byDirectory)
}

/**
 * Whether an app's E2E suite drives a browser: a site — `spa`, or a `docs`
 * app declared with one — runs Playwright, so its E2E jobs install the
 * browser first. The API and the workers are reached over HTTP only.
 */
export function e2eRunsInBrowser(
	declaration: PipelineDeclaration,
	app: PipelineTarget,
): boolean {
	const kind = declaration.apps.find((entry) => entry.name === app.name)?.kind

	return kind === 'spa' || kind === 'docs'
}

/** Whether an app runs unit tests: as declared, else every kind but `docs`. */
export function appHasUnitTests(app: PipelineApp): boolean {
	return app.unitTests ?? app.kind !== 'docs'
}

/** Whether the app's jobs are the web's: Linux, pnpm, the Package Build. */
export function isWebApp(app: PipelineApp): boolean {
	return WEB_KINDS.includes(app.kind)
}

/** Whether the app is a native one: its jobs are {@link nativeApps}'. */
export function isNativeApp(app: PipelineApp): boolean {
	return NATIVE_KINDS.includes(app.kind)
}

/** A native app a job runs for, with the platform its runner builds. */
export type NativeTarget = PipelineTarget & {
	/** The bundle id or application id in `prd`. */
	identifier: string
	platform: MobilePlatform
	/** Whether it has a `Unit Tests · <name>` job: as declared, else true. */
	unitTests: boolean
}

/** Every native app, by folder: `Static Checks`, `Unit Tests` and `App Build` of its own. */
export function nativeApps(declaration: PipelineDeclaration): NativeTarget[] {
	return declaration.apps
		.filter(isNativeApp)
		.map((app) => ({
			...appTarget(declaration, app),
			identifier: app.identifier ?? '',
			platform: (app.kind === 'ios' ? 'ios' : 'android') as MobilePlatform,
			unitTests: appHasUnitTests(app),
		}))
		.sort(byDirectory)
}

/**
 * The scripts of a native app's `package.json` its jobs run — the
 * commands of roadmap 29, §3, which only the app knows (its scheme, its
 * module):
 *
 * - `lint` — Static Checks: the build with warnings as errors (iOS),
 *   `./gradlew lint` with warnings as errors (Android);
 * - `test` — Unit Tests: `swift test` of the packages and the UI tests on a
 *   simulator (iOS), `./gradlew test` with the Compose tests on Robolectric
 *   (Android);
 * - `build:release` — App Build, once per stage (Main: `dev`; Release:
 *   `stg`, then `prd`): `xcodebuild archive` and `-exportArchive` into a
 *   signed `.ipa` (iOS), `bundleRelease` into a signed `.aab` (Android),
 *   written to {@link NATIVE_RELEASE_DIRECTORY}. It reads the stage from
 *   the job's environment — {@link NATIVE_BUILD_VARIABLES} — and writes it
 *   into the build (an `xcconfig`, a build flavor): a native binary
 *   carries its stage's config.
 */
export const NATIVE_SCRIPTS = {
	lint: 'lint',
	release: 'build:release',
	test: 'test',
} as const

/** Where `build:release` leaves what Main stores: the `.ipa` or the `.aab`, and what goes with it. */
export const NATIVE_RELEASE_DIRECTORY = 'release'

/**
 * What `build:release` reads from the job's environment: the run's number
 * (the store and the bucket get the same), the stage, the identifier of
 * that stage's build, and the stage's API address, read from its SSM.
 */
export const NATIVE_BUILD_VARIABLES = {
	apiUrl: 'API_URL',
	appIdentifier: 'APP_IDENTIFIER',
	buildNumber: 'BUILD_NUMBER',
	stage: 'STAGE',
} as const

/** The bundle id or application id a stage builds: `com.acme.customer.dev`, `….stg`, `com.acme.customer`. */
export function nativeStageIdentifier(
	identifier: string,
	stage: Stage,
): string {
	return stage === 'prd' ? identifier : `${identifier}.${stage}`
}

/** The native-molda config of a native app, at its root: Contract Sync regenerates the client from it. */
export const MOLDA_CONFIG = 'native-molda.config.ts'

/** Every project folder the declaration names, repository-relative. */
export function declaredDirectories(
	declaration: PipelineDeclaration,
): string[] {
	return [
		...declaration.apps.map((app) => appDirectory(declaration, app)),
		...declaration.domains.map((domain) => `domains/${domain.name}`),
		...declaration.packages.map(
			(workspacePackage) => `packages/${workspacePackage.name}`,
		),
	].sort()
}
