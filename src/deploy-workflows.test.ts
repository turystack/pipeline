import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	budget,
	deployRoleWorkflows,
	network,
	postgres,
	realtime,
	STAGES,
	type Stage,
	service,
	testEnvironmentName,
	testRoleWorkflows,
	type WorkflowId,
	workers,
} from '@turystack/infra'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { ACME } from './__fixtures__/declaration.js'
import {
	JOB_KEYS,
	STEP_KEYS,
	WORKFLOW_KEYS,
} from './__fixtures__/github-keys.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import type { InfraDeclaration } from './infra.js'
import { followsNameRule, WORKFLOWS } from './names.js'
import { renderWorkflows } from './render.js'
import { SWEEP_COMMAND } from './workflows/nightly.js'

type Step = Record<string, unknown>
type Job = {
	environment?: string
	if?: string
	name: string
	needs?: string[]
	outputs?: Record<string, string>
	permissions?: Record<string, string>
	steps: Step[]
} & Record<string, unknown>
type Workflow = {
	jobs: Record<string, Job>
	name: string
} & Record<string, unknown>

function render(infra: InfraDeclaration = ACME_INFRA) {
	return renderWorkflows(ACME, infra)
}

function workflow(file: string, infra?: InfraDeclaration): Workflow {
	return parse(render(infra)[file] ?? '') as Workflow
}

function names(file: string): string[] {
	return Object.values(workflow(file).jobs).map((job) => job.name)
}

function runs(job: Job | undefined): string[] {
	return (job?.steps ?? [])
		.map((step) => step.run)
		.filter((run): run is string => typeof run === 'string')
}

const DEPLOYS = [
	'main.yml',
	'release.yml',
	'nightly.yml',
	'rollback.yml',
]

describe('the deploy workflows', () => {
	it.each(DEPLOYS)(
		'%s matches the reviewed file byte for byte',
		async (file) => {
			await expect(render()[file]).toMatchFileSnapshot(`__snapshots__/${file}`)
		},
	)

	it('names every workflow, job and step of all five by the owner rule', () => {
		for (const entry of WORKFLOWS) {
			const parsed = workflow(entry.file)
			const all = [
				parsed.name,
				...Object.values(parsed.jobs).flatMap((job) => [
					job.name,
					...job.steps.map((step) => String(step.name)),
				]),
			]

			expect(
				all.filter((name) => !followsNameRule(name)),
				entry.file,
			).toEqual([])
			expect(parsed.name).toBe(entry.name)
		}

		expect(followsNameRule('Deploy · Infra')).toBe(true)
		expect(followsNameRule('Staging Deploy · Database Migration')).toBe(true)
		expect(followsNameRule('Deploy · Database migration')).toBe(false)
		expect(followsNameRule('Deploy · Api')).toBe(false)
	})

	it('uses only keys GitHub Actions accepts, needs only earlier jobs, and assumes a role only with an OIDC token', () => {
		for (const file of DEPLOYS) {
			const parsed = workflow(file)
			const seen = new Set<string>()

			expect(
				Object.keys(parsed).filter((key) => !WORKFLOW_KEYS.includes(key)),
			).toEqual([])

			for (const [id, job] of Object.entries(parsed.jobs)) {
				expect(
					Object.keys(job).filter((key) => !JOB_KEYS.includes(key)),
					id,
				).toEqual([])

				for (const need of job.needs ?? []) {
					expect(seen.has(need), `${file} › ${id} needs ${need}`).toBe(true)
				}

				for (const match of JSON.stringify(job).matchAll(
					/needs\.([a-z0-9-]+)\./g,
				)) {
					expect(job.needs ?? [], `${file} › ${id}`).toContain(match[1])
				}

				for (const step of job.steps) {
					expect(
						Object.keys(step).filter((key) => !STEP_KEYS.includes(key)),
					).toEqual([])
					expect('uses' in step !== 'run' in step).toBe(true)
				}

				const assumes = job.steps.some((step) =>
					String(step.uses ?? '').startsWith(
						'aws-actions/configure-aws-credentials@',
					),
				)

				expect(
					job.permissions?.['id-token'] === 'write',
					`${file} › ${id}`,
				).toBe(assumes)

				if (assumes) {
					expect(job.environment, `${file} › ${id}`).toBeDefined()
				}

				seen.add(id)
			}

			expect(parsed.permissions).toEqual({
				contents: 'read',
			})
		}
	})

	it('passes --stage to every turystack-infra and nestjs-events call that acts on a stage', () => {
		const stageless = /turystack-infra (artifact upload|image|check)/

		for (const file of [
			...DEPLOYS,
			'pull-request.yml',
		]) {
			for (const job of Object.values(workflow(file).jobs)) {
				for (const run of runs(job)) {
					for (const call of run.match(
						/(turystack-infra|nestjs-events) [^\n]*/g,
					) ?? []) {
						if (stageless.test(call)) {
							continue
						}

						expect(call, file).toMatch(
							/--stage (dev|stg|prd|\$\{\{ inputs\.stage \}\})/,
						)
					}
				}
			}
		}
	})
})

describe('the roles the workflows assume', () => {
	it("name, in every job, the environment the role's trust names and a workflow it trusts", () => {
		const trusted = (
			kind: 'deploy' | 'tests',
			stage: Stage,
		): readonly WorkflowId[] =>
			kind === 'deploy' ? deployRoleWorkflows(stage) : testRoleWorkflows(stage)
		const seen: string[] = []

		for (const entry of WORKFLOWS) {
			const parsed = workflow(entry.file)

			for (const [id, job] of Object.entries(parsed.jobs)) {
				for (const step of job.steps) {
					const arn = (step.with as Record<string, string> | undefined)?.[
						'role-to-assume'
					]

					if (!arn) {
						continue
					}

					const name = arn.split(':role/')[1] ?? ''

					if (name === 'acme-preview') {
						expect(entry.id, id).toBe('pull-request')
						continue
					}

					// The Rollback's stage is the person's choice: each one checked.
					const stages: Stage[] = name.startsWith('${{ inputs.stage }}')
						? [
								...STAGES,
							]
						: [
								name.split('-')[0] as Stage,
							]
					const kind = name.endsWith('-tests') ? 'tests' : 'deploy'

					for (const stage of stages) {
						expect(
							trusted(kind, stage),
							`${entry.file} › ${id} assumes ${kind} of ${stage}`,
						).toContain(entry.id)

						const environment =
							job.environment === '${{ inputs.stage }}'
								? stage
								: job.environment

						expect(environment, `${entry.file} › ${id}`).toBe(
							kind === 'tests' ? testEnvironmentName(stage) : stage,
						)
						seen.push(`${entry.id} ${kind} ${stage}`)
					}
				}
			}
		}

		// Every trusted pair is used: a role trusts no workflow that does not need it.
		for (const stage of STAGES) {
			for (const kind of [
				'deploy',
				'tests',
			] as const) {
				for (const workflowId of trusted(kind, stage)) {
					expect(seen, `${workflowId} ${kind} ${stage}`).toContain(
						`${workflowId} ${kind} ${stage}`,
					)
				}
			}
		}
	})
})

