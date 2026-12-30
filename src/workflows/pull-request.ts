import { isDeclaredStage } from '@turystack/infra'

import { E2E_RESULTS_DIRECTORY } from './deploy.js'
import { nativeCheckJobs } from './native.js'
import { ANY_FAILED, NOTIFY_JOB, notifyJob, SAME_REPOSITORY } from './notify.js'
import {
	ACTIONS,
	assumeRole,
	CHECK_TIMEOUT_MINUTES,
	checkJob,
	downloadPackageBuild,
	job,
	PACKAGE_BUILD_ARTIFACT,
	PACKAGE_OUTPUTS,
	setupSteps,
	stoppingRun,
} from './steps.js'

import {
	appBuildProjects,
	COVERAGE_SCRIPT,
	e2eRunsInBrowser,
	isCheckEnabled,
	isDomainTarget,
	LOCAL_E2E_SCRIPT,
	LOCAL_SERVICES_SCRIPT,
	LOCAL_SMOKE_SCRIPT,
	localE2eApps,
	type PipelineDeclaration,
	type PipelineServices,
	type PipelineTarget,
	siteApps,
	stopsOnFailure,
	unitTestProjects,
} from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { projectJobName, STAGE_NAMES } from '../names.js'
import { spaced, type YamlMap } from '../yaml.js'

/** The job every per-project job reads its affected list from. */
export const AFFECTED = 'affected-projects'

/**
 * Where a project's Unit Tests write their coverage: Vitest's default
 * `reportsDirectory`, which the shared `coverage()` config of
 * `@turystack/config` keeps.
 */
export const UNIT_COVERAGE_DIRECTORY = 'coverage'

/**
 * A test job's coverage, uploaded as `coverage-<job>` — one stable name per
 * job.
 */
function uploadCoverage(options: {
	directory: string
	job: string
	missing: 'error' | 'warn'
}): YamlMap {
	return {
		name: `Upload ${STAGE_NAMES.unitTests} Coverage`,
		uses: ACTIONS.uploadArtifact,
		with: {
			'if-no-files-found': options.missing,
			name: `coverage-${options.job}`,
			path: options.directory,
			'retention-days': COVERAGE_RETENTION_DAYS,
		},
	}
}

const COVERAGE_RETENTION_DAYS = 7

/** Whether the project is in the list `Affected Projects` wrote. */
export function affected(directory: string): string {
	return `contains(fromJSON(needs.${AFFECTED}.outputs.projects), '${directory}')`
}

/**
 * The containers of the tests — a domain's database cases and the E2E Tests
 * — and the variables that point them at them. The names are the catalogue's (`ARC-TOP-8`); a service the
 * declaration leaves out is neither started nor named — a project as
 * `turystack create` writes it declares Postgres alone, and DynamoDB
 * (`turystack add dynamodb`) or Redis appear only once declared. Postgres is handed
 * over as a server: `testDatabase()` of `@turystack/nestjs-testing/database`
 * makes a disposable database on `TEST_DATABASE_URL` for each run, copies it
 * for each test file, and drops them after.
 */
function testServices(services: PipelineServices): {
	env: YamlMap
	services: YamlMap
} {
	const env: YamlMap = {}
	const containers: YamlMap = {}

	if (services.dynamodb) {
		containers.dynamodb = {
			image: `amazon/dynamodb-local:${services.dynamodb}`,
			ports: [
				'8000:8000',
			],
		}
		env.AWS_REGION = 'us-east-1'
		env.DYNAMODB_ENDPOINT = 'http://localhost:8000'
	}

	if (services.postgres) {
		containers.postgres = {
			env: {
				POSTGRES_DB: 'test',
				POSTGRES_PASSWORD: 'postgres',
				POSTGRES_USER: 'postgres',
			},
			image: `postgres:${services.postgres}`,
			options:
				'--health-cmd "pg_isready -U postgres" --health-interval 5s --health-timeout 5s --health-retries 10',
			ports: [
				'5432:5432',
			],
		}
		env.TEST_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/test'
	}

	if (services.redis) {
		containers.redis = {
			image: `valkey/valkey:${services.redis}`,
			options:
				'--health-cmd "valkey-cli ping" --health-interval 5s --health-timeout 5s --health-retries 10',
			ports: [
				'6379:6379',
			],
		}
		env.REDIS_URL = 'redis://localhost:6379'
	}

	return {
		env,
		services: containers,
	}
}

