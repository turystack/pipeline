import {
	API_FUNCTIONS_DIRECTORY,
	apiFunctionsArtifact,
	apiHasFunctions,
	BLUEPRINT_BUILD_TIMEOUT_MINUTES,
	deployedApps,
	e2eParameterKeys,
	type InfraDeclaration,
	type Migration,
	namedMigrations,
	type Stage,
	TEST_PARAMETER_KEYS,
	testEnvironmentName,
} from '@turystack/infra'

import {
	ACTIONS,
	assumeRole,
	job,
	OIDC_PERMISSIONS,
	setupSteps,
} from './steps.js'

import {
	e2eRunsInBrowser,
	e2eTestApps,
	type PipelineDeclaration,
	type PipelineTarget,
} from '../declaration.js'
import { DEPLOY_TARGETS, projectJobName, STAGE_NAMES } from '../names.js'
import type { YamlMap } from '../yaml.js'

/** How long a deploy job may wait: the API's rollout and its health check take minutes. */
const DEPLOY_TIMEOUT_MINUTES = 30

/** Where an E2E suite writes its report — JUnit, the flaky cases, a web suite's traces. */
export const E2E_RESULTS_DIRECTORY = 'e2e-results'

/**
 * The steps of `E2E Smoke · <app>` and `E2E Full · <app>` in a stage: the
 * packages the app imports, built from this commit (a Release run has no
 * Package Build to download), the browser a web suite drives (Playwright's
 * own Chromium and the system libraries it needs, at the version the app
 * pins), the stage's values, the suite, and its report kept whatever the
 * outcome. The role is assumed before: a workers suite invokes the deployed
 * handlers.
 */
export function e2eSteps(options: {
	app: PipelineTarget
	declaration: PipelineDeclaration
	infra: InfraDeclaration
	stage: string
	suite: 'e2eFull' | 'e2eSmoke'
}): YamlMap[] {
	const { app, suite } = options
	const script = suite === 'e2eSmoke' ? 'test:smoke' : 'test:e2e:full'

	return [
		{
			name: 'Build Packages',
			run: `pnpm --filter "{./${app.directory}}^..." run --if-present build`,
		},
		...(e2eRunsInBrowser(options.declaration, app)
			? [
					{
						name: 'Install Browsers',
						run: 'pnpm exec playwright install --with-deps chromium',
						'working-directory': app.directory,
					},
				]
			: []),
		...stageEnvironment(options.stage, e2eParameterKeys(options.infra)),
		{
			name: STAGE_NAMES[suite],
			run: `pnpm --filter ./${app.directory} run ${script}`,
		},
		{
			if: '${{ always() }}',
			name: `Upload ${STAGE_NAMES[suite]} Report`,
			uses: ACTIONS.uploadArtifact,
			with: {
				'if-no-files-found': 'ignore',
				name: `${suite === 'e2eSmoke' ? 'e2e-smoke' : 'e2e-full'}-${options.stage}-${app.id}`,
				path: `${app.directory}/${E2E_RESULTS_DIRECTORY}`,
				'retention-days': 14,
			},
		},
	]
}

/**
 * The apps with an E2E suite that this infra deploys: what runs `E2E Smoke`
 * after a deploy. An app without one (`e2eTests: false`, the blueprint) is
 * left out, and `turystack-pipeline check` holds the flag to its scripts.
 */
export function deployedE2eApps(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): PipelineTarget[] {
	const deployed = new Set([
		...(infra.api
			? [
					infra.api.app,
				]
			: []),
		...Object.values(infra.sites).map((site) => site.app),
		...(infra.workers
			? [
					infra.workers.app,
				]
			: []),
	])

	return e2eTestApps(declaration).filter((app) => deployed.has(app.name))
}

/** One piece a deploy moves, and the job id it gets. */
type Piece = {
	app: string
	command: (stage: string, sha: string) => YamlMap[]
	/**
	 * What its job holds across workflows, when two runs on one stage must
	 * not interleave (the workflows' own groups differ: Release vs Rollback).
	 */
	concurrency?: (stage: string) => YamlMap
	id: string
	/** How long its job may run, when a deploy's usual limit is too short. */
	timeoutMinutes?: number
}

