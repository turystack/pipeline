import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { workers } from '@turystack/infra'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { ACME, ACME_NATIVE } from './__fixtures__/declaration.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import { enabledAffected } from './affected.js'
import { pipelineArchitectureOf } from './architecture.js'
import { declarationProblems, type PipelineDeclaration } from './declaration.js'
import type { InfraDeclaration } from './infra.js'
import { renderWorkflows } from './render.js'
import { check, generate } from './sync.js'

type Job = {
	if?: string
	name: string
	needs?: string[]
	steps: {
		name: string
		run?: string
	}[]
}

const EVERY_APP: PipelineDeclaration = {
	...ACME_NATIVE,
	apps: [
		...ACME_NATIVE.apps,
		{
			kind: 'workers',
			name: 'workers',
		},
	],
}

const EVERY_APP_INFRA: InfraDeclaration = {
	...ACME_INFRA,
	domain: {
		zone: 'acme.com',
	},
	workers: workers({
		app: 'workers',
	}),
}

const SITES = [
	'auth',
	'backoffice',
	'console',
	'customer',
]
const NATIVE = [
	'customer-android',
	'customer-ios',
]

/** `EVERY_APP` with the named apps, domains and packages off. */
function off(...names: string[]): PipelineDeclaration {
	const turn = <
		TProject extends {
			name: string
		},
	>(
		project: TProject,
	) =>
		names.includes(project.name)
			? {
					...project,
					enabled: false,
				}
			: project

	return {
		...EVERY_APP,
		apps: EVERY_APP.apps.map(turn),
		domains: EVERY_APP.domains.map(turn),
		packages: EVERY_APP.packages.map(turn),
	}
}

/** `EVERY_APP_INFRA` with the named apps off. */
function infraOff(...names: string[]): InfraDeclaration {
	const turn = <
		TPiece extends {
			app: string
		},
	>(
		piece: TPiece | undefined,
	) =>
		piece && names.includes(piece.app)
			? {
					...piece,
					enabled: false,
				}
			: piece

	return {
		...EVERY_APP_INFRA,
		api: turn(EVERY_APP_INFRA.api),
		blueprint: turn(EVERY_APP_INFRA.blueprint),
		sites: Object.fromEntries(
			Object.entries(EVERY_APP_INFRA.sites).map(([name, site]) => [
				name,
				turn(site) ?? site,
			]),
		),
		workers: turn(EVERY_APP_INFRA.workers),
	}
}

function jobsOf(text: string | undefined): Record<string, Job> {
	return (
		parse(text ?? '') as {
			jobs: Record<string, Job>
		}
	).jobs
}

const DISABLED = '${{ false }}'

/** Every `needs`, and every `needs.<job>` read, that no earlier job answers. */
function danglingNeeds(rendered: Record<string, string>): string[] {
	return Object.entries(rendered).flatMap(([file, text]) => {
		const seen = new Set<string>()

		return Object.entries(jobsOf(text)).flatMap(([id, job]) => {
			const needs = job.needs ?? []
			const read = [
				...JSON.stringify(job).matchAll(/needs\.([a-z0-9-]+)\./g),
			].map((match) => match[1] ?? '')
			const dangling = [
				...needs.filter((need) => !seen.has(need)),
				...read.filter((need) => !needs.includes(need)),
			]

			// A job that runs never waits for a disabled one.
			if (job.if !== DISABLED) {
				seen.add(id)
			}

			return job.if === DISABLED
				? []
				: dangling.map((need) => `${file} › ${id} › ${need}`)
		})
	})
}

/** The jobs of a project that can run — or, asked so, the disabled ones — by the end of their name. */
function jobsNamed(
	rendered: Record<string, string>,
	name: string,
	disabled = false,
): string[] {
	return Object.entries(rendered).flatMap(([file, text]) =>
		Object.values(jobsOf(text))
			.filter((job) => job.name.endsWith(` · ${name}`))
			.filter((job) => (job.if === DISABLED) === disabled)
			.map((job) => `${file} › ${job.name}`),
	)
}