/**
 * The regenerated contract, compared with the committed one: the OpenAPI
 * documents and every generated `~sdk` — the frontends' and the E2E suite's.
 * Untracked files count, so a new
 * document nobody committed fails as surely as a changed one.
 */
function contractSync(api: string): string {
	return [
		'pnpm api:generate',
		`changes="$(git status --porcelain --untracked-files=all -- apps/${api}/openapi 'apps/*/src/~sdk' 'apps/*/e2e/~sdk')"`,
		'if [ -n "$changes" ]; then',
		'  echo "::error::The contract is out of date: run pnpm api:generate and commit what it writes."',
		'  echo "$changes"',
		'  exit 1',
		'fi',
	].join('\n')
}

/** `Setup`: the install, alone, so a broken lockfile fails first. */
export function setupJob(declaration: PipelineDeclaration): YamlMap {
	return job({
		name: STAGE_NAMES.setup,
		steps: setupSteps(declaration),
	})
}

/**
 * `Affected Projects`: the folders changed since `base` — the base branch in
 * a pull request, the commit before the push in Main, whose HEAD already is
 * the base branch.
 */
export function affectedProjectsJob(
	declaration: PipelineDeclaration,
	base = `origin/${declaration.baseBranch}`,
): YamlMap {
	return job({
		name: STAGE_NAMES.affectedProjects,
		needs: [
			'setup',
		],
		outputs: {
			projects: `\${{ steps.${AFFECTED}.outputs.projects }}`,
		},
		steps: [
			...setupSteps(declaration, {
				history: true,
			}),
			{
				id: AFFECTED,
				name: 'List Affected Projects',
				run: `pnpm exec turystack-pipeline affected --base ${base}`,
			},
		],
	})
}

/** `Package Build`: every domain and package, handed to the later jobs. */
export function packageBuildJob(
	declaration: PipelineDeclaration,
	needs: string[],
): YamlMap {
	return job({
		name: STAGE_NAMES.packageBuild,
		needs,
		steps: [
			...setupSteps(declaration),
			{
				name: 'Build Packages',
				run: 'pnpm --filter "./domains/*" --filter "./packages/*" run --if-present build',
			},
			{
				name: 'Upload Package Build',
				uses: ACTIONS.uploadArtifact,
				with: {
					'if-no-files-found': 'error',
					'include-hidden-files': true,
					name: PACKAGE_BUILD_ARTIFACT,
					path: PACKAGE_OUTPUTS.join('\n'),
					'retention-days': 1,
				},
			},
		],
	})
}

/**
 * `Static Checks`: Biome · Typecheck · Contract Sync · Pipeline Sync · Infra
 * Sync. Biome reads the files changed since `base`, the same commit the
 * affected projects are measured from.
 */
export function staticChecksJob(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration | undefined,
	base = `origin/${declaration.baseBranch}`,
): YamlMap {
	const api = declaration.apps.find((app) => app.kind === 'api')

	return checkJob({
		name: STAGE_NAMES.staticChecks,
		needs: [
			'package-build',
		],
		steps: [
			...setupSteps(declaration, {
				history: true,
			}),
			downloadPackageBuild(),
			{
				name: 'Biome',
				run: `pnpm exec turystack-pipeline lint --base ${base}`,
			},
			{
				name: 'Typecheck',
				run: 'pnpm typecheck',
				'timeout-minutes': CHECK_TIMEOUT_MINUTES,
			},
			...(api
				? [
						{
							name: 'Contract Sync',
							run: contractSync(api.name),
						},
					]
				: []),
			{
				name: 'Pipeline Sync',
				run: 'pnpm pipeline:check',
			},
			...(infra
				? [
						{
							name: 'Infra Sync',
							run: 'pnpm infra:check',
						},
					]
				: []),
		],
	})
}

/** `Pattern Gates`: the whole ladder of `turystack-proof structure`. */
export function patternGatesJob(declaration: PipelineDeclaration): YamlMap {
	return checkJob({
		name: STAGE_NAMES.patternGates,
		needs: [
			'package-build',
		],
		steps: [
			...setupSteps(declaration),
			downloadPackageBuild(),
			{
				name: 'Pattern Gates',
				run: 'pnpm exec turystack-proof structure',
			},
		],
	})
}

