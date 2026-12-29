import {
	deployRoleName,
	deployRoleWorkflows,
	type WorkflowId,
} from '@turystack/infra'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { ACME, ACME_NATIVE } from './__fixtures__/declaration.js'
import {
	JOB_KEYS,
	STEP_KEYS,
	WORKFLOW_KEYS,
} from './__fixtures__/github-keys.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import { declarationProblems, type PipelineDeclaration } from './declaration.js'
import { followsNameRule, WORKFLOWS } from './names.js'
import { renderWorkflows } from './render.js'

type Step = Record<string, unknown>
type Job = {
	env?: Record<string, string>
	environment?: string
	if?: string
	name: string
	needs?: string[]
	permissions?: Record<string, string>
	'runs-on': string
	steps: Step[]
	'timeout-minutes': number
} & Record<string, unknown>
type Workflow = {
	jobs: Record<string, Job>
	name: string
} & Record<string, unknown>

function workflow(
	file: string,
	declaration: PipelineDeclaration = ACME_NATIVE,
): Workflow {
	return parse(renderWorkflows(declaration, ACME_INFRA)[file] ?? '') as Workflow
}

function stepNames(job: Job | undefined): string[] {
	return (job?.steps ?? []).map((step) => String(step.name))
}

function runOf(job: Job | undefined, name: string): string {
	return String(job?.steps.find((step) => step.name === name)?.run ?? '')
}

const AFFECTED_BY_APP_OR_API = (app: string) =>
	`contains(fromJSON(needs.affected-projects.outputs.projects), 'apps/${app}') || contains(fromJSON(needs.affected-projects.outputs.projects), 'apps/api')`

const NATIVE_FILES = [
	'pull-request.yml',
	'main.yml',
	'release.yml',
	'nightly.yml',
]