describe('main.yml', () => {
	const main = workflow('main.yml')

	it('checks the affected projects, builds every app, then deploys dev in the order of roadmap 29', () => {
		expect(names('main.yml')).toEqual([
			'Setup',
			'Affected Projects',
			'Package Build',
			'Static Checks',
			'Pattern Gates',
			'Unit Tests · api',
			'Unit Tests · auth',
			'Unit Tests · backoffice',
			'Unit Tests · console',
			'Unit Tests · customer',
			'Unit Tests · iam',
			'Unit Tests · oauth-clients',
			'Unit Tests · web-ui',
			'E2E Tests · api',
			'E2E Tests · auth',
			'E2E Tests · backoffice',
			'E2E Tests · console',
			'E2E Tests · customer',
			'App Build · api',
			'App Build · auth',
			'App Build · backoffice',
			'App Build · blueprint',
			'App Build · console',
			'App Build · customer',
			'Deploy · Infra',
			'Deploy · Database Migration',
			'Deploy · api',
			'Deploy · auth',
			'Deploy · backoffice',
			'Deploy · blueprint',
			'Deploy · console',
			'Deploy · customer',
			'Record Deployment',
			'E2E Smoke · api',
			'E2E Smoke · auth',
			'E2E Smoke · backoffice',
			'E2E Smoke · console',
			'E2E Smoke · customer',
			'Notify Discord',
		])
		expect(main.on).toEqual({
			push: {
				branches: [
					'main',
				],
			},
		})
		expect(main.concurrency).toEqual({
			'cancel-in-progress': false,
			group: 'deploy-dev',
		})
	})

	it('seeds between the migration and the API in every deploy, only when the API declares it', () => {
		const seeded = {
			...ACME_INFRA,
			api: service({
				app: 'api',
				migrate: 'pnpm database:migrate',
				seed: 'pnpm database:seed',
			}),
		}

		for (const [file, prefix, stage] of [
			[
				'main.yml',
				'',
				'dev',
			],
			[
				'release.yml',
				'staging-',
				'stg',
			],
			[
				'release.yml',
				'production-',
				'prd',
			],
		] as const) {
			const jobs = workflow(file, seeded).jobs
			const seed = jobs[`${prefix}deploy-database-seed`]

			expect(seed?.name.endsWith('Deploy · Database Seed')).toBe(true)
			expect(followsNameRule(seed?.name ?? '')).toBe(true)
			expect(seed?.needs).toContain(`${prefix}deploy-database-migration`)
			expect(seed?.steps.at(-1)?.run).toBe(
				`pnpm exec turystack-infra seed --stage ${stage}`,
			)
			expect(jobs[`${prefix}deploy-app-api`]?.needs).toContain(
				`${prefix}deploy-database-seed`,
			)
			expect(
				workflow(file, ACME_INFRA).jobs[`${prefix}deploy-database-seed`],
			).toBeUndefined()
		}
	})

	it('gives each migration the API names a step of its own, Postgres first, in every deploy', () => {
		const stepsWith = (migrate: Parameters<typeof service>[0]['migrate']) =>
			[
				'main.yml',
				'release.yml',
			].flatMap((file) =>
				Object.values(
					workflow(file, {
						...ACME_INFRA,
						api: service({
							app: 'api',
							migrate,
						}),
					}).jobs,
				)
					.filter((job) => job.name.endsWith('Deploy · Database Migration'))
					.map((job) =>
						job.steps
							.filter((step) =>
								String(step.run).includes('turystack-infra migrate'),
							)
							.map((step) => `${step.name}: ${step.run}`),
					),
			)
		const postgresCommand = 'pnpm -w run database:migrate:postgres'

		expect(
			stepsWith({
				dynamodb: {
					command: 'pnpm -w run database:migrate:dynamodb',
					tables: [
						'idempotent-requests',
					],
				},
				postgres: postgresCommand,
			}),
		).toEqual(
			[
				'dev',
				'stg',
				'prd',
			].map((stage) => [
				`Migrate Postgres: pnpm exec turystack-infra migrate postgres --stage ${stage}`,
				`Migrate DynamoDB: pnpm exec turystack-infra migrate dynamodb --stage ${stage}`,
			]),
		)
		expect(
			stepsWith({
				postgres: postgresCommand,
			})[0],
		).toEqual([
			'Migrate Postgres: pnpm exec turystack-infra migrate postgres --stage dev',
		])
	})

	it('measures the push from the commit the branch was at, not from itself', () => {
		expect(runs(main.jobs['affected-projects'])).toContain(
			'pnpm exec turystack-pipeline affected --base ${{ github.event.before }}',
		)
	})

	it('deploys when a check was skipped as not affected, and never past a job that did not succeed', () => {
		const chain = Object.entries(main.jobs).filter(
			([id]) =>
				id.startsWith('deploy-') ||
				id.startsWith('e2e-smoke-') ||
				id === 'record-deployment',
		)

		expect(chain.length).toBeGreaterThan(5)

		for (const [id, deployJob] of chain) {
			for (const result of [
				'failure',
				'cancelled',
				'skipped',
			]) {
				expect(deployJob?.if, id).toContain(
					`!contains(needs.*.result, '${result}')`,
				)
			}
		}
	})

	it('runs the deploy as a chain: infra, migration, the API on /health, then the rest side by side', () => {
		const jobs = main.jobs

		expect(jobs['deploy-database-migration']?.needs).toEqual([
			'deploy-infra',
		])
		expect(jobs['deploy-app-api']?.needs).toEqual([
			'deploy-database-migration',
		])

		for (const app of [
			'auth',
			'backoffice',
			'blueprint',
			'console',
			'customer',
		]) {
			expect(jobs[`deploy-app-${app}`]?.needs, app).toEqual([
				'deploy-app-api',
			])
		}

		expect(jobs['e2e-smoke-app-api']?.needs).toEqual([
			'record-deployment',
		])
		expect(runs(jobs['deploy-infra'])).toContain(
			'pnpm exec turystack-infra up --stage dev --image ${{ github.sha }}',
		)
		expect(runs(jobs['deploy-app-api'])).toContain(
			'pnpm exec turystack-infra deploy-api --stage dev --image ${{ github.sha }}',
		)
	})

	it('writes the Discord addresses before up, in that step alone, and the budget only when declared', () => {
		const addresses = (infra: InfraDeclaration) => {
			const steps =
				workflow('main.yml', infra).jobs['deploy-infra']?.steps ?? []
			const index = steps.findIndex(
				(step) => step.run === 'pnpm exec turystack-infra discord --stage dev',
			)

			expect(steps[index + 1]?.name).toBe('Deploy Infra')

			return steps[index]?.env
		}

		expect(addresses(ACME_INFRA)).toEqual({
			DISCORD_WEBHOOK_ALERTS: '${{ secrets.DISCORD_WEBHOOK_ALERTS }}',
		})

		const withBudget = {
			...ACME_INFRA,
			budget: budget({
				monthlyLimitUsd: 80,
			}),
		}

		expect(addresses(withBudget)).toEqual({
			DISCORD_WEBHOOK_ALERTS: '${{ secrets.DISCORD_WEBHOOK_ALERTS }}',
			DISCORD_WEBHOOK_BUDGET: '${{ secrets.DISCORD_WEBHOOK_BUDGET }}',
		})
		expect(
			render(withBudget)['main.yml']?.match(
				/secrets\.DISCORD_WEBHOOK_(?:ALERTS|BUDGET)/gu,
			),
		).toHaveLength(2)
	})

	it('builds every app whatever changed and stores its artifact under the sha; no deploy job builds', () => {
		for (const [id, job] of Object.entries(main.jobs)) {
			// Amplify builds the blueprint: its App Build keeps nothing (below).
			if (id.startsWith('app-build-') && id !== 'app-build-app-blueprint') {
				expect(job.if, id).not.toContain('affected-projects')
				expect(job.environment).toBe('dev')
				expect(
					runs(job).some(
						(run) =>
							run.includes('turystack-infra image --sha ${{ github.sha }}') ||
							run.includes('turystack-infra artifact upload'),
					),
					id,
				).toBe(true)
			}

			if (id.startsWith('deploy-') || id.startsWith('record-')) {
				for (const run of runs(job)) {
					expect(run, id).not.toMatch(/run build|pnpm build/)
				}
			}
		}

		expect(runs(main.jobs['app-build-app-console'])).toContain(
			'pnpm exec turystack-infra artifact upload --app console --sha ${{ github.sha }} --from apps/console/dist',
		)
	})

	it('keeps the way to the account of a build that stores what it built, beside the one that stops the run', () => {
		expect(main.jobs['app-build-app-api']?.permissions).toEqual({
			actions: 'write',
			contents: 'read',
			'id-token': 'write',
		})
	})

	it("proves the blueprint builds, keeps nothing of it, and has Amplify build the run's own commit on dev", () => {
		const build = main.jobs['app-build-app-blueprint']
		const deploy = main.jobs['deploy-app-blueprint']

		expect(runs(build)).toContain('pnpm --filter ./apps/blueprint run build')
		expect(
			runs(build).filter((run) => run.includes('turystack-infra')),
		).toEqual([])
		expect(
			build?.steps.some((step) => step.name === 'Assume Deploy Role'),
		).toBe(false)
		expect(build?.permissions).toEqual({
			actions: 'write',
			contents: 'read',
		})
		expect(build?.environment).toBeUndefined()
		expect(runs(deploy)).toContain(
			'pnpm exec turystack-infra deploy-blueprint --stage dev --sha ${{ github.sha }}',
		)
		expect(deploy?.['timeout-minutes']).toBe(50)
		expect(JSON.stringify(main)).not.toContain('.amplify-hosting')
	})

	it('deploys with the dev deploy role and smokes with the dev test role, nothing else', () => {
		const roles = new Set(
			Object.values(main.jobs).flatMap((job) =>
				job.steps
					.map(
						(step) =>
							(step.with as Record<string, string> | undefined)?.[
								'role-to-assume'
							],
					)
					.filter(Boolean),
			),
		)

		expect([
			...roles,
		]).toEqual([
			'arn:aws:iam::${{ vars.AWS_ACCOUNT }}:role/dev-acme-deploy',
			'arn:aws:iam::${{ vars.AWS_ACCOUNT }}:role/dev-acme-tests',
		])

		for (const [id, job] of Object.entries(main.jobs)) {
			if (id.startsWith('e2e-smoke-')) {
				expect(job.environment, id).toBe('dev-tests')
				expect(JSON.stringify(job), id).not.toContain('dev-acme-deploy')
			}
		}
	})
})