/** An app Amplify builds: its deploy asks for the commit and waits for the build. */
function amplifyPiece(options: {
	app: string
	command: string
	group: string
	name: string
}): Piece {
	return {
		app: options.app,
		command: (stage, sha) => [
			{
				name: options.name,
				run: `pnpm exec turystack-infra ${options.command} --stage ${stage} --sha ${sha}`,
			},
		],
		// The commit to build is one value per app and stage: a second deploy
		// setting it mid-build would have the first build its commit.
		concurrency: (stage) => ({
			'cancel-in-progress': false,
			group: `${options.group}-${stage}`,
		}),
		id: `app-${options.app}`,
		// The command's own wait for Amplify, and the job's setup.
		timeoutMinutes: BLUEPRINT_BUILD_TIMEOUT_MINUTES + 10,
	}
}

/**
 * Every piece of a stage after the API, which run side by side: the
 * workers, each site, the blueprint and each page. A piece takes the artifact
 * of one commit and never builds it — but the blueprint and the pages, which
 * Amplify builds from that commit (it deploys no SSR app it did not build),
 * their jobs waiting for the build.
 */
export function pieces(infra: InfraDeclaration): Piece[] {
	const sites = Object.values(infra.sites)
		.map((site) => site.app)
		.sort()

	return [
		...(infra.workers
			? [
					{
						app: infra.workers.app,
						command: (stage: string, sha: string) => [
							{
								name: 'Download Workers Artifact',
								run: `pnpm exec turystack-infra artifact download --app ${infra.workers?.app} --sha ${sha} --to .`,
							},
							{
								// SST's, left when the machine of an earlier deploy died.
								name: 'Release Stale Lock',
								run: `pnpm exec turystack-infra release-lock --stage ${stage}`,
							},
							{
								name: 'Deploy Workers',
								run: `pnpm --filter ./apps/${infra.workers?.app} exec nestjs-events deploy --stage ${stage} --no-build`,
							},
							...(infra.realtime
								? [
										deployRealtimeStep(stage, sha),
									]
								: []),
						],
						id: `app-${infra.workers.app}`,
					},
				]
			: []),
		...sites.map((app) => ({
			app,
			command: (stage: string, sha: string) => [
				{
					name: 'Deploy Site',
					run: `pnpm exec turystack-infra deploy-site --stage ${stage} --app ${app} --sha ${sha}`,
				},
			],
			id: `app-${app}`,
		})),
		...(infra.blueprint
			? [
					amplifyPiece({
						app: infra.blueprint.app,
						command: 'deploy-blueprint',
						group: 'blueprint',
						name: 'Deploy Blueprint',
					}),
				]
			: []),
		...Object.entries(infra.pages ?? {}).map(([page, { app }]) =>
			amplifyPiece({
				app,
				command: `deploy-page --page ${page}`,
				group: `page-${page}`,
				name: 'Deploy Page',
			}),
		),
	].sort((left, right) => left.app.localeCompare(right.app))
}

/**
 * The realtime authorizer's deploy: its bundle rides in the workers
 * artifact of the commit (`apps/<workers>/dist`, which their App Build
 * stores), so it runs in the workers' job — after `up` created the
 * function, which refuses every connect until this puts the commit's code
 * in it. A rollback runs it with the previous commit.
 */
export function deployRealtimeStep(stage: string, sha: string): YamlMap {
	return {
		name: 'Deploy Realtime',
		run: `pnpm exec turystack-infra deploy-realtime --stage ${stage} --sha ${sha}`,
	}
}

/** The API's deploy, which a rollback also runs, with another commit. */
export function deployApiStep(stage: string, sha: string): YamlMap {
	return {
		name: 'Deploy API',
		run: `pnpm exec turystack-infra deploy-api --stage ${stage} --image ${sha}`,
	}
}

const MIGRATION_STEPS: Record<Migration, string> = {
	dynamodb: 'Migrate DynamoDB',
	postgres: 'Migrate Postgres',
}

/** One step per migration the API names, so a failure says which; else the one command. */
function migrationSteps(
	api: NonNullable<InfraDeclaration['api']>,
	stage: Stage,
): YamlMap[] {
	const migrations = namedMigrations(api)

	return migrations.length === 0
		? [
				{
					name: 'Run Migration',
					run: `pnpm exec turystack-infra migrate --stage ${stage}`,
				},
			]
		: migrations.map((migration) => ({
				name: MIGRATION_STEPS[migration],
				run: `pnpm exec turystack-infra migrate ${migration} --stage ${stage}`,
			}))
}