function jobCount(rendered: Record<string, string>): number {
	return Object.values(rendered).reduce(
		(sum, text) => sum + Object.keys(jobsOf(text)).length,
		0,
	)
}

const FULL = renderWorkflows(EVERY_APP, EVERY_APP_INFRA)

describe('a project with enabled: false', () => {
	it('renders the same bytes with every enabled left out or true', () => {
		const on = <TProject extends object>(project: TProject) => ({
			...project,
			enabled: true,
		})

		expect(
			renderWorkflows(
				{
					...EVERY_APP,
					apps: EVERY_APP.apps.map(on),
					domains: EVERY_APP.domains.map(on),
					packages: EVERY_APP.packages.map(on),
					workflows: {
						nightly: {
							enabled: true,
						},
						rollback: {},
					},
				},
				EVERY_APP_INFRA,
			),
		).toEqual(FULL)
	})

	it.each([
		'blueprint',
		'workers',
		'customer-ios',
		'customer-android',
		'iam',
		'web-ui',
	])('lists the jobs of %s as disabled, and no other job names it', (name) => {
		const rendered = renderWorkflows(off(name), infraOff(name))
		const own = jobsNamed(FULL, name)

		expect(own.length).toBeGreaterThan(0)
		expect(jobsNamed(rendered, name)).toEqual([])
		expect(danglingNeeds(rendered)).toEqual([])
		// Still in the list, in the same place, and nothing waits for them.
		expect(jobsNamed(rendered, name, true)).toEqual(own)
		expect(jobCount(rendered)).toBe(jobCount(FULL))

		for (const [file, text] of Object.entries(rendered)) {
			const jobs = jobsOf(text)

			expect(Object.keys(jobs), file).toEqual(Object.keys(jobsOf(FULL[file])))

			for (const [id, job] of Object.entries(jobs)) {
				if (job.if !== DISABLED) {
					expect(JSON.stringify(job), `${file} › ${id}`).not.toMatch(
						new RegExp(`(app|domain|package)-${name}\\b|s/${name}\\b`),
					)
				}
			}
		}
	})

	it('leaves nothing dangling whatever is off together', () => {
		for (const names of [
			[
				'workers',
				'blueprint',
				...NATIVE,
				'iam',
			],
			[
				'backoffice',
			],
			[
				'api',
				'workers',
				...SITES,
				...NATIVE,
			],
			[
				...EVERY_APP.apps,
				...EVERY_APP.domains,
				...EVERY_APP.packages,
			].map((project) => project.name),
		]) {
			const rendered = renderWorkflows(off(...names), infraOff(...names))

			expect(danglingNeeds(rendered)).toEqual([])
			expect(names.flatMap((name) => jobsNamed(rendered, name))).toEqual([])
		}
	})

	it('holds the deploy to the checks when no app is left to build', () => {
		const names = EVERY_APP.apps.map((app) => app.name)
		const main = jobsOf(
			renderWorkflows(off(...names), infraOff(...names))['main.yml'],
		)

		expect(main['deploy-infra']?.needs).toEqual([
			'affected-projects',
			'package-build',
			'static-checks',
			'pattern-gates',
			'unit-tests-domain-iam',
			'unit-tests-package-oauth-clients',
			'unit-tests-package-web-ui',
		])
		expect(main['deploy-infra']?.if).toContain(
			"!contains(needs.*.result, 'failure')",
		)
	})

	it('drops the deploy of an app that is off in infra/infra.ts alone, and still checks and builds it', () => {
		const rendered = renderWorkflows(EVERY_APP, infraOff('console', 'workers'))

		expect(danglingNeeds(rendered)).toEqual([])
		expect(jobsNamed(rendered, 'console')).toEqual([
			'pull-request.yml › Unit Tests · console',
			'pull-request.yml › E2E Tests · console',
			'pull-request.yml › App Build · console',
			'main.yml › Unit Tests · console',
			'main.yml › E2E Tests · console',
			'main.yml › App Build · console',
			'nightly.yml › Unit Tests · console',
			'nightly.yml › E2E Tests · console',
		])
		expect(
			jobsOf(rendered['main.yml'])['app-build-app-console']?.steps.at(-2)?.name,
		).toBe('App Build')
		expect(rendered['nightly.yml']).toContain('CONSOLE_ORIGIN')
	})

	it('still builds a domain and a package that are off, for the projects that import them', () => {
		const rendered = renderWorkflows(off('iam', 'web-ui'), EVERY_APP_INFRA)

		expect(jobsOf(rendered['main.yml'])['package-build']).toEqual(
			jobsOf(FULL['main.yml'])['package-build'],
		)
	})

	it('is out of the affected list, and the projects after it stay', () => {
		const changed = [
			'blueprint',
			'apps/api',
			'domains/iam',
			'packages/web-ui',
		]

		expect(enabledAffected(changed, EVERY_APP)).toEqual(changed)
		expect(
			enabledAffected(changed, {
				...off('blueprint', 'iam'),
				blueprint: 'blueprint',
			}),
		).toEqual([
			'apps/api',
			'packages/web-ui',
		])
	})

	it('says so in the architecture document, with no job of its own', () => {
		const { items } = pipelineArchitectureOf({
			...off('blueprint', 'iam', 'console'),
			workflows: {
				nightly: {
					enabled: false,
				},
			},
		})
		const item = (id: string) => items.find((entry) => entry.id === id)

		expect(item('app:console')).toMatchObject({
			e2eTests: false,
			enabled: false,
			unitTests: false,
		})
		expect(item('domain:iam')).toMatchObject({
			enabled: false,
			unitTests: false,
		})
		expect(item('app:api')).not.toHaveProperty('enabled')
		expect(item('workflow:nightly')).toBeUndefined()
		expect(item('workflow:rollback')).toBeDefined()
	})
})

