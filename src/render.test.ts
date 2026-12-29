import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { ACME, ACME_ALL_SERVICES } from './__fixtures__/declaration.js'
import {
	JOB_KEYS,
	SERVICE_KEYS,
	STEP_KEYS,
	WORKFLOW_KEYS,
} from './__fixtures__/github-keys.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import type { PipelineDeclaration } from './declaration.js'
import { followsNameRule, STAGE_NAMES, WORKFLOWS } from './names.js'
import { GENERATED_MARKER, isGenerated, renderWorkflows } from './render.js'

type Step = Record<string, unknown>
type Job = {
	env?: Record<string, string>
	if?: string
	name: string
	needs?: string[]
	services?: Record<string, Record<string, unknown>>
	steps: Step[]
} & Record<string, unknown>
type Workflow = {
	jobs: Record<string, Job>
	name: string
} & Record<string, unknown>

function pullRequest(declaration: PipelineDeclaration = ACME): {
	text: string
	workflow: Workflow
} {
	const text =
		renderWorkflows(declaration, ACME_INFRA)['pull-request.yml'] ?? ''

	return {
		text,
		workflow: parse(text) as Workflow,
	}
}

describe('renderWorkflows', () => {
	it('renders the Pull Request alone without infra/infra.ts, and all five workflows with it', () => {
		expect(Object.keys(renderWorkflows(ACME))).toEqual([
			'pull-request.yml',
		])
		expect(Object.keys(renderWorkflows(ACME, ACME_INFRA))).toEqual(
			WORKFLOWS.map((workflow) => workflow.file),
		)
		expect(WORKFLOWS.map((workflow) => workflow.name)).toEqual([
			'Pull Request',
			'Main',
			'Release',
			'Nightly',
			'Rollback',
		])

		const withoutInfra = renderWorkflows(ACME)['pull-request.yml'] ?? ''

		expect(withoutInfra).not.toContain('Infra Preview')
		expect(withoutInfra).not.toContain('Infra Sync')
		expect(withoutInfra).not.toContain('id-token')
	})

	it('matches the reviewed pull-request.yml byte for byte', async () => {
		await expect(pullRequest().text).toMatchFileSnapshot(
			'__snapshots__/pull-request.yml',
		)
	})

	it('is deterministic: the same declaration, in any order, renders the same bytes', () => {
		const shuffled: PipelineDeclaration = {
			...ACME,
			apps: [
				...ACME.apps,
			].reverse(),
			domains: [
				...ACME.domains,
			].reverse(),
			packages: [
				...ACME.packages,
			].reverse(),
		}

		expect(pullRequest(shuffled).text).toBe(pullRequest().text)
		expect(pullRequest().text).toBe(pullRequest().text)
	})

	it('opens with the generated header', () => {
		const { text } = pullRequest()

		expect(text.startsWith(`# ${GENERATED_MARKER}\n`)).toBe(true)
		expect(isGenerated(text)).toBe(true)
		expect(isGenerated('name: Mine\n')).toBe(false)
	})

	it('refuses a declaration it cannot render, saying why', () => {
		expect(() =>
			renderWorkflows({
				...ACME,
				domains: [
					{
						name: 'Order',
					},
				],
			}),
		).toThrow('"Order" is not a folder name')
	})
})

describe('the domain that joins the others', () => {
	const { workflow } = pullRequest({
		...ACME,
		domains: [
			...ACME.domains,
			{
				name: '~orchestration',
			},
		],
	})
	const job = workflow.jobs['unit-tests-domain-orchestration']

	it('has a Unit Tests job of its own, on its folder', () => {
		expect(job?.name).toBe('Unit Tests · orchestration')
		expect(job?.if).toContain("'domains/~orchestration'")
		expect(job?.steps).toContainEqual(
			expect.objectContaining({
				run: 'pnpm --filter ./domains/~orchestration run test:coverage',
			}),
		)
	})

	it('gives every job an id GitHub takes and a name of the owner rule', () => {
		for (const [id, entry] of Object.entries(workflow.jobs)) {
			expect(id).toMatch(/^[A-Za-z_][A-Za-z0-9_-]*$/)
			expect(followsNameRule(entry.name)).toBe(true)
		}
	})
})