/**
 * The deploy of one stage, in the order of roadmap 29: `Deploy · Infra` →
 * `Deploy · Database Migration` → `Deploy · Database Seed` (when the API
 * declares `seed`) → `Deploy · <api>` (waits for `/health`) →
 * the workers, each site, the blueprint and each page side by side → `Record
 * Deployment` → `E2E Smoke · <app>` of every deployed app with an E2E suite,
 * side by side. Every job checks out the commit, assumes the stage's role,
 * and moves artifacts built once — none builds an app.
 *
 * `prefix` tells the Release's two stages apart (`Staging `, `Production `);
 * `needs` is what the first job waits for. Returns the jobs and the ids of
 * the ones that end the stage — what a next step waits for.
 */
export function deployJobs(options: {
	declaration: PipelineDeclaration
	idPrefix: string
	/** When the first job runs, if not on the success of every job it needs. */
	if?: string
	infra: InfraDeclaration
	needs: string[]
	/** When every job after the first runs, if the chain behind them may hold a skipped check. */
	next?: string
	prefix: string
	sha: string
	stage: Stage
}): {
	finished: string[]
	jobs: YamlMap
} {
	const { declaration, idPrefix, infra, prefix, sha, stage } = options
	const id = (suffix: string) => `${idPrefix}${suffix}`
	const jobs: YamlMap = {}
	const deployJob = (fields: {
		concurrency?: YamlMap
		env?: YamlMap
		id: string
		if?: string
		name: string
		needs: string[]
		steps: YamlMap[]
		timeoutMinutes?: number
	}) => {
		jobs[fields.id] = job({
			concurrency: fields.concurrency,
			env: fields.env,
			environment: stage,
			if: fields.if ?? options.next,
			name: fields.name,
			needs: fields.needs,
			permissions: OIDC_PERMISSIONS,
			steps: [
				...setupSteps(declaration),
				assumeRole(infra, stage),
				...fields.steps,
			],
			'timeout-minutes': fields.timeoutMinutes ?? DEPLOY_TIMEOUT_MINUTES,
		})
	}

	deployJob({
		id: id('deploy-infra'),
		if: options.if,
		name: `${prefix}${STAGE_NAMES.deploy} · ${DEPLOY_TARGETS.infra}`,
		needs: options.needs,
		steps: [
			{
				// Only this step sees them, and a missing one leaves SSM as it is.
				env: Object.fromEntries(
					[
						'DISCORD_WEBHOOK_ALERTS',
						...(infra.budget
							? [
									'DISCORD_WEBHOOK_BUDGET',
								]
							: []),
					].map((name) => [
						name,
						`\${{ secrets.${name} }}`,
					]),
				),
				name: 'Write Discord Addresses',
				run: `pnpm exec turystack-infra discord --stage ${stage}`,
			},
			{
				name: 'Deploy Infra',
				run: `pnpm exec turystack-infra up --stage ${stage} --image ${sha}`,
			},
		],
	})

	let afterApi = id('deploy-infra')

	if (infra.api) {
		deployJob({
			id: id('deploy-database-migration'),
			name: `${prefix}${STAGE_NAMES.deploy} · ${DEPLOY_TARGETS.databaseMigration}`,
			needs: [
				id('deploy-infra'),
			],
			steps: migrationSteps(infra.api, stage),
		})

		if (infra.api.seed) {
			deployJob({
				id: id('deploy-database-seed'),
				name: `${prefix}${STAGE_NAMES.deploy} · ${DEPLOY_TARGETS.databaseSeed}`,
				needs: [
					id('deploy-database-migration'),
				],
				steps: [
					{
						name: 'Run Seed',
						run: `pnpm exec turystack-infra seed --stage ${stage}`,
					},
				],
			})
		}

		deployJob({
			id: id(`deploy-app-${infra.api.app}`),
			name: `${prefix}${projectJobName('deploy', infra.api.app)}`,
			needs: [
				id(
					infra.api.seed ? 'deploy-database-seed' : 'deploy-database-migration',
				),
			],
			steps: [
				deployApiStep(stage, sha),
			],
		})
		afterApi = id(`deploy-app-${infra.api.app}`)
	}

	const parallel = pieces(infra)

	for (const piece of parallel) {
		deployJob({
			concurrency: piece.concurrency?.(stage),
			id: id(`deploy-${piece.id}`),
			name: `${prefix}${projectJobName('deploy', piece.app)}`,
			needs: [
				afterApi,
			],
			// The workers' artifact carries the compiled packages they import.
			steps: piece.command(stage, sha),
			timeoutMinutes: piece.timeoutMinutes,
		})
	}

	const deployed = [
		afterApi,
		...parallel.map((piece) => id(`deploy-${piece.id}`)),
	]

	deployJob({
		id: id('record-deployment'),
		name: `${prefix}Record Deployment`,
		needs: deployed,
		steps: [
			{
				name: 'Record Deployment',
				run: `pnpm exec turystack-infra record --stage ${stage} --sha ${sha}`,
			},
		],
	})

	const smoke = deployedE2eApps(declaration, infra)

	// The suite's code and every dependency it installs run here: in the
	// stage's test environment, under its test role, never the deploy role.
	for (const app of smoke) {
		jobs[id(`e2e-smoke-${app.id}`)] = job({
			// The suite's guard reads it: in prd a write outside the edge
			// never leaves the runner.
			env: {
				STAGE: stage,
			},
			environment: testEnvironmentName(stage),
			if: options.next,
			name: `${prefix}${projectJobName('e2eSmoke', app.name)}`,
			needs: [
				id('record-deployment'),
			],
			permissions: OIDC_PERMISSIONS,
			steps: [
				...setupSteps(declaration),
				assumeRole(infra, {
					tests: stage,
				}),
				...e2eSteps({
					app,
					declaration,
					infra,
					stage,
					suite: 'e2eSmoke',
				}),
			],
			'timeout-minutes': DEPLOY_TIMEOUT_MINUTES,
		})
	}

	return {
		finished:
			smoke.length > 0
				? smoke.map((app) => id(`e2e-smoke-${app.id}`))
				: [
						id('record-deployment'),
					],
		jobs,
	}
}