describe('a repository with native apps', () => {
	it.each(NATIVE_FILES)(
		'renders %s as the reviewed file, byte for byte',
		async (file) => {
			await expect(
				renderWorkflows(ACME_NATIVE, ACME_INFRA)[file],
			).toMatchFileSnapshot(`__snapshots__/native/${file}`)
		},
	)

	it('leaves the Rollback as it is: a store keeps no earlier build to go back to, so a native fix is a new version', () => {
		const withNative = renderWorkflows(ACME_NATIVE, ACME_INFRA)
		const without = renderWorkflows(ACME, ACME_INFRA)

		expect(withNative['rollback.yml']).toBe(without['rollback.yml'])
	})

	it('still names every workflow, job and step by the owner rule, uses only keys GitHub accepts and needs only earlier jobs', () => {
		for (const entry of WORKFLOWS) {
			const parsed = workflow(entry.file)
			const seen = new Set<string>()
			const names = [
				parsed.name,
				...Object.values(parsed.jobs).flatMap((job) => [
					job.name,
					...stepNames(job),
				]),
			]

			expect(
				names.filter((name) => !followsNameRule(name)),
				entry.file,
			).toEqual([])
			expect(
				Object.keys(parsed).filter((key) => !WORKFLOW_KEYS.includes(key)),
			).toEqual([])

			for (const [id, job] of Object.entries(parsed.jobs)) {
				expect(
					Object.keys(job).filter((key) => !JOB_KEYS.includes(key)),
					id,
				).toEqual([])

				for (const step of job.steps) {
					expect(
						Object.keys(step).filter((key) => !STEP_KEYS.includes(key)),
						id,
					).toEqual([])
					expect('uses' in step !== 'run' in step, id).toBe(true)
				}

				for (const need of job.needs ?? []) {
					expect(seen.has(need), `${entry.file} › ${id} needs ${need}`).toBe(
						true,
					)
				}

				for (const match of JSON.stringify(job).matchAll(
					/needs\.([a-z0-9-]+)\./g,
				)) {
					expect(job.needs ?? [], `${entry.file} › ${id}`).toContain(match[1])
				}

				const assumes = job.steps.some((step) =>
					String(step.uses ?? '').startsWith(
						'aws-actions/configure-aws-credentials@',
					),
				)

				expect(
					job.permissions?.['id-token'] === 'write',
					`${entry.file} › ${id}`,
				).toBe(assumes)

				// The preview role trusts pull requests, not an environment.
				if (assumes && id !== 'infra-preview') {
					expect(job.environment, `${entry.file} › ${id}`).toBeDefined()
				}

				for (const call of JSON.stringify(job).match(
					/turystack-infra mobile [^"\\]*/g,
				) ?? []) {
					expect(call, `${entry.file} › ${id}`).toMatch(
						/ --stage (dev|stg|prd) /,
					)
				}

				seen.add(id)
			}
		}
	})
})

describe('pull-request.yml with native apps', () => {
	const pullRequest = workflow('pull-request.yml')
	const ios = pullRequest.jobs['static-checks-app-customer-ios']
	const android = pullRequest.jobs['static-checks-app-customer-android']

	it("checks each native app on its platform's runner: iOS on macOS, Android on Linux", () => {
		expect(ios?.name).toBe('Static Checks · customer-ios')
		expect(ios?.['runs-on']).toBe('macos-latest')
		expect(pullRequest.jobs['unit-tests-app-customer-ios']?.['runs-on']).toBe(
			'macos-latest',
		)
		expect(android?.name).toBe('Static Checks · customer-android')
		expect(android?.['runs-on']).toBe('ubuntu-latest')
		expect(
			pullRequest.jobs['unit-tests-app-customer-android']?.['runs-on'],
		).toBe('ubuntu-latest')
	})

	it('runs them only when the app or the API, whose contract the app reads, changed', () => {
		for (const app of [
			'customer-android',
			'customer-ios',
		]) {
			for (const id of [
				`static-checks-app-${app}`,
				`unit-tests-app-${app}`,
			]) {
				expect(pullRequest.jobs[id]?.if, id).toBe(
					`\${{ ${AFFECTED_BY_APP_OR_API(app)} }}`,
				)
				expect(pullRequest.jobs[id]?.needs, id).toEqual([
					'affected-projects',
				])
			}
		}
	})

	it("regenerates the app's client with native-molda and fails on any diff, then runs its lint; Unit Tests runs its test", () => {
		expect(stepNames(ios).slice(-2)).toEqual([
			'Contract Sync',
			'Lint',
		])
		expect(runOf(ios, 'Contract Sync')).toBe(
			[
				'pnpm --filter ./apps/customer-ios exec native-molda generate --config native-molda.config.ts',
				'changes="$(git status --porcelain --untracked-files=all -- apps/customer-ios)"',
				'if [ -n "$changes" ]; then',
				'  echo "::error::The native client of apps/customer-ios is out of date: run native-molda generate there and commit what it writes."',
				'  echo "$changes"',
				'  exit 1',
				'fi',
			].join('\n'),
		)
		expect(runOf(ios, 'Lint')).toBe(
			'pnpm --filter ./apps/customer-ios run lint',
		)
		expect(
			runOf(pullRequest.jobs['unit-tests-app-customer-android'], 'Unit Tests'),
		).toBe('pnpm --filter ./apps/customer-android run test')
	})

	it('sets up the JDK with the Gradle cache on Android and the Swift packages cache on iOS', () => {
		const java = android?.steps.find((step) => step.name === 'Install Java')
		const swift = ios?.steps.find(
			(step) => step.name === 'Cache Swift Packages',
		)

		expect(java).toEqual({
			name: 'Install Java',
			uses: 'actions/setup-java@v5',
			with: {
				cache: 'gradle',
				distribution: 'temurin',
				'java-version': '21',
			},
		})
		expect(swift?.uses).toBe('actions/cache@v4')
		expect((swift?.with as Record<string, string> | undefined)?.key).toBe(
			"swift-packages-app-customer-ios-${{ hashFiles('apps/customer-ios/**/Package.resolved') }}",
		)
		expect(stepNames(android)).not.toContain('Cache Swift Packages')
		expect(stepNames(ios)).not.toContain('Install Java')
	})

	it('signs and stores nothing in a pull request, and keeps the web jobs from waiting for a native runner', () => {
		const native = Object.entries(pullRequest.jobs).filter(([id]) =>
			id.includes('customer-'),
		)

		expect(native.map(([id]) => id)).toEqual([
			'static-checks-app-customer-android',
			'unit-tests-app-customer-android',
			'static-checks-app-customer-ios',
			'unit-tests-app-customer-ios',
		])

		for (const [id, job] of native) {
			expect(job.permissions, id).toBeUndefined()
			expect(JSON.stringify(job), id).not.toContain('turystack-infra')
		}

		for (const [id, job] of Object.entries(pullRequest.jobs)) {
			if (
				id === 'pull-request-result' ||
				id === 'notify-discord' ||
				id.includes('customer-')
			) {
				continue
			}

			expect(
				(job.needs ?? []).filter((need) => need.includes('customer-')),
				id,
			).toEqual([])
		}

		expect(pullRequest.jobs['pull-request-result']?.needs).toEqual(
			expect.arrayContaining(native.map(([id]) => id)),
		)
	})

	it('gives a native app declared without unit tests its Static Checks alone', () => {
		const parsed = workflow('pull-request.yml', {
			...ACME,
			apps: [
				...ACME.apps,
				{
					identifier: 'com.acme.customer',
					kind: 'ios',
					name: 'customer-ios',
					unitTests: false,
				},
			],
		})

		expect(parsed.jobs['static-checks-app-customer-ios']).toBeDefined()
		expect(parsed.jobs['unit-tests-app-customer-ios']).toBeUndefined()
	})
})

describe('main.yml with native apps', () => {
	const main = workflow('main.yml')
	const build = main.jobs['app-build-app-customer-ios']
	const android = main.jobs['app-build-app-customer-android']

	it("builds dev's release under the dev deploy role with dev's config, stores it and sends it to the testers", () => {
		expect(build?.name).toBe('App Build · customer-ios')
		expect(build?.['runs-on']).toBe('macos-latest')
		expect(android?.['runs-on']).toBe('ubuntu-latest')
		expect(build?.environment).toBe('dev')
		expect(build?.['timeout-minutes']).toBe(60)
		expect(build?.permissions).toEqual({
			contents: 'read',
			'id-token': 'write',
		})
		expect(stepNames(build).slice(-8)).toEqual([
			'Assume Deploy Role',
			'Read Stage Environment',
			'Install Signing',
			'App Build',
			'Store Mobile Artifact',
			'Install Ruby',
			'Install Fastlane',
			'Upload To TestFlight',
		])
		expect(stepNames(android).at(-1)).toBe('Upload To Play Internal Track')
		expect(
			(
				build?.steps.find((step) => step.name === 'Assume Deploy Role')?.with as
					| Record<string, string>
					| undefined
			)?.['role-to-assume'],
		).toBe(
			`arn:aws:iam::\${{ vars.AWS_ACCOUNT }}:role/${deployRoleName('dev', 'acme')}`,
		)
		expect(runOf(build, 'Read Stage Environment')).toBe(
			'pnpm exec turystack-infra env --stage dev --keys API_URL',
		)
		expect(runOf(build, 'Install Signing')).toBe(
			'pnpm exec turystack-infra mobile signing --stage dev --app customer-ios --platform ios',
		)
		expect(build?.steps.find((step) => step.name === 'App Build')).toEqual({
			env: {
				APP_IDENTIFIER: 'com.acme.customer.dev',
				BUILD_NUMBER: '${{ github.run_number }}',
				STAGE: 'dev',
			},
			name: 'App Build',
			run: 'pnpm --filter ./apps/customer-ios run build:release',
		})
		expect(runOf(android, 'Store Mobile Artifact')).toBe(
			'pnpm exec turystack-infra mobile upload --stage dev --app customer-android --platform android --build ${{ github.run_number }} --from apps/customer-android/release',
		)
		expect(build?.steps.find((step) => step.name === 'Install Ruby')).toEqual({
			name: 'Install Ruby',
			uses: 'ruby/setup-ruby@v1',
			with: {
				'ruby-version': '3.3',
			},
		})
		expect(runOf(build, 'Install Fastlane')).toBe(
			'gem install fastlane --version 2.241.2 --no-document',
		)
		expect(runOf(build, 'Upload To TestFlight')).toBe(
			'pnpm exec turystack-infra mobile publish --stage dev --app customer-ios --platform ios --identifier com.acme.customer.dev --from apps/customer-ios/release',
		)
	})

	it("builds only when the app or the API changed, after its own checks and the repository's", () => {
		expect(build?.if).toBe(
			`\${{ !cancelled() && !contains(needs.*.result, 'failure') && !contains(needs.*.result, 'cancelled') && (${AFFECTED_BY_APP_OR_API('customer-ios')}) }}`,
		)
		expect(build?.needs).toEqual([
			'affected-projects',
			'static-checks',
			'pattern-gates',
			'static-checks-app-customer-ios',
			'unit-tests-app-customer-ios',
		])
	})

	it('uses the role Main is trusted with, and the deploy waits for no native build', () => {
		const trusted: readonly WorkflowId[] = deployRoleWorkflows('dev')

		expect(trusted).toContain('main')

		for (const [id, job] of Object.entries(main.jobs)) {
			if (id === 'notify-discord' || id.includes('customer-')) {
				continue
			}

			expect(
				(job.needs ?? []).filter((need) => need.includes('customer-')),
				id,
			).toEqual([])
		}
	})
})

describe('release.yml with native apps', () => {
	const release = workflow('release.yml')
	const staging = release.jobs['staging-app-build-app-customer-ios']
	const production = release.jobs['production-app-build-app-customer-ios']
	const androidProduction =
		release.jobs['production-app-build-app-customer-android']

	it("builds the version's commit for stg beside the staging deploy, with stg's role, config and identifier, and stores it without publishing", () => {
		expect(staging?.name).toBe('Staging App Build · customer-ios')
		expect(staging?.environment).toBe('stg')
		expect(staging?.needs).toEqual([
			'resolve-version',
		])
		expect(staging?.['timeout-minutes']).toBe(45)
		expect(runOf(staging, 'Read Stage Environment')).toBe(
			'pnpm exec turystack-infra env --stage stg --keys API_URL',
		)
		expect(
			staging?.steps.find((step) => step.name === 'App Build')?.env,
		).toEqual({
			APP_IDENTIFIER: 'com.acme.customer.stg',
			BUILD_NUMBER: '${{ github.run_number }}',
			STAGE: 'stg',
		})
		expect(runOf(staging, 'Store Mobile Artifact')).toContain(
			'mobile upload --stage stg ',
		)
		expect(JSON.stringify(staging)).not.toContain('fastlane')
		expect(JSON.stringify(staging)).not.toContain('mobile publish')
	})

	it('enters production only after every staging native build passed, and builds prd for the stores’ review', () => {
		expect(release.jobs['production-deploy-infra']?.needs).toEqual(
			expect.arrayContaining([
				'staging-app-build-app-customer-android',
				'staging-app-build-app-customer-ios',
			]),
		)
		expect(production?.name).toBe('Production App Build · customer-ios')
		expect(production?.environment).toBe('prd')
		expect(production?.needs).toEqual(
			release.jobs['production-deploy-infra']?.needs,
		)
		expect(
			production?.steps.find((step) => step.name === 'App Build')?.env,
		).toEqual({
			APP_IDENTIFIER: 'com.acme.customer',
			BUILD_NUMBER: '${{ github.run_number }}',
			STAGE: 'prd',
		})
		expect(runOf(production, 'Submit For App Review')).toBe(
			'pnpm exec turystack-infra mobile publish --stage prd --app customer-ios --platform ios --identifier com.acme.customer --from apps/customer-ios/release',
		)
		expect(stepNames(androidProduction).at(-1)).toBe(
			'Upload To Play Production Draft',
		)
	})

	it("assumes each stage's own deploy role, which trusts the Release", () => {
		for (const [job, stage] of [
			[
				staging,
				'stg',
			],
			[
				production,
				'prd',
			],
		] as const) {
			expect(
				(
					job?.steps.find((step) => step.name === 'Assume Deploy Role')?.with as
						| Record<string, string>
						| undefined
				)?.['role-to-assume'],
			).toBe(
				`arn:aws:iam::\${{ vars.AWS_ACCOUNT }}:role/${deployRoleName(stage, 'acme')}`,
			)
			expect(deployRoleWorkflows(stage)).toContain('release')
		}
	})
})

describe('nightly.yml with native apps', () => {
	const nightly = workflow('nightly.yml')

	it('runs every native app’s Unit Tests whether it changed or not, and reports them in Nightly Result', () => {
		for (const [app, runner] of [
			[
				'customer-android',
				'ubuntu-latest',
			],
			[
				'customer-ios',
				'macos-latest',
			],
		]) {
			const unit = nightly.jobs[`unit-tests-app-${app}`]

			expect(unit?.if, app).toBeUndefined()
			expect(unit?.needs, app).toEqual([
				'setup',
			])
			expect(unit?.['runs-on'], app).toBe(runner)
			expect(runOf(unit, 'Unit Tests')).toBe(
				`pnpm --filter ./apps/${app} run test`,
			)
			expect(nightly.jobs['nightly-result']?.needs).toContain(
				`unit-tests-app-${app}`,
			)
		}

		expect(
			Object.keys(nightly.jobs).filter(
				(id) => id.includes('customer-') && !id.startsWith('unit-tests-'),
			),
		).toEqual([])
	})
})

describe('declarationProblems for native apps', () => {
	it('asks a native app for its identifier in prd, reverse DNS, and no other app for one', () => {
		expect(
			declarationProblems({
				...ACME,
				apps: [
					{
						kind: 'ios',
						name: 'customer-ios',
					},
					{
						identifier: 'com.acme.customer-app',
						kind: 'android',
						name: 'customer-android',
					},
					{
						identifier: 'com.acme.console',
						kind: 'spa',
						name: 'console',
					},
				],
			}),
		).toEqual([
			"apps: customer-ios is a native app (ios) with identifier undefined — its bundle id or application id in prd, reverse DNS ('com.acme.customer')",
			'apps: customer-android is a native app (android) with identifier "com.acme.customer-app" — its bundle id or application id in prd, reverse DNS (\'com.acme.customer\')',
			'apps: console (spa) has an identifier — only a native app has one',
		])
	})

	it('refuses an E2E suite on a native app: the mobile E2E is not part of the pipeline yet', () => {
		expect(
			declarationProblems({
				...ACME,
				apps: [
					{
						e2eTests: true,
						identifier: 'com.acme.customer',
						kind: 'ios',
						name: 'customer-ios',
					},
				],
			}),
		).toEqual([
			'apps: customer-ios is a native app (ios) declared with e2eTests — the mobile E2E is not part of the pipeline yet (roadmap 29, §3); remove e2eTests',
		])
		expect(declarationProblems(ACME_NATIVE)).toEqual([])
	})

	it('refuses a native app and a package whose Unit Tests GitHub would show under one name', () => {
		expect(
			declarationProblems({
				...ACME,
				apps: [
					{
						identifier: 'com.acme.customer',
						kind: 'android',
						name: 'theme-kit',
					},
				],
				packages: [
					{
						name: 'theme-kit',
					},
				],
			}),
		).toEqual([
			'Unit Tests · theme-kit: named by apps/theme-kit and packages/theme-kit — two jobs, one name; rename one of the folders',
		])
	})
})