describe('release.yml', () => {
	const release = workflow('release.yml')

	it('takes the version typed by hand through stg and prd, without building or asking again', () => {
		expect(release.on).toEqual({
			workflow_dispatch: {
				inputs: {
					version: {
						description:
							'The version to publish, like v1.4.0: a new one, or one that exists',
						required: true,
						type: 'string',
					},
				},
			},
		})
		expect(names('release.yml')).toEqual([
			'Resolve Version',
			'Staging Deploy · Infra',
			'Staging Deploy · Database Migration',
			'Staging Deploy · api',
			'Staging Deploy · auth',
			'Staging Deploy · backoffice',
			'Staging Deploy · blueprint',
			'Staging Deploy · console',
			'Staging Deploy · customer',
			'Staging Record Deployment',
			'Staging E2E Smoke · api',
			'Staging E2E Smoke · auth',
			'Staging E2E Smoke · backoffice',
			'Staging E2E Smoke · console',
			'Staging E2E Smoke · customer',
			'Production Deploy · Infra',
			'Production Deploy · Database Migration',
			'Production Deploy · api',
			'Production Deploy · auth',
			'Production Deploy · backoffice',
			'Production Deploy · blueprint',
			'Production Deploy · console',
			'Production Deploy · customer',
			'Production Record Deployment',
			'Production E2E Smoke · api',
			'Production E2E Smoke · auth',
			'Production E2E Smoke · backoffice',
			'Production E2E Smoke · console',
			'Production E2E Smoke · customer',
			'Notify Discord',
		])
		expect(release.jobs['production-deploy-infra']?.needs).toEqual([
			'resolve-version',
			'staging-e2e-smoke-app-api',
			'staging-e2e-smoke-app-auth',
			'staging-e2e-smoke-app-backoffice',
			'staging-e2e-smoke-app-console',
			'staging-e2e-smoke-app-customer',
		])

		for (const [id, job] of Object.entries(release.jobs)) {
			for (const run of runs(job)) {
				expect(run, id).not.toMatch(
					/run build|pnpm build|artifact upload|turystack-infra image/,
				)
			}

			// A smoke runs the suite's code: the stage's test environment.
			const smoke = id.includes('-e2e-smoke-')

			if (id.startsWith('staging-')) {
				expect(job.environment, id).toBe(smoke ? 'stg-tests' : 'stg')
			}

			if (id.startsWith('production-')) {
				expect(job.environment, id).toBe(smoke ? 'prd-tests' : 'prd')
			}
		}
	})
})