/**
 * `Unit Tests · <project>`. `gated`: only when Affected Projects lists it —
 * the Nightly runs every project, so it writes them ungated.
 *
 * One run per project, the per-file floor on (`test:coverage`): a domain's
 * test files hold its unit and its database cases together, so a domain's
 * job starts the declared services and points `TEST_DATABASE_URL` at
 * Postgres; an app or a package runs without them.
 */
export function unitTestsJob(
	declaration: PipelineDeclaration,
	unit: PipelineTarget,
	gated: boolean,
): YamlMap {
	const services = isDomainTarget(unit)
		? testServices(declaration.services)
		: {
				env: {},
				services: {},
			}

	return checkJob({
		env: unlessEmpty(services.env),
		if: gated ? `\${{ ${affected(unit.directory)} }}` : undefined,
		name: projectJobName('unitTests', unit.name),
		needs: gated
			? [
					AFFECTED,
					'package-build',
				]
			: [
					'package-build',
				],
		services: unlessEmpty(services.services),
		steps: [
			...setupSteps(declaration),
			downloadPackageBuild(),
			{
				name: 'Unit Tests',
				run: `pnpm --filter ./${unit.directory} run ${COVERAGE_SCRIPT}`,
				'timeout-minutes': CHECK_TIMEOUT_MINUTES,
			},
			uploadCoverage({
				directory: `${unit.directory}/${UNIT_COVERAGE_DIRECTORY}`,
				job: `unit-tests-${unit.id}`,
				// The script writes this report on every run, so a missing one
				// is a broken config, not a project without tests.
				missing: 'error',
			}),
		],
	})
}

/**
 * How long an E2E Tests job on the compose may run: on top of the suite, the
 * images Floci and its Lambda runtime pull on a fresh runner and the workers
 * stage the target builds, bundles and provisions.
 */
const LOCAL_AWS_E2E_TIMEOUT_MINUTES = 25

/** How long the whole suite may run at night, on either set of services. */
const NIGHTLY_E2E_TIMEOUT_MINUTES = 60

/**
 * The containers of the E2E Tests: the declared services — or none when
 * Floci is declared. Then the repository's compose runs every local service
 * (Postgres, DynamoDB local, a cache) on its network, where the Lambda
 * containers Floci starts reach them and a service container of the job is
 * not; the app reads their addresses from `.env.example`, as on a developer
 * machine.
 */
function e2eServices(services: PipelineServices) {
	return services.floci === undefined ? testServices(services).services : {}
}

/** A map with nothing in it is left out of the job: no `services: {}` for a repository that declares none. */
function unlessEmpty(map: YamlMap): YamlMap | undefined {
	return Object.keys(map).length > 0 ? map : undefined
}

/**
 * The variables of the declared services the API reads on the local target
 * — `REDIS_URL`, `DYNAMODB_ENDPOINT` and `AWS_REGION` when declared. The
 * test database's address is the domains' alone: the suite's own database is
 * `E2E_DATABASE_URL`.
 */
function localTargetEnv(services: PipelineServices): YamlMap {
	return Object.fromEntries(
		Object.entries(testServices(services).env).filter(
			([name]) => name !== 'TEST_DATABASE_URL',
		),
	)
}

/**
 * The steps a site's suite needs before it runs on the local target: every
 * site built — the app's own and the ones it signs in through or is sent
 * from, which its config previews — and the browser it drives (Playwright's
 * own Chromium and the system libraries it needs, at the version the app
 * pins).
 */
function siteSteps(declaration: PipelineDeclaration, app: PipelineTarget) {
	const sites = siteApps(declaration)
		.map((site) => `--filter ./${site.directory}`)
		.join(' ')

	return [
		{
			name: 'Build Sites',
			run: `pnpm ${sites} run build`,
		},
		{
			name: 'Install Browsers',
			run: 'pnpm exec playwright install --with-deps chromium',
			'working-directory': app.directory,
		},
	]
}