describe('a workflow with enabled: false', () => {
	it.each([
		'nightly',
		'rollback',
	])(
		'keeps %s.yml listed with every job disabled and no schedule, and every other file but the guard of the Release is the same',
		(id) => {
			const rendered = renderWorkflows(
				{
					...EVERY_APP,
					workflows: {
						[id]: {
							enabled: false,
						},
					},
				},
				EVERY_APP_INFRA,
			)

			const jobs = jobsOf(rendered[`${id}.yml`])

			expect(Object.keys(rendered)).toEqual(Object.keys(FULL))
			expect(Object.keys(jobs)).toEqual(Object.keys(jobsOf(FULL[`${id}.yml`])))
			expect(new Set(Object.values(jobs).map((job) => job.if))).toEqual(
				new Set([
					DISABLED,
				]),
			)
			expect(rendered[`${id}.yml`]).not.toContain('cron')
			expect(rendered[`${id}.yml`]).toContain('workflow_dispatch')
			expect(danglingNeeds(rendered)).toEqual([])
			expect(rendered['main.yml']).toBe(FULL['main.yml'])
			expect(rendered['release.yml']?.includes('rollback.yml')).toBe(
				id !== 'rollback',
			)
		},
	)
})

describe('declarationProblems on enabled', () => {
	it('refuses what is not a boolean, and a workflow that always runs', () => {
		expect(
			declarationProblems({
				...ACME,
				apps: ACME.apps.map((app) =>
					app.name === 'blueprint'
						? {
								...app,
								enabled: 'no',
							}
						: app,
				),
				domains: [
					{
						enabled: 0,
						name: 'iam',
					},
				],
				workflows: {
					nightly: false,
					release: {
						enabled: false,
					},
					rollback: {
						enabled: 'yes',
					},
				},
			}),
		).toEqual([
			'apps: blueprint has enabled "no" — true or false',
			'domains: iam has enabled 0 — true or false',
			'workflows: nightly is false — expected { enabled: true } or { enabled: false }',
			'workflows: release cannot be turned off — only nightly and rollback are optional',
			'workflows: rollback is {"enabled":"yes"} — expected { enabled: true } or { enabled: false }',
		])
		expect(
			declarationProblems({
				...ACME,
				workflows: 'none',
			}),
		).toEqual([
			'workflows: expected { nightly?: { enabled }, rollback?: { enabled } }',
		])
	})

	it('refuses an API that is off while the jobs of others call it, in either file', () => {
		expect(declarationProblems(off('api', ...SITES, 'workers'))).toEqual([
			'apps: api has enabled: false, but the jobs of customer-android, customer-ios call it — set enabled: false there too, or turn api on',
		])
		expect(
			declarationProblems(off('api', 'workers', ...SITES, ...NATIVE)),
		).toEqual([])
		expect(() => renderWorkflows(EVERY_APP, infraOff('api', ...SITES))).toThrow(
			'infra/infra.ts: api has enabled: false, but the jobs of customer-android, customer-ios, workers call it in every stage — set enabled: false there too, or turn api on',
		)
	})

	it('takes one name twice when the project of one of them is off', () => {
		const declaration = {
			...ACME,
			domains: [
				{
					enabled: false,
					name: 'billing',
				},
			],
			packages: [
				{
					name: 'billing',
				},
			],
		}

		expect(declarationProblems(declaration)).toEqual([])
	})
})