describe('nightly.yml', () => {
	const nightly = workflow('nightly.yml')

	it('runs every project whether it changed or not, and posts to Discord when anything failed', () => {
		expect(nightly.on).toEqual({
			schedule: [
				{
					cron: '0 5 * * *',
				},
			],
			workflow_dispatch: {},
		})
		expect(names('nightly.yml')).toEqual([
			'Setup',
			'Package Build',
			'Dependency Audit',
			'Unit Tests · api',
			'Unit Tests · auth',
			'Unit Tests · backoffice',
			'Unit Tests · console',
			'Unit Tests · customer',
			'Unit Tests · iam',
			'Unit Tests · oauth-clients',
			'Unit Tests · web-ui',
			'E2E Tests · api',
			'E2E Tests · auth',
			'E2E Tests · backoffice',
			'E2E Tests · console',
			'E2E Tests · customer',
			'E2E Full · api',
			'E2E Full · auth',
			'E2E Full · backoffice',
			'E2E Full · console',
			'E2E Full · customer',
			'Infra Drift · dev',
			'Infra Drift · stg',
			'Test Sweeper · dev',
			'Test Sweeper · stg',
			'Test Sweeper · prd',
			'Nightly Result',
			'Notify Discord',
		])

		for (const [id, job] of Object.entries(nightly.jobs)) {
			expect(JSON.stringify(job), id).not.toContain('affected-projects')
		}

		const result = nightly.jobs['nightly-result']

		expect(result?.if).toBe('${{ always() }}')
		expect(result?.needs).toHaveLength(Object.keys(nightly.jobs).length - 2)
		expect(result?.steps.map((step) => step.name)).toEqual([
			'Verify Results',
		])
		expect(nightly.jobs['notify-discord']?.if).toBe(
			"${{ !cancelled() && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) }}",
		)
		// The night runs every case of the local suite, whatever is deployed.
		expect(runs(nightly.jobs['e2e-tests-app-api']).at(-1)).toBe(
			'pnpm --filter ./apps/api run test:e2e',
		)
	})

	it('sweeps each stage through its test audience, under its test role, and checks each for drift with its deploy role', () => {
		for (const stage of [
			'dev',
			'stg',
			'prd',
		]) {
			const sweeper = nightly.jobs[`test-sweeper-${stage}`]

			expect(runs(sweeper).at(-1)).toBe(SWEEP_COMMAND)
			expect(sweeper?.environment).toBe(`${stage}-tests`)
			expect(JSON.stringify(sweeper)).toContain(`role/${stage}-acme-tests`)
			// `prd`: swept with its test role, its deploy role never named.
			expect(nightly.jobs[`infra-drift-${stage}`]?.environment).toBe(
				stage === 'prd' ? undefined : stage,
			)
		}

		expect(SWEEP_COMMAND).toContain('--header "content-type: application/json"')
		expect(SWEEP_COMMAND).toContain("--data '{}'")
		expect(runs(nightly.jobs['infra-drift-stg'])).toContain(
			'pnpm exec turystack-infra drift --stage stg',
		)
		expect(JSON.stringify(nightly)).not.toContain('role/prd-acme-deploy')
	})

	it('sends the sweep a JSON body, and fails printing the report when the sweep leaves anything behind', async () => {
		const received: {
			body: string
			contentType?: string
			key?: string
			method?: string
			url?: string
		}[] = []
		let answer = {
			body: '{"swept":0}',
			status: 200,
		}
		const server = createServer((request, response) => {
			let body = ''

			request.on('data', (chunk: Buffer) => {
				body += chunk.toString()
			})
			request.on('end', () => {
				received.push({
					body,
					contentType: request.headers['content-type'],
					key: String(request.headers['x-api-key']),
					method: request.method,
					url: request.url,
				})
				response.writeHead(answer.status, {
					'content-type': 'application/json',
				})
				response.end(answer.body)
			})
		})

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

		const { port } = server.address() as AddressInfo
		const directory = mkdtempSync(join(tmpdir(), 'pipeline-sweep-'))
		// The step as the runner runs `shell: bash`, the stage's values in the environment.
		const sweep = () =>
			new Promise<{
				code: number
				output: string
			}>((resolve) => {
				execFile(
					'bash',
					[
						'-eo',
						'pipefail',
						'-c',
						SWEEP_COMMAND,
					],
					{
						cwd: directory,
						env: {
							...process.env,
							API_URL: `http://127.0.0.1:${port}`,
							TEST_API_KEY: 'test-key',
						},
					},
					(error, stdout, stderr) => {
						resolve({
							code: error ? Number(error.code ?? 1) : 0,
							output: `${stdout}${stderr}`,
						})
					},
				)
			})

		try {
			expect(await sweep()).toEqual({
				code: 0,
				output: '{"swept":0}',
			})
			expect(received).toEqual([
				{
					body: '{}',
					contentType: 'application/json',
					key: 'test-key',
					method: 'POST',
					url: '/api/v1/test/sweeps',
				},
			])
			// What Express's json() parses: an object, which the body schema takes.
			expect(JSON.parse(received[0]?.body ?? '')).toEqual({})

			answer = {
				body: '{"code":"testing.sweep_incomplete","report":{"left":2}}',
				status: 500,
			}

			const failed = await sweep()

			expect(failed.code).not.toBe(0)
			expect(failed.output).toContain('testing.sweep_incomplete')
			expect(readFileSync(join(directory, 'sweep.json'), 'utf8')).toBe(
				answer.body,
			)
		} finally {
			rmSync(directory, {
				recursive: true,
			})
			await new Promise((resolve) => server.close(resolve))
		}
	})
})