describe('pull-request.yml', () => {
	const { workflow } = pullRequest()
	const jobs = Object.entries(workflow.jobs)

	it('names the workflow, every job and every step by the owner rule', () => {
		const names = [
			workflow.name,
			...jobs.flatMap(([, job]) => [
				job.name,
				...job.steps.map((step) => String(step.name)),
			]),
		]

		expect(names.filter((name) => !followsNameRule(name))).toEqual([])
		expect(workflow.name).toBe('Pull Request')
	})

	it('holds the rule itself to the owner examples', () => {
		for (const name of [
			'Unit Tests · console',
			'App Build · api',
			'E2E Smoke',
			'Unit Tests · order-item',
			'Static Checks',
		]) {
			expect(followsNameRule(name), name).toBe(true)
		}

		for (const name of [
			'unit tests',
			'Unit tests',
			'Testes Unitários',
			'Unit Tests - console',
			'App Build · Api',
			'E2e Smoke',
		]) {
			expect(followsNameRule(name), name).toBe(false)
		}

		expect(
			Object.values(STAGE_NAMES).filter((name) => !followsNameRule(name)),
		).toEqual([])
		expect(
			WORKFLOWS.map((workflow) => workflow.name).filter(
				(name) => !followsNameRule(name),
			),
		).toEqual([])
	})

	it('runs the stages in order, with the job names of roadmap 29', () => {
		expect(jobs.map(([, job]) => job.name)).toEqual([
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
			'Infra Preview',
			'Pull Request Result',
			'Notify Discord',
		])
	})

	it('uses only keys GitHub Actions accepts, and a step either uses an action or runs a script', () => {
		expect(
			Object.keys(workflow).filter((key) => !WORKFLOW_KEYS.includes(key)),
		).toEqual([])

		for (const [id, job] of jobs) {
			expect(id).toMatch(/^[A-Za-z_][A-Za-z0-9_-]*$/)
			expect(Object.keys(job).filter((key) => !JOB_KEYS.includes(key))).toEqual(
				[],
			)
			expect(job['runs-on']).toBe('ubuntu-latest')
			expect(job['timeout-minutes']).toBeGreaterThan(0)

			for (const step of job.steps) {
				expect(
					Object.keys(step).filter((key) => !STEP_KEYS.includes(key)),
				).toEqual([])
				expect('uses' in step !== 'run' in step).toBe(true)
			}

			for (const service of Object.values(job.services ?? {})) {
				expect(
					Object.keys(service).filter((key) => !SERVICE_KEYS.includes(key)),
				).toEqual([])
			}
		}
	})

	it('needs only jobs defined before it, and reads only the outputs of jobs it needs', () => {
		const seen = new Set<string>()

		for (const [id, job] of jobs) {
			for (const need of job.needs ?? []) {
				expect(seen.has(need), `${id} needs ${need}`).toBe(true)
			}

			const text = JSON.stringify(job)

			for (const match of text.matchAll(/needs\.([a-z0-9-]+)\./g)) {
				expect(job.needs ?? []).toContain(match[1])
			}

			seen.add(id)
		}
	})

	it('cancels the previous run of the same pull request and reads the repository only', () => {
		expect(workflow.concurrency).toEqual({
			'cancel-in-progress': true,
			group: `pull-request-\${{ github.event.pull_request.number }}`,
		})
		expect(workflow.permissions).toEqual({
			contents: 'read',
		})
		expect(workflow.on).toEqual({
			pull_request: {
				branches: [
					'main',
				],
			},
		})
	})

	it('runs a per-project job only when Affected Projects lists its folder', () => {
		for (const [id, job] of jobs) {
			const perProject = job.name.includes(' · ')

			if (!perProject) {
				continue
			}

			const project = job.name.split(' · ')[1]
			const group = id.includes('-app-')
				? 'apps'
				: id.includes('-domain-')
					? 'domains'
					: 'packages'

			expect(job.if).toContain(
				`contains(fromJSON(needs.affected-projects.outputs.projects), '${group}/${project}')`,
			)
		}
	})

	it('starts Postgres alone for the declaration turystack create writes: no Redis, no DynamoDB, in any job', () => {
		const { text } = pullRequest()
		const domain = workflow.jobs['unit-tests-domain-iam']
		const e2e = workflow.jobs['e2e-tests-app-api']

		expect(Object.keys(domain?.services ?? {})).toEqual([
			'postgres',
		])
		expect(domain?.services?.postgres?.image).toBe('postgres:16-alpine')
		expect(domain?.env).toEqual({
			TEST_DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/test',
		})
		expect(domain?.steps.find((step) => step.name === 'Unit Tests')?.run).toBe(
			'pnpm --filter ./domains/iam run test:coverage',
		)
		expect(Object.keys(e2e?.services ?? {})).toEqual([
			'postgres',
		])
		expect(Object.keys(e2e?.env ?? {})).toEqual([
			'DATABASE_URL',
			'E2E_DATABASE_URL',
			'STAGE',
		])
		expect(text).not.toMatch(/redis|dynamodb|REDIS_URL|DYNAMODB_ENDPOINT/iu)
	})

	it("starts DynamoDB and Redis, with their variables, once the declaration names them — in a domain's tests and on the local target", () => {
		const { workflow: all } = pullRequest(ACME_ALL_SERVICES)
		const domain = all.jobs['unit-tests-domain-iam']

		expect(Object.keys(domain?.services ?? {})).toEqual([
			'dynamodb',
			'postgres',
			'redis',
		])
		expect(domain?.services?.dynamodb?.image).toBe(
			'amazon/dynamodb-local:2.5.2',
		)
		expect(domain?.services?.redis?.image).toBe('valkey/valkey:9.1.4-alpine')
		expect(domain?.env).toEqual({
			AWS_REGION: 'us-east-1',
			DYNAMODB_ENDPOINT: 'http://localhost:8000',
			REDIS_URL: 'redis://localhost:6379',
			TEST_DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/test',
		})

		for (const id of [
			'e2e-tests-app-api',
			'e2e-tests-app-console',
		]) {
			const e2e = all.jobs[id]

			expect(Object.keys(e2e?.services ?? {}), id).toEqual([
				'dynamodb',
				'postgres',
				'redis',
			])
			expect(e2e?.env, id).toMatchObject({
				AWS_REGION: 'us-east-1',
				DYNAMODB_ENDPOINT: 'http://localhost:8000',
				REDIS_URL: 'redis://localhost:6379',
			})
			expect(e2e?.env, id).not.toHaveProperty('TEST_DATABASE_URL')
		}

		const { workflow: redisOnly } = pullRequest({
			...ACME,
			services: {
				postgres: '16-alpine',
				redis: '9.1.4-alpine',
			},
		})

		expect(
			Object.keys(redisOnly.jobs['e2e-tests-app-api']?.services ?? {}),
		).toEqual([
			'postgres',
			'redis',
		])
		expect(
			Object.keys(redisOnly.jobs['unit-tests-domain-iam']?.env ?? {}),
		).toEqual([
			'TEST_DATABASE_URL',
			'REDIS_URL',
		])
	})

	it('runs the E2E Tests on the repository’s compose once Floci is declared: no Postgres service, no database variables, the compose started before the suite and its logs on a failure', () => {
		const { text, workflow: onFloci } = pullRequest({
			...ACME,
			services: {
				floci: '2.5.0-compat',
				postgres: '16-alpine',
			},
		})

		for (const id of [
			'e2e-tests-app-api',
			'e2e-tests-app-console',
		]) {
			const e2e = onFloci.jobs[id]
			const steps = (e2e?.steps ?? []).map((step) => step.name)

			expect(e2e, id).not.toHaveProperty('services')
			expect(e2e?.env, id).toEqual({
				STAGE: 'dev',
			})
			expect(e2e?.['timeout-minutes'], id).toBe(25)
			expect(
				e2e?.steps.find((step) => step.name === 'Start Local Services')?.run,
				id,
			).toBe('pnpm docker:up')
			expect(steps.indexOf('Start Local Services'), id).toBeGreaterThan(
				steps.indexOf('Prepare Environment'),
			)
			expect(steps.indexOf('Start Local Services'), id).toBeLessThan(
				steps.indexOf('E2E Tests'),
			)

			const logs = e2e?.steps.find(
				(step) => step.name === 'Local Services Logs',
			)

			expect(logs?.if, id).toBe('${{ failure() }}')
			expect(logs?.run, id).toContain(
				'docker compose logs --no-color --timestamps',
			)
			expect(logs?.run, id).toContain('--filter name=floci-aws-')
		}

		// A domain's database cases keep their Postgres service container.
		expect(
			Object.keys(onFloci.jobs['unit-tests-domain-iam']?.services ?? {}),
		).toEqual([
			'postgres',
		])
		expect(text).not.toContain('infra:local')
	})

	it('starts no service container beside the compose: it runs every local service, and the app reads them from .env.example', () => {
		const { workflow: all } = pullRequest({
			...ACME_ALL_SERVICES,
			services: {
				...ACME_ALL_SERVICES.services,
				floci: '2.5.0-compat',
			},
		})
		const e2e = all.jobs['e2e-tests-app-api']

		expect(e2e).not.toHaveProperty('services')
		expect(e2e?.env).toEqual({
			STAGE: 'dev',
		})
		expect(
			Object.keys(all.jobs['unit-tests-domain-iam']?.services ?? {}),
		).toEqual([
			'dynamodb',
			'postgres',
			'redis',
		])
	})

	it('writes no services block and no empty env for a repository that declares no service', () => {
		const { text, workflow: none } = pullRequest({
			...ACME,
			services: {},
		})

		expect(none.jobs['unit-tests-domain-iam']).not.toHaveProperty('services')
		expect(none.jobs['unit-tests-domain-iam']).not.toHaveProperty('env')
		expect(none.jobs['e2e-tests-app-api']).not.toHaveProperty('services')
		expect(text).not.toContain('{}\n')
	})

	it('holds the floor once per project, unit and database cases together, and starts the services for a domain only', () => {
		const { workflow: withOrder } = pullRequest({
			...ACME,
			domains: [
				{
					name: 'iam',
				},
				{
					name: 'order',
				},
			],
		})
		const unitRun = (id: string) =>
			withOrder.jobs[id]?.steps.find((step) => step.name === 'Unit Tests')?.run

		for (const id of Object.keys(withOrder.jobs).filter((key) =>
			key.startsWith('unit-tests-'),
		)) {
			expect(unitRun(id), id).toMatch(/ run test:coverage$/u)
		}

		expect(
			Object.keys(withOrder.jobs['unit-tests-domain-order']?.services ?? {}),
		).toEqual([
			'postgres',
		])
		expect(withOrder.jobs['unit-tests-app-console']).not.toHaveProperty(
			'services',
		)
		expect(
			Object.keys(withOrder.jobs).filter((key) =>
				/^(?:integration-tests|coverage)-/u.test(key),
			),
		).toEqual([])
	})

	it('never runs a script with --if-present where the job exists to run it', () => {
		for (const [id, job] of jobs) {
			const testing = id.startsWith('unit-tests-')

			if (!testing) {
				continue
			}

			for (const step of job.steps) {
				expect(String(step.run ?? ''), id).not.toContain('--if-present')
			}
		}
	})

	it('uploads the coverage of every test job under a stable name', () => {
		expect(workflow.jobs['unit-tests-app-console']?.steps.at(-2)).toEqual({
			name: 'Upload Unit Tests Coverage',
			uses: 'actions/upload-artifact@v4',
			with: {
				'if-no-files-found': 'error',
				name: 'coverage-unit-tests-app-console',
				path: 'apps/console/coverage',
				'retention-days': 7,
			},
		})
		expect(
			workflow.jobs['unit-tests-domain-iam']?.steps.at(-2)?.with,
		).toMatchObject({
			name: 'coverage-unit-tests-domain-iam',
			path: 'domains/iam/coverage',
		})
	})

	it('never restores a build output from another commit', () => {
		for (const [id, job] of jobs) {
			for (const step of job.steps) {
				expect(String(step.uses ?? ''), `${id} › ${step.name}`).not.toMatch(
					/^actions\/cache@/,
				)
			}
		}
	})

	it('builds every app after the checks, even when some test jobs were skipped', () => {
		const build = workflow.jobs['app-build-app-console']

		expect(build?.needs).toEqual(
			expect.arrayContaining([
				'package-build',
				'static-checks',
				'pattern-gates',
				'unit-tests-app-console',
				'unit-tests-domain-iam',
			]),
		)
		expect(build?.if).toContain('!cancelled()')
		expect(build?.steps.at(-2)?.run).toBe(
			'pnpm --filter ./apps/console run build',
		)
	})

	it('checks the contract, the pipeline and the patterns', () => {
		const staticChecks = workflow.jobs['static-checks']?.steps.map(
			(step) => step.name,
		)

		expect(staticChecks?.slice(-6)).toEqual([
			'Biome',
			'Typecheck',
			'Contract Sync',
			'Pipeline Sync',
			'Infra Sync',
			'Stop The Run',
		])
		expect(workflow.jobs['pattern-gates']?.steps.at(-2)?.run).toBe(
			'pnpm exec turystack-proof structure',
		)
	})

	it('writes no contract step for a repository without an API, and gates a native app on its own folder alone', () => {
		const { workflow: noApi } = pullRequest({
			...ACME,
			apps: [
				{
					kind: 'spa',
					name: 'console',
				},
				{
					identifier: 'com.acme.customer',
					kind: 'ios',
					name: 'customer-ios',
				},
			],
		})

		expect(
			noApi.jobs['static-checks']?.steps.map((step) => step.name),
		).not.toContain('Contract Sync')
		expect(noApi.jobs['static-checks-app-customer-ios']?.if).toBe(
			"${{ contains(fromJSON(needs.affected-projects.outputs.projects), 'apps/customer-ios') }}",
		)
	})

	it('stops the run at the first check or build that fails, and at none when told not to', () => {
		const checks = Object.keys(workflow.jobs).filter((id) =>
			/^(static-checks|pattern-gates|unit-tests|e2e-tests|app-build)/.test(id),
		)
		const stops = (rendered: typeof workflow) =>
			checks.filter((id) =>
				rendered.jobs[id]?.steps.some(
					(step) =>
						step.run ===
						'gh run cancel "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY"',
				),
			)

		expect(stops(workflow)).toEqual(checks)
		expect(
			stops(
				pullRequest({
					...ACME,
					failFast: false,
				}).workflow,
			),
		).toEqual([])
	})

	it('limits the command, not the job: a check out of time fails, and says so', () => {
		const unit = workflow.jobs['unit-tests-domain-iam'] as unknown as {
			steps: {
				name: string
				'timeout-minutes'?: number
			}[]
			'timeout-minutes': number
		}
		const command = unit.steps.find((step) => step.name === 'Unit Tests')

		expect(command?.['timeout-minutes']).toBe(40)
		expect(unit['timeout-minutes']).toBeGreaterThan(40)
	})

	it('hands the E2E Tests the declared secrets, and makes up the rest', () => {
		const { workflow: declared } = pullRequest({
			...ACME,
			e2e: {
				generated: [
					'PAYMENTS_WEBHOOK_SECRET',
				],
				secrets: {
					PAYMENTS_SECRET_KEY: 'PAYMENTS_TEST_SECRET_KEY',
				},
			},
		})
		const steps = declared.jobs['e2e-tests-app-api']?.steps as unknown as {
			env?: Record<string, string>
			name: string
			run?: string
		}[]

		expect(steps.find((step) => step.name === 'E2E Tests')?.env).toEqual({
			PAYMENTS_SECRET_KEY: '${{ secrets.PAYMENTS_TEST_SECRET_KEY }}',
		})
		expect(
			steps.find((step) => step.name === 'Prepare Environment')?.run,
		).toContain(
			'echo "PAYMENTS_WEBHOOK_SECRET=$(openssl rand -hex 32)" >> "$GITHUB_ENV"',
		)
	})

	it('fails the result job when any job failed or was cancelled', () => {
		const result = workflow.jobs['pull-request-result']

		expect(result?.if).toBe(`\${{ always() }}`)
		expect(result?.needs).toHaveLength(jobs.length - 2)
	})

	it('posts to Discord only when a job of a pull request of this repository failed, and never fails the run', () => {
		const notify = workflow.jobs['notify-discord'] as unknown as Record<
			string,
			unknown
		> & {
			needs: string[]
			steps: {
				env?: Record<string, string>
				run?: string
			}[]
		}

		expect(notify.if).toBe(
			"${{ always() && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) && github.event.pull_request.head.repo.full_name == github.repository }}",
		)
		expect(notify['continue-on-error']).toBe(true)
		expect(notify.needs).not.toContain('pull-request-result')

		const post = notify.steps.at(-1)

		// What somebody else wrote is a variable, never part of a script.
		expect(notify.steps.map((step) => step.run ?? '').join()).not.toContain(
			'${{',
		)
		expect(post?.env?.NOTICE_PULL_REQUEST_TITLE).toBe(
			'${{ github.event.pull_request.title }}',
		)
		// The address of its own channel, and of no other.
		expect(
			Object.entries(post?.env ?? {}).filter(([name]) =>
				name.startsWith('DISCORD_'),
			),
		).toEqual([
			[
				'DISCORD_WEBHOOK_PIPELINE',
				'${{ secrets.DISCORD_WEBHOOK_PIPELINE }}',
			],
		])
		expect(
			Object.keys(JSON.parse(post?.env?.NOTICE_JOB_NAMES ?? '{}')),
		).toEqual(notify.needs)
	})
})