/**
 * `E2E Tests · <app>`: an E2E suite on the local target. `gated` — a pull
 * request, a push to the base branch — it runs the critical cases (`smoke`) of
 * an affected app before anything deploys; the Nightly runs every case of
 * every app. For the API, the app is started inside the job by its
 * own global setup; for a site, its Playwright config starts the API's local
 * target the same way (`e2e:serve`) and previews every site it opens,
 * built in the job. Both run on the services the declaration names — Postgres
 * as `turystack create` writes it, DynamoDB and Redis only when declared —
 * the database the suite's own (`<api>_e2e`, created, migrated and seeded by
 * the setup). The suite lives in `<app>/e2e/` for the API and every site
 * alike (roadmap 31, item 12): the job runs the app's script and never names
 * a test file. The same files run against a stage after a deploy (`E2E Smoke`)
 * and every night (`E2E Full`). The repository's `.env.example` gives the
 * API its shape; the job's variables win over it, and the secrets are minted
 * for the run, never stored.
 *
 * With Floci declared (`services.floci`) a running app always publishes to
 * it, so the job runs where a developer does: the repository's compose
 * (`pnpm docker:up`) starts Postgres and Floci, with its ready hooks — the
 * bucket, the verified sender — and the Lambda containers Floci starts
 * through the runner's Docker socket join the compose network beside
 * Postgres. The databases are the ones `.env.example` names there. No
 * `infra:local`: the suite's target provisions its own workers stage
 * (`nestjs-events local --stage e2e`) with the functions on the E2E
 * database. On a failure the compose's logs are printed.
 */
export function e2eTestsJob(
	declaration: PipelineDeclaration,
	app: PipelineTarget,
	gated: boolean,
): YamlMap {
	const onCompose = declaration.services.floci !== undefined
	const services = e2eServices(declaration.services)
	const database = 'postgresql://postgres:postgres@localhost:5432'
	const api = declaration.apps.find((entry) => entry.kind === 'api')
	const site = e2eRunsInBrowser(declaration, app)
	// A site's flows cross the API and the sites it opens: a change to any of
	// them runs its suite.
	const reaches = site
		? [
				...new Set([
					app.directory,
					...(api
						? [
								`apps/${api.name}`,
							]
						: []),
					...siteApps(declaration).map((entry) => entry.directory),
				]),
			]
		: [
				app.directory,
			]

	return job({
		env: {
			// On the compose, the databases are the ones `.env.example` names
			// on its Postgres: no variable here hides them.
			...(!onCompose && {
				DATABASE_URL: `${database}/test`,
				E2E_DATABASE_URL: `${database}/${(api ? `app-${api.name}` : app.id).replaceAll('-', '_')}_e2e`,
			}),
			...(!onCompose && localTargetEnv(declaration.services)),
			STAGE: 'dev',
		},
		if: gated
			? `\${{ ${reaches.map((directory) => affected(directory)).join(' || ')} }}`
			: undefined,
		name: projectJobName('e2eTests', app.name),
		needs: gated
			? [
					AFFECTED,
					'package-build',
				]
			: [
					'package-build',
				],
		services: unlessEmpty(services),
		...((onCompose || !gated) && {
			'timeout-minutes': gated
				? LOCAL_AWS_E2E_TIMEOUT_MINUTES
				: NIGHTLY_E2E_TIMEOUT_MINUTES,
		}),
		steps: [
			...setupSteps(declaration),
			downloadPackageBuild(),
			{
				name: 'Prepare Environment',
				run: [
					'cp .env.example .env',
					'echo "ACCESS_SECRET=$(openssl rand -hex 32)" >> "$GITHUB_ENV"',
					'echo "TEST_API_KEY=$(openssl rand -hex 32)" >> "$GITHUB_ENV"',
					...(declaration.e2e?.generated ?? []).map(
						(name) => `echo "${name}=$(openssl rand -hex 32)" >> "$GITHUB_ENV"`,
					),
				].join('\n'),
			},
			...(onCompose
				? [
						{
							name: 'Start Local Services',
							run: `pnpm ${LOCAL_SERVICES_SCRIPT}`,
						},
					]
				: []),
			...(site ? siteSteps(declaration, app) : []),
			{
				env: unlessEmpty(
					Object.fromEntries(
						Object.entries(declaration.e2e?.secrets ?? {}).map(
							([name, secret]) => [
								name,
								`\${{ secrets.${secret} }}`,
							],
						),
					),
				),
				name: 'E2E Tests',
				run: `pnpm --filter ./${app.directory} run ${gated ? LOCAL_SMOKE_SCRIPT : LOCAL_E2E_SCRIPT}`,
			},
			...(onCompose
				? [
						{
							if: `\${{ failure() }}`,
							name: 'Local Services Logs',
							// The compose's containers, then the Lambda ones Floci started
							// beside them (`floci-aws-…`), where a worker's error shows.
							run: [
								'docker compose logs --no-color --timestamps',
								"docker ps --all --filter name=floci-aws- --format '{{.Names}}' | xargs -r -n1 docker logs --timestamps",
							].join('\n'),
						},
					]
				: []),
			{
				if: `\${{ always() }}`,
				name: 'Upload E2E Report',
				uses: ACTIONS.uploadArtifact,
				with: {
					'if-no-files-found': 'warn',
					name: `e2e-tests-${app.id}`,
					path: `${app.directory}/${E2E_RESULTS_DIRECTORY}`,
					'retention-days': COVERAGE_RETENTION_DAYS,
				},
			},
		],
	})
}