describe('rollback.yml', () => {
	const rollback = workflow('rollback.yml')

	it('takes only a stage, from a fixed list, and redeploys the previous artifact of each piece', () => {
		expect(rollback.on).toEqual({
			workflow_dispatch: {
				inputs: {
					stage: {
						description: 'The stage to roll back to its previous deployment',
						options: [
							'dev',
							'stg',
							'prd',
						],
						required: true,
						type: 'choice',
					},
				},
			},
		})
		expect(names('rollback.yml')).toEqual([
			'Resolve Artifact',
			'Rollback · api',
			'Rollback · auth',
			'Rollback · backoffice',
			'Rollback · blueprint',
			'Rollback · console',
			'Rollback · customer',
			'Record Deployment',
			'Notify Discord',
		])
		expect(runs(rollback.jobs['rollback-app-api'])).toContain(
			'pnpm exec turystack-infra deploy-api --stage ${{ inputs.stage }} --image ${{ needs.resolve-artifact.outputs.sha }}',
		)
		expect(runs(rollback.jobs['record-deployment'])).toContain(
			'pnpm exec turystack-infra record --stage ${{ inputs.stage }} --sha ${{ needs.resolve-artifact.outputs.sha }} --rollback',
		)

		for (const [id, job] of Object.entries(rollback.jobs)) {
			// It reaches no stage: it only tells how the others ended.
			if (id === 'notify-discord') {
				continue
			}

			expect(job.environment, id).toBe('${{ inputs.stage }}')

			for (const run of runs(job)) {
				expect(run, id).not.toMatch(
					/run build|pnpm build|turystack-infra (up|migrate|image)/,
				)
			}
		}
	})
})

describe('the blueprint on Amplify', () => {
	it("has Amplify build the version's commit in stg, then in prd, and the previous recorded commit on a rollback", () => {
		const release = workflow('release.yml')
		const rollback = workflow('rollback.yml')

		for (const [id, stage] of [
			[
				'staging-deploy-app-blueprint',
				'stg',
			],
			[
				'production-deploy-app-blueprint',
				'prd',
			],
		] as const) {
			expect(runs(release.jobs[id]), id).toContain(
				`pnpm exec turystack-infra deploy-blueprint --stage ${stage} --sha \${{ needs.resolve-version.outputs.sha }}`,
			)
			expect(release.jobs[id]?.environment, id).toBe(stage)
			expect(release.jobs[id]?.['timeout-minutes'], id).toBe(50)
		}

		expect(runs(rollback.jobs['rollback-app-blueprint'])).toContain(
			'pnpm exec turystack-infra deploy-blueprint --stage ${{ inputs.stage }} --sha ${{ needs.resolve-artifact.outputs.sha }}',
		)
		expect(rollback.jobs['rollback-app-blueprint']?.needs).toEqual([
			'resolve-artifact',
		])
		expect(rollback.jobs['rollback-app-blueprint']?.['timeout-minutes']).toBe(
			50,
		)
		// One blueprint deploy per stage at a time, whichever workflow runs it:
		// Release and Rollback hold different workflow groups.
		expect(
			[
				workflow('main.yml').jobs['deploy-app-blueprint'],
				release.jobs['staging-deploy-app-blueprint'],
				release.jobs['production-deploy-app-blueprint'],
				rollback.jobs['rollback-app-blueprint'],
			].map((entry) => entry?.concurrency),
		).toEqual(
			[
				'dev',
				'stg',
				'prd',
				'${{ inputs.stage }}',
			].map((stage) => ({
				'cancel-in-progress': false,
				group: `blueprint-${stage}`,
			})),
		)
		expect(
			runs(rollback.jobs['rollback-app-blueprint']).filter((run) =>
				run.includes('artifact download'),
			),
		).toEqual([])
	})
})

describe('workers', () => {
	it('deploy from their artifact through nestjs-events, side by side with the sites, and are diffed in the preview', () => {
		const infra: InfraDeclaration = {
			...ACME_INFRA,
			workers: {
				app: 'workers',
				kind: 'workers',
			},
		}
		const main = workflow('main.yml', infra)
		const pullRequest = workflow('pull-request.yml', infra)

		expect(runs(main.jobs['deploy-app-workers'])).toEqual([
			'pnpm install --frozen-lockfile',
			'pnpm exec turystack-infra artifact download --app workers --sha ${{ github.sha }} --to .',
			'pnpm exec turystack-infra release-lock --stage dev',
			'pnpm --filter ./apps/workers exec nestjs-events deploy --stage dev --no-build',
		])
		expect(main.jobs['deploy-app-workers']?.needs).toEqual([
			'deploy-app-api',
		])
		expect(runs(pullRequest.jobs['infra-preview'])).toContain(
			'pnpm --filter ./apps/workers exec nestjs-events diff --stage dev',
		)
	})
})

/**
 * A stage with `realtime` gets its authorizer from the workers artifact of
 * the commit, in the workers' job after `up`; without it nothing changes.
 */