describe('generate and check with projects off', () => {
	const roots: string[] = []

	afterEach(() => {
		for (const root of roots.splice(0)) {
			rmSync(root, {
				force: true,
				recursive: true,
			})
		}
	})

	/** Every folder ACME declares; no script anywhere but in what is on. */
	function repository(withScripts: string[]): string {
		const root = mkdtempSync(join(tmpdir(), 'pipeline-enabled-'))
		const scripts = {
			'test:coverage': 'vitest run --coverage',
			'test:e2e': 'vitest run',
			'test:e2e:full': 'vitest run',
			'test:e2e:smoke': 'vitest run',
			'test:smoke': 'vitest run',
		}

		roots.push(root)

		for (const [group, projects] of Object.entries({
			apps: ACME.apps,
			domains: ACME.domains,
			packages: ACME.packages,
		})) {
			for (const { name } of projects) {
				mkdirSync(join(root, group, name), {
					recursive: true,
				})
				writeFileSync(
					join(root, group, name, 'package.json'),
					JSON.stringify({
						scripts: withScripts.includes(name) ? scripts : {},
					}),
				)
			}
		}

		return root
	}

	const turnOff = (...names: string[]): PipelineDeclaration => ({
		...ACME,
		apps: ACME.apps.map((app) =>
			names.includes(app.name)
				? {
						...app,
						enabled: false,
					}
				: app,
		),
		domains: ACME.domains.map((domain) =>
			names.includes(domain.name)
				? {
						...domain,
						enabled: false,
					}
				: domain,
		),
	})
	const blueprintOff: InfraDeclaration = {
		...ACME_INFRA,
		blueprint: ACME_INFRA.blueprint && {
			...ACME_INFRA.blueprint,
			enabled: false,
		},
	}

	it('asks a project that is off for its folder, never for its scripts', async () => {
		const root = repository([
			'api',
			...SITES,
		])
		const declaration = turnOff('blueprint', 'iam')

		await generate(root, declaration, blueprintOff)

		expect(await check(root, declaration, blueprintOff)).toEqual([])

		rmSync(join(root, 'domains/iam'), {
			recursive: true,
		})

		expect(await check(root, declaration, blueprintOff)).toEqual([
			'pipeline/pipeline.ts: declares domains/iam, which is not a project folder (no package.json)',
		])
	})

	it('fails when the infra still deploys an app the pipeline has off, saying which line to change', async () => {
		const root = repository([
			'api',
			'iam',
			...SITES,
		])
		const declaration = turnOff('blueprint')

		await generate(root, declaration, ACME_INFRA)

		expect(await check(root, declaration, ACME_INFRA)).toEqual([
			'infra/infra.ts: still deploys apps/blueprint, which pipeline/pipeline.ts has with enabled: false — add enabled: false to blueprint in infra/infra.ts, or take it out of blueprint in pipeline/pipeline.ts',
		])
		expect(await check(root, declaration, blueprintOff)).toEqual([])
	})

	it('asks no infra entry of an app that is off, and accepts one off in the infra alone', async () => {
		const root = repository([
			'api',
			'iam',
			...SITES,
		])
		const withoutEntry = {
			...ACME_INFRA,
			blueprint: undefined,
		}

		await generate(root, turnOff('blueprint'), withoutEntry)

		expect(await check(root, turnOff('blueprint'), withoutEntry)).toEqual([])

		await generate(root, ACME, blueprintOff)

		expect(await check(root, ACME, blueprintOff)).toEqual([])
	})

	it('reports the file of a workflow turned off, and generate lists its jobs as disabled', async () => {
		const root = repository([
			'api',
			'iam',
			...SITES,
		])
		const directory = join(root, '.github/workflows')
		const declaration = {
			...ACME,
			workflows: {
				nightly: {
					enabled: false,
				},
			},
		}

		await generate(root, ACME, ACME_INFRA)

		expect(await check(root, declaration, ACME_INFRA)).toEqual([
			expect.stringContaining('.github/workflows/nightly.yml: differs'),
		])
		expect((await generate(root, declaration, ACME_INFRA)).removed).toEqual([])
		expect(await readdir(directory)).toContain('nightly.yml')
		expect(await check(root, declaration, ACME_INFRA)).toEqual([])

		await writeFile(join(directory, 'nightly.yml'), 'name: Mine\n')

		expect(await check(root, declaration, ACME_INFRA)).toHaveLength(1)
	})
})