/** The job as the project declared a failure of it: stopping the run, or not. */
export function stoppingAsDeclared(
	declaration: PipelineDeclaration,
	running: YamlMap,
): YamlMap {
	return stopsOnFailure(declaration) ? stoppingRun(running) : running
}

/**
 * The jobs of stages 1 to 7 a pull request and a push to the base branch
 * share — the E2E Tests of the API and of each site on the local target
 * among them — and the ids
 * an `App Build` waits for.
 */
export function checkJobs(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration | undefined,
	/** What the change is measured from; the base branch when left out. */
	base?: string,
): {
	checks: string[]
	jobs: YamlMap
} {
	const unitTargets = isCheckEnabled(declaration, 'unitTests')
		? unitTestProjects(declaration)
		: []
	const e2eTargets = isCheckEnabled(declaration, 'e2eTests')
		? localE2eApps(declaration)
		: []
	const jobs: YamlMap = spaced({})
	const check = (checked: YamlMap) => stoppingAsDeclared(declaration, checked)

	jobs.setup = setupJob(declaration)
	jobs[AFFECTED] = affectedProjectsJob(declaration, base)
	jobs['package-build'] = packageBuildJob(declaration, [
		AFFECTED,
	])
	jobs['static-checks'] = check(staticChecksJob(declaration, infra, base))
	jobs['pattern-gates'] = check(patternGatesJob(declaration))

	for (const unit of unitTargets) {
		jobs[`unit-tests-${unit.id}`] = check(unitTestsJob(declaration, unit, true))
	}

	for (const app of e2eTargets) {
		jobs[`e2e-tests-${app.id}`] = check(e2eTestsJob(declaration, app, true))
	}

	return {
		checks: [
			AFFECTED,
			'package-build',
			'static-checks',
			'pattern-gates',
			...unitTargets.map((unit) => `unit-tests-${unit.id}`),
			...e2eTargets.map((app) => `e2e-tests-${app.id}`),
		],
		jobs,
	}
}

/** A skipped test job is a project the change did not touch: only a failed or cancelled one stops what follows. */
export const NONE_FAILED =
	"!cancelled() && !contains(needs.*.result, 'failure') && !contains(needs.*.result, 'cancelled')"

/**
 * Every job this one names succeeded. Without a condition GitHub also asks
 * it of the jobs behind those, and one check skipped as not affected skips
 * the rest of the chain.
 */
export const NEEDS_SUCCEEDED = `${NONE_FAILED} && !contains(needs.*.result, 'skipped')`

/** The step that fails a result job when any job it needs failed or was cancelled. */
export function verifyResults(what: string): YamlMap {
	return {
		name: 'Verify Results',
		run: [
			`if [ "\${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') }}" = "true" ]; then`,
			`  echo "::error::A job of ${what} failed or was cancelled."`,
			'  exit 1',
			'fi',
		].join('\n'),
	}
}

/** The file Infra Preview writes its summary to, and comments with. */
const PREVIEW_COMMENT = 'infra-preview.md'

/**
 * `.github/workflows/pull-request.yml`: stages 1 to 9 of roadmap 29.
 *
 * Every per-project job is written out — one `Unit Tests · <project>` per
 * project with tests (a domain's on the declared services), one
 * `App Build · <app>` per app — and runs only when `Affected Projects` lists
 * its folder. A job that is not affected is skipped, not queued, so a change
 * to one app costs that app's jobs. A native app gets `Static Checks ·
 * <app>` and `Unit Tests · <app>` on its platform's runner, when it or the
 * API changed; nothing of it is signed or stored. With `infra/infra.ts`,
 * `Infra Preview` comments on the pull request what `up` would change in
 * `dev`.
 */