describe('realtime', () => {
	const WITH_WORKERS = {
		...ACME,
		apps: [
			...ACME.apps,
			{
				kind: 'workers' as const,
				name: 'workers',
			},
		],
	}
	const WORKERS_INFRA: InfraDeclaration = {
		...ACME_INFRA,
		workers: workers({
			app: 'workers',
		}),
	}
	const REALTIME_INFRA: InfraDeclaration = {
		...WORKERS_INFRA,
		realtime: realtime({
			authorizer: {
				bundle: 'dist/realtime-authorizer.mjs',
			},
		}),
	}
	const parsed = (file: string, infra: InfraDeclaration) =>
		parse(renderWorkflows(WITH_WORKERS, infra)[file] ?? '') as Workflow
	const DEPLOY_REALTIME = 'turystack-infra deploy-realtime'

	it.each(DEPLOYS)(
		'%s with realtime matches the reviewed file byte for byte',
		async (file) => {
			await expect(
				renderWorkflows(WITH_WORKERS, REALTIME_INFRA)[file],
			).toMatchFileSnapshot(`__snapshots__/realtime/${file}`)
		},
	)

	it('deploys the authorizer in the workers job of every stage, after up, with the commit deployed', () => {
		const main = parsed('main.yml', REALTIME_INFRA)
		const release = parsed('release.yml', REALTIME_INFRA)

		expect(runs(main.jobs['deploy-app-workers'])).toEqual([
			'pnpm install --frozen-lockfile',
			'pnpm exec turystack-infra artifact download --app workers --sha ${{ github.sha }} --to .',
			'pnpm exec turystack-infra release-lock --stage dev',
			'pnpm --filter ./apps/workers exec nestjs-events deploy --stage dev --no-build',
			'pnpm exec turystack-infra deploy-realtime --stage dev --sha ${{ github.sha }}',
		])
		expect(main.jobs['deploy-app-workers']?.needs).toEqual([
			'deploy-app-api',
		])
		expect(main.jobs['deploy-app-api']?.needs).toEqual([
			'deploy-database-migration',
		])
		expect(main.jobs['deploy-database-migration']?.needs).toEqual([
			'deploy-infra',
		])

		for (const [job, stage] of [
			[
				'staging-deploy-app-workers',
				'stg',
			],
			[
				'production-deploy-app-workers',
				'prd',
			],
		] as const) {
			expect(
				runs(release.jobs[job]).filter((run) => run.includes(DEPLOY_REALTIME)),
				job,
			).toEqual([
				`pnpm exec turystack-infra deploy-realtime --stage ${stage} --sha \${{ needs.resolve-version.outputs.sha }}`,
			])
		}
	})

	it('rolls the authorizer back to the previous commit with the workers', () => {
		const rollback = parsed('rollback.yml', REALTIME_INFRA)

		expect(
			runs(rollback.jobs['rollback-app-workers']).filter((run) =>
				run.includes(DEPLOY_REALTIME),
			),
		).toEqual([
			'pnpm exec turystack-infra deploy-realtime --stage ${{ inputs.stage }} --sha ${{ needs.resolve-artifact.outputs.sha }}',
		])
	})

	it('keeps the workers dist the bundle sits in, in the artifact the step downloads', () => {
		const main = parsed('main.yml', REALTIME_INFRA)
		const stored = Object.values(main.jobs)
			.flatMap((job) => runs(job))
			.filter((run) => run.includes('artifact upload --app workers'))

		expect(stored).toEqual([
			"pnpm exec turystack-infra artifact upload --app workers --sha ${{ github.sha }} --from . --include 'apps/workers/dist domains/*/dist packages/*/dist'",
		])
	})

	it.each(DEPLOYS)(
		'%s without realtime is the same file less the Deploy Realtime steps',
		(file) => {
			const without = renderWorkflows(WITH_WORKERS, WORKERS_INFRA)[file] ?? ''
			const withRealtime =
				renderWorkflows(WITH_WORKERS, REALTIME_INFRA)[file] ?? ''

			expect(without).not.toContain('deploy-realtime')
			expect(
				withRealtime.replace(
					/\n *- name: Deploy Realtime\n *run: [^\n]*deploy-realtime[^\n]*/g,
					'',
				),
			).toBe(without)
		},
	)
})

/**
 * Every app with an E2E suite — the SPAs once they ship one, and workers
 * when the repository has them — gets its E2E Smoke after each deploy and
 * its E2E Full every night.
 */
describe('an API as functions', () => {
	const INFRA: InfraDeclaration = {
		...ACME_INFRA,
		api: service({
			app: 'api',
			migrate: 'pnpm database:migrate',
			runtime: {
				default: 'serverless',
				prd: 'fargate',
			},
		}),
		workers: workers({
			app: 'workers',
		}),
	}

	it('stores the functions of the commit beside the image the migration runs from', () => {
		expect(
			runs(workflow('main.yml', INFRA).jobs['app-build-app-api']).filter(
				(run) => /turystack-infra|nestjs-serverless/.test(run),
			),
		).toEqual([
			'pnpm exec turystack-infra image --sha ${{ github.sha }}',
			'pnpm --filter ./apps/api exec nestjs-serverless build',
			'pnpm exec turystack-infra artifact upload --app api-functions --sha ${{ github.sha }} --from apps/api/dist-functions',
		])
	})

	it('changes nothing else of any workflow', () => {
		const steps =
			/\n *- name: (?:Build|Store) Functions\n *run: [^\n]*(?:nestjs-serverless|api-functions)[^\n]*/g
		const containers = render({
			...INFRA,
			api: ACME_INFRA.api,
		})

		for (const [file, content] of Object.entries(render(INFRA))) {
			expect(content.replace(steps, ''), file).toBe(containers[file])
		}
	})
})