describe('checks turned off', () => {
	const TESTS = /^(unit-tests|e2e-tests)-/
	const files = renderWorkflows(
		{
			...EVERY_APP,
			checks: {
				e2eTests: {
					enabled: false,
				},
				unitTests: {
					enabled: false,
				},
			},
		},
		EVERY_APP_INFRA,
	)
	const jobsOf = (file: string) =>
		Object.entries(
			(
				parse(files[file] ?? '') as {
					jobs: Record<string, Job>
				}
			).jobs,
		)

	it.each([
		'main.yml',
		'pull-request.yml',
	])('lists every test of %s as skipped, and no job waits for one', (file) => {
		const jobs = jobsOf(file)
		const tests = jobs.filter(([id]) => TESTS.test(id))

		expect(tests.length).toBeGreaterThan(10)
		expect(
			tests.filter(([, { if: condition }]) => condition !== '${{ false }}'),
		).toEqual([])
		expect(
			jobs
				.flatMap(([, { needs }]) => needs ?? [])
				.filter((id) => TESTS.test(id)),
		).toEqual([])
	})

	it('keeps the static checks, the builds and the smoke of a deploy', () => {
		const running = [
			...jobsOf('main.yml'),
			...jobsOf('release.yml'),
		]
			.filter(([, { if: condition }]) => condition !== '${{ false }}')
			.map(([, { name }]) => name)

		expect(running).toEqual(
			expect.arrayContaining([
				'Static Checks',
				'Pattern Gates',
				'App Build · api',
			]),
		)
		expect(running.some((name) => name.includes('E2E Smoke · api'))).toBe(true)
	})

	it('takes only a kind of test, on or off', () => {
		expect(
			declarationProblems({
				...ACME,
				checks: {
					patternGates: {
						enabled: false,
					},
					unitTests: false,
				},
			}),
		).toEqual([
			'checks: patternGates cannot be turned off — only e2eTests and unitTests are optional',
			'checks: unitTests is false — expected { enabled: true } or { enabled: false }',
		])
	})
})