/** Values of the stage — by default its API address and test key — into the job's environment. */
export function stageEnvironment(
	stage: string,
	keys: readonly string[] = TEST_PARAMETER_KEYS,
): YamlMap[] {
	return [
		{
			name: 'Read Stage Environment',
			run: `pnpm exec turystack-infra env --stage ${stage} --keys ${keys.join(',')}`,
		},
	]
}

/**
 * What `App Build · <app>` keeps of a commit on the base branch, so every
 * stage deploys those bytes: the API's image in the registry — and its
 * functions' bundles, when a stage runs it as them — the rest as a
 * tarball in the artifacts bucket under the commit's sha — nothing of the
 * blueprint nor of a page, which Amplify builds per stage.
 */
export function storeArtifactSteps(
	infra: InfraDeclaration,
	app: string,
	sha: string,
): YamlMap[] {
	if (infra.api?.app === app) {
		return [
			{
				name: 'Store Image',
				run: `pnpm exec turystack-infra image --sha ${sha}`,
			},
			// The migration still runs from the image.
			...(apiHasFunctions(infra)
				? [
						{
							name: 'Build Functions',
							run: `pnpm --filter ./apps/${app} exec nestjs-serverless build`,
						},
						{
							name: 'Store Functions',
							run: `pnpm exec turystack-infra artifact upload --app ${apiFunctionsArtifact(app)} --sha ${sha} --from apps/${app}/${API_FUNCTIONS_DIRECTORY}`,
						},
					]
				: []),
		]
	}

	if (infra.workers?.app === app) {
		return [
			{
				name: 'Store Artifact',
				run: `pnpm exec turystack-infra artifact upload --app ${app} --sha ${sha} --from . --include 'apps/${app}/dist domains/*/dist packages/*/dist'`,
			},
		]
	}

	// Amplify builds the blueprint and the pages itself from the commit, and an app that is
	// off is deployed nowhere: their App Build only proves the commit builds.
	const isSite = deployedApps(infra).some(
		(entry) => entry.app === app && entry.kind === 'site',
	)

	if (!isSite) {
		return []
	}

	return [
		{
			name: 'Store Artifact',
			run: `pnpm exec turystack-infra artifact upload --app ${app} --sha ${sha} --from apps/${app}/dist`,
		},
	]
}