describe('E2E for every app with a suite', () => {
	const EVERY_APP = {
		...ACME,
		apps: [
			...ACME.apps.map((app) => ({
				kind: app.kind,
				name: app.name,
			})),
			{
				kind: 'workers' as const,
				name: 'workers',
			},
		],
	}
	const EVERY_APP_INFRA = {
		...ACME_INFRA,
		workers: workers({
			app: 'workers',
		}),
	}
	const rendered = renderWorkflows(EVERY_APP, EVERY_APP_INFRA)
	const parsed = (file: string) => parse(rendered[file] ?? '') as Workflow
	const SUITES = [
		'api',
		'auth',
		'backoffice',
		'console',
		'customer',
		'workers',
	]
	const WEB_SUITES = [
		'auth',
		'backoffice',
		'console',
		'customer',
	]

	it('names every job and step of all five by the owner rule', () => {
		for (const entry of WORKFLOWS) {
			const workflowOf = parsed(entry.file)
			const all = Object.values(workflowOf.jobs).flatMap((job) => [
				job.name,
				...job.steps.map((step) => String(step.name)),
			])

			expect(
				all.filter((name) => !followsNameRule(name)),
				entry.file,
			).toEqual([])
		}
	})

	it('smokes every deployed app with a suite after the deploy is recorded — never the blueprint — in the stage it deployed', () => {
		const main = parsed('main.yml')
		const smoke = Object.entries(main.jobs).filter(([, job]) =>
			job.name.startsWith('E2E Smoke · '),
		)

		expect(smoke.map(([, job]) => job.name)).toEqual(
			SUITES.map((app) => `E2E Smoke · ${app}`),
		)

		for (const [, job] of smoke) {
			const app = job.name.replace('E2E Smoke · ', '')

			expect(job.needs).toEqual([
				'record-deployment',
			])
			expect(job.env).toEqual({
				STAGE: 'dev',
			})
			expect(runs(job)).toEqual([
				'pnpm install --frozen-lockfile',
				`pnpm --filter "{./apps/${app}}^..." run --if-present build`,
				...(WEB_SUITES.includes(app)
					? [
							'pnpm exec playwright install --with-deps chromium',
						]
					: []),
				'pnpm exec turystack-infra env --stage dev --keys API_URL,TEST_API_KEY,AUTH_APP_URL,BACKOFFICE_ORIGIN,CONSOLE_ORIGIN,CUSTOMER_ORIGIN',
				`pnpm --filter ./apps/${app} run test:smoke`,
			])
			expect(job.steps.at(-1)).toMatchObject({
				if: '${{ always() }}',
				with: {
					name: `e2e-smoke-dev-app-${app}`,
					path: `apps/${app}/e2e-results`,
				},
			})
		}
	})

	it('enters production only after every staging smoke passed, and smokes production with STAGE=prd', () => {
		const release = parsed('release.yml')

		expect(release.jobs['production-deploy-infra']?.needs).toEqual([
			'resolve-version',
			...SUITES.map((app) => `staging-e2e-smoke-app-${app}`),
		])
		expect(release.jobs['production-e2e-smoke-app-api']?.env).toEqual({
			STAGE: 'prd',
		})
	})

	it('runs E2E Full of every app with a suite every night, against dev', () => {
		const nightly = parsed('nightly.yml')
		const full = Object.values(nightly.jobs).filter((job) =>
			job.name.startsWith('E2E Full · '),
		)

		expect(full.map((job) => job.name)).toEqual(
			SUITES.map((app) => `E2E Full · ${app}`),
		)

		for (const job of full) {
			expect(job.environment).toBe('dev-tests')
			expect(runs(job).at(-1)).toMatch(/run test:e2e:full$/u)
		}

		expect(nightly.jobs['nightly-result']?.needs).toEqual(
			expect.arrayContaining(SUITES.map((app) => `e2e-full-app-${app}`)),
		)
	})

	it('installs the browser in a web suite only, in the app folder, after its packages build', () => {
		const jobs = [
			...Object.values(parsed('main.yml').jobs),
			...Object.values(parsed('release.yml').jobs),
			...Object.values(parsed('nightly.yml').jobs),
		].filter((job) => /E2E (Smoke|Full) · /u.test(job.name))

		expect(jobs.length).toBe(SUITES.length * 4)

		for (const job of jobs) {
			const app = job.name.replace(/^.*E2E (Smoke|Full) · /u, '')
			const install = job.steps.find((step) => step.name === 'Install Browsers')
			const names = job.steps.map((step) => step.name)

			if (WEB_SUITES.includes(app)) {
				expect(install, job.name).toEqual({
					name: 'Install Browsers',
					run: 'pnpm exec playwright install --with-deps chromium',
					'working-directory': `apps/${app}`,
				})
				expect(names.indexOf('Install Browsers'), job.name).toBe(
					names.indexOf('Build Packages') + 1,
				)
			} else {
				expect(install, job.name).toBeUndefined()
			}
		}
	})

	it('leaves an app declared without a suite out of both', () => {
		const withoutConsoleSuite = {
			...ACME,
			apps: ACME.apps.map((app) =>
				app.name === 'console'
					? {
							...app,
							e2eTests: false,
						}
					: app,
			),
		}
		const rendered = renderWorkflows(withoutConsoleSuite, ACME_INFRA)
		const main = rendered['main.yml'] ?? ''
		const nightly = rendered['nightly.yml'] ?? ''

		expect(main).toContain('E2E Smoke · api')
		expect(main).toContain('E2E Smoke · auth')
		expect(main).not.toContain('E2E Smoke · console')
		expect(nightly).toContain('E2E Full · api')
		expect(nightly).not.toContain('E2E Full · console')
	})
})