export function renderPullRequest(
	declaration: PipelineDeclaration,
	infra?: InfraDeclaration,
): YamlMap {
	const buildTargets = appBuildProjects(declaration)
	const { checks, jobs } = checkJobs(declaration, infra)

	for (const app of buildTargets) {
		jobs[`app-build-${app.id}`] = stoppingAsDeclared(
			declaration,
			job({
				// A skipped test job is a project the change did not touch, so only
				// a failed or cancelled one stops the build.
				if: `\${{ ${NONE_FAILED} && ${affected(app.directory)} }}`,
				name: projectJobName('appBuild', app.name),
				needs: checks,
				steps: [
					...setupSteps(declaration),
					downloadPackageBuild(),
					{
						name: 'App Build',
						run: `pnpm --filter ./${app.directory} run build`,
					},
				],
			}),
		)
	}

	const native = nativeCheckJobs(declaration)

	Object.assign(jobs, native.jobs)

	// The preview reads the `dev` stack: without `dev`, no pull request
	// reads any stage's state.
	const preview =
		infra && isDeclaredStage(infra, 'dev')
			? infraPreviewJob(declaration, infra)
			: undefined

	if (preview) {
		jobs['infra-preview'] = preview
	}

	jobs['pull-request-result'] = job({
		if: `\${{ always() }}`,
		name: 'Pull Request Result',
		needs: [
			'setup',
			...checks,
			...buildTargets.map((app) => `app-build-${app.id}`),
			...[
				...native.checks.values(),
			].flat(),
			...(preview
				? [
						'infra-preview',
					]
				: []),
		],
		steps: [
			verifyResults('this pull request'),
		],
	})

	jobs[NOTIFY_JOB] = notifyJob({
		declaration,
		env: {
			NOTICE_AUTHOR: '${{ github.event.pull_request.user.login }}',
			NOTICE_PULL_REQUEST_NUMBER: '${{ github.event.pull_request.number }}',
			NOTICE_PULL_REQUEST_TITLE: '${{ github.event.pull_request.title }}',
		},
		event: 'pull-request',
		// The first failure cancels the rest, so a cancelled run is read too; one
		// a newer push replaced has no failure in it, and says nothing.
		if: `always() && ${ANY_FAILED} && ${SAME_REPOSITORY}`,
		jobs,
		without: [
			'pull-request-result',
		],
	})

	return spaced({
		concurrency: {
			'cancel-in-progress': true,
			group: `pull-request-\${{ github.event.pull_request.number }}`,
		},
		jobs,
		name: 'Pull Request',
		on: {
			pull_request: {
				branches: [
					declaration.baseBranch,
				],
			},
		},
		permissions: {
			contents: 'read',
		},
	})
}

/**
 * `Infra Preview`: what `turystack-infra up` would change in `dev`, and the
 * workers' `nestjs-events diff`, commented on the pull request. It assumes
 * the read-only preview role; a pull request from a fork gets no OIDC token,
 * so it is skipped there. Only this job may write to the pull request.
 */
function infraPreviewJob(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): YamlMap {
	const workers = infra.workers

	return job({
		if: `\${{ github.event.pull_request.head.repo.full_name == github.repository }}`,
		name: STAGE_NAMES.infraPreview,
		needs: [
			'package-build',
		],
		permissions: {
			contents: 'read',
			'id-token': 'write',
			'pull-requests': 'write',
		},
		steps: [
			...setupSteps(declaration),
			downloadPackageBuild(),
			assumeRole(infra, 'preview'),
			{
				name: 'Infra Preview',
				run: `pnpm exec turystack-infra preview --stage dev --comment ${PREVIEW_COMMENT}`,
			},
			...(workers
				? [
						{
							name: 'Workers Diff',
							run: `pnpm --filter ./apps/${workers.app} exec nestjs-events diff --stage dev`,
						},
					]
				: []),
			{
				env: {
					GITHUB_TOKEN: `\${{ github.token }}`,
				},
				name: 'Comment On Pull Request',
				run: `gh pr comment \${{ github.event.pull_request.number }} --body-file ${PREVIEW_COMMENT} --edit-last --create-if-none`,
			},
		],
	})
}