describe('declared stages', () => {
	const PRD_ONLY: InfraDeclaration = {
		...ACME_INFRA,
		stages: [
			'prd',
		],
	}

	it('builds with the prd role in Main, deploys nothing there, and releases straight to prd', () => {
		const main = workflow('main.yml', PRD_ONLY)
		const release = workflow('release.yml', PRD_ONLY)

		expect(Object.keys(main.jobs).some((id) => id.startsWith('deploy-'))).toBe(
			false,
		)
		expect(main.concurrency).toEqual({
			'cancel-in-progress': false,
			group: 'main',
		})
		expect(main.jobs['app-build-app-api']?.environment).toBe('prd')
		expect(JSON.stringify(main)).not.toContain('dev-acme')
		expect(
			Object.keys(release.jobs).some((id) => id.startsWith('staging-')),
		).toBe(false)
		expect(release.jobs['production-deploy-infra']?.needs).toEqual([
			'resolve-version',
		])
	})

	it('never queues a Rollback behind a Release: own groups, and each refuses to deploy while the other runs', () => {
		const release = workflow('release.yml', PRD_ONLY)
		const rollback = workflow('rollback.yml', PRD_ONLY)

		expect(release.concurrency).toEqual({
			'cancel-in-progress': false,
			group: 'release',
		})
		expect(rollback.concurrency).toEqual({
			'cancel-in-progress': false,
			group: 'deploy-${{ inputs.stage }}',
		})

		const guarded = (jobs: typeof release.jobs, name: string): string[] =>
			Object.entries(jobs)
				.filter(([, entry]) => entry.steps[0]?.name === name)
				.map(([id]) => id)
				.sort()

		// Every job that deploys, so re-running one failed job keeps the guard
		// (a re-run never re-runs the jobs before it).
		expect(guarded(rollback.jobs, 'Refuse While Release Runs')).toEqual(
			Object.keys(rollback.jobs)
				.filter((id) => id !== 'notify-discord')
				.sort(),
		)
		expect(guarded(release.jobs, 'Refuse While Rollback Runs')).toEqual(
			Object.entries(release.jobs)
				.filter(([, entry]) => entry.environment === 'prd')
				.map(([id]) => id)
				.sort(),
		)
		expect(guarded(release.jobs, 'Refuse While Rollback Runs')).toContain(
			'production-deploy-app-api',
		)

		for (const entry of [
			...Object.values(rollback.jobs),
			release.jobs['production-deploy-app-api'],
		]) {
			expect(entry?.permissions).toMatchObject({
				actions: 'read',
			})
		}

		const releaseGuard = String(
			release.jobs['production-deploy-infra']?.steps[0]?.run,
		)
		const rollbackGuard = String(
			rollback.jobs['resolve-artifact']?.steps[0]?.run,
		)

		// A Rollback queued for its runner holds a Release back too.
		expect(releaseGuard).toContain(
			'for status in queued requested pending waiting in_progress; do',
		)
		expect(releaseGuard).toContain('--workflow rollback.yml --status "$status"')
		expect(rollbackGuard).toContain(
			'for status in queued requested pending in_progress; do',
		)
		expect(rollbackGuard).toContain('--workflow release.yml')
	})

	it('names only prd anywhere, and has no Infra Preview, E2E Full or drift without dev, and still runs the whole local suite and the sweep at night', () => {
		const rendered = render(PRD_ONLY)
		const text = Object.values(rendered).join('\n')

		expect(text).not.toMatch(/--stage (dev|stg)\b/)
		expect(text).not.toMatch(/(dev|stg)-acme-(deploy|tests)/)
		expect(text).not.toContain('acme-preview')
		expect(rendered['pull-request.yml']).not.toContain('Infra Preview')

		const nightly = workflow('nightly.yml', PRD_ONLY)

		expect(
			Object.keys(nightly.jobs).filter(
				(id) => id.startsWith('e2e-full-') || id.startsWith('infra-drift-'),
			),
		).toEqual([])
		expect(Object.keys(nightly.jobs)).toEqual(
			expect.arrayContaining([
				'e2e-tests-app-api',
				'notify-discord',
				'test-sweeper-prd',
			]),
		)
		expect(
			(
				workflow('rollback.yml', PRD_ONLY).on as {
					workflow_dispatch: {
						inputs: {
							stage: {
								options: string[]
							}
						}
					}
				}
			).workflow_dispatch.inputs.stage.options,
		).toEqual([
			'prd',
		])
	})

	it('assumes prd only from a workflow its role trusts, Main included', () => {
		for (const entry of WORKFLOWS) {
			for (const [id, job] of Object.entries(
				workflow(entry.file, PRD_ONLY).jobs,
			)) {
				for (const step of job.steps) {
					const arn = (step.with as Record<string, string> | undefined)?.[
						'role-to-assume'
					]

					if (arn?.endsWith(':role/prd-acme-deploy')) {
						expect(
							deployRoleWorkflows('prd', [
								'prd',
							]),
							`${entry.file} › ${id}`,
						).toContain(entry.id)
					}
				}
			}
		}
	})

	it("takes a Release through the project's own stages one by one, before staging and production", () => {
		const infra: InfraDeclaration = {
			...ACME_INFRA,
			stages: [
				'dev',
				'stg',
				'prd',
				'qa',
				'demo',
			],
		}
		const { jobs } = workflow('release.yml', infra)
		const needs = (id: string) =>
			(jobs[id]?.needs ?? []).filter((job) => job !== 'resolve-version')

		expect(jobs['qa-deploy-infra']?.name).toBe('Qa Deploy · Infra')
		expect(needs('qa-deploy-infra')).toEqual([])
		expect(needs('demo-deploy-infra').length).toBeGreaterThan(0)
		expect(needs('demo-deploy-infra').every((id) => id.startsWith('qa-'))).toBe(
			true,
		)
		expect(
			needs('staging-deploy-infra').every((id) => id.startsWith('demo-')),
		).toBe(true)
		expect(
			needs('production-deploy-infra').every((id) => id.startsWith('staging-')),
		).toBe(true)
		expect(jobs['qa-deploy-infra']?.steps[0]?.name).toBe(
			'Refuse While Rollback Runs',
		)
		expect(Object.keys(workflow('nightly.yml', infra).jobs).join()).toContain(
			'qa',
		)
		expect(render(infra)['rollback.yml']).toContain('- qa')
		expect(
			Object.values(jobs).filter((job) => !followsNameRule(job.name)),
		).toEqual([])
	})

	it('renders no Release when only dev is declared', () => {
		expect(
			Object.keys(
				render({
					...ACME_INFRA,
					stages: [
						'dev',
					],
				}),
			),
		).not.toContain('release.yml')
	})

	it("builds the API on GitHub's arm64 runner when a stage runs it on the host, and only the API", () => {
		const host: InfraDeclaration = {
			...PRD_ONLY,
			api: service({
				app: 'api',
				migrate: 'pnpm database:migrate',
				runtime: 'host',
			}),
			database: postgres({
				pooler: 'pgbouncer',
				runtime: 'host',
			}),
			network: network({
				host: {
					instanceType: 't4g.medium',
				},
				natGateways: 'host',
			}),
		}
		const main = workflow('main.yml', host)

		expect(main.jobs['app-build-app-api']?.['runs-on']).toBe('ubuntu-24.04-arm')
		expect(main.jobs['app-build-app-console']?.['runs-on']).toBe(
			'ubuntu-latest',
		)
		expect(workflow('main.yml').jobs['app-build-app-api']?.['runs-on']).toBe(
			'ubuntu-latest',
		)
	})
})
