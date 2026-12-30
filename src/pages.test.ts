import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { amplify, defineInfra } from '@turystack/infra'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { ACME } from './__fixtures__/declaration.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import { pipelineArchitectureOf } from './architecture.js'
import { declarationProblems, type PipelineDeclaration } from './declaration.js'
import { type InfraDeclaration, infraCoverageProblems } from './infra.js'
import { followsNameRule } from './names.js'
import { renderWorkflows } from './render.js'
import { check, generate } from './sync.js'

type Job = {
	concurrency?: unknown
	environment?: string
	if?: string
	name: string
	needs?: string[]
	permissions?: unknown
	steps: {
		name: string
		run?: string
	}[]
	'timeout-minutes'?: number
}

const WITH_PAGE: PipelineDeclaration = {
	...ACME,
	apps: [
		...ACME.apps,
		{
			kind: 'next',
			name: 'landing',
		},
	],
}

const PAGE_OFF: PipelineDeclaration = {
	...ACME,
	apps: [
		...ACME.apps,
		{
			enabled: false,
			kind: 'next',
			name: 'landing',
		},
	],
}

function infraWith(options: { enabled?: boolean } = {}): InfraDeclaration {
	return defineInfra({
		...ACME_INFRA,
		domain: {
			zone: 'acme.com',
		},
		pages: {
			front: amplify({
				apex: true,
				app: 'landing',
				...options,
			}),
		},
	})
}

const WITH_PAGE_INFRA = infraWith()
const PAGE_OFF_INFRA = infraWith({
	enabled: false,
})

function jobsOf(
	file: string,
	declaration = WITH_PAGE,
	infra = WITH_PAGE_INFRA,
): Record<string, Job> {
	return (
		parse(renderWorkflows(declaration, infra)[file] ?? '') as {
			jobs: Record<string, Job>
		}
	).jobs
}

function runs(job: Job | undefined): (string | undefined)[] {
	return (job?.steps ?? []).map((step) => step.run)
}

describe('a page in the workflows', () => {
	it('is tested and built in the pull request as any app, and has no E2E', () => {
		const jobs = jobsOf('pull-request.yml')

		expect(runs(jobs['unit-tests-app-landing'])).toContain(
			'pnpm --filter ./apps/landing run test:coverage',
		)
		expect(runs(jobs['app-build-app-landing'])).toContain(
			'pnpm --filter ./apps/landing run build',
		)

		for (const file of [
			'pull-request.yml',
			'main.yml',
			'release.yml',
			'nightly.yml',
		]) {
			expect(
				Object.keys(jobsOf(file)).filter((id) => /^.*e2e-.*landing$/.test(id)),
				file,
			).toEqual([])
		}
	})

	it('has Amplify build the commit in every stage, side by side with the sites, before the record', () => {
		const deploys = [
			[
				jobsOf('main.yml'),
				'deploy-app-landing',
				'dev',
				'${{ github.sha }}',
			],
			[
				jobsOf('release.yml'),
				'staging-deploy-app-landing',
				'stg',
				'${{ needs.resolve-version.outputs.sha }}',
			],
			[
				jobsOf('release.yml'),
				'production-deploy-app-landing',
				'prd',
				'${{ needs.resolve-version.outputs.sha }}',
			],
			[
				jobsOf('rollback.yml'),
				'rollback-app-landing',
				'${{ inputs.stage }}',
				'${{ needs.resolve-artifact.outputs.sha }}',
			],
		] as const

		for (const [jobs, id, stage, sha] of deploys) {
			const job = jobs[id]
			const site = jobs[id.replace('landing', 'console')]
			const record = Object.entries(jobs).find(
				([name, entry]) =>
					name.endsWith('record-deployment') && entry.needs?.includes(id),
			)

			expect(runs(job), id).toContain(
				`pnpm exec turystack-infra deploy-page --page front --stage ${stage} --sha ${sha}`,
			)
			expect(job?.environment, id).toBe(stage)
			expect(job?.concurrency, id).toEqual({
				'cancel-in-progress': false,
				group: `page-front-${stage}`,
			})
			expect(job?.['timeout-minutes'], id).toBe(50)
			expect(job?.needs, id).toEqual(site?.needs)
			expect(record, id).toBeDefined()
		}
	})

	it('keeps nothing of its build, and names every job and step by the owner rule', () => {
		const build = jobsOf('main.yml')['app-build-app-landing']

		expect(
			runs(build).filter((run) => run?.includes('turystack-infra')),
		).toEqual([])
		// It may stop the run that failed; it reaches no AWS account.
		expect(build?.permissions).not.toHaveProperty('id-token')

		for (const file of [
			'main.yml',
			'release.yml',
			'rollback.yml',
		]) {
			for (const job of Object.values(jobsOf(file))) {
				expect(followsNameRule(job.name), job.name).toBe(true)
			}
		}
	})

	it('changes no other job, and off, in either file, only lists its own as disabled', () => {
		const rendered = (
			declaration: PipelineDeclaration,
			infra: InfraDeclaration,
		) => jobsOf('main.yml', declaration, infra)
		const without = rendered(ACME, {
			...WITH_PAGE_INFRA,
			pages: undefined,
		})
		const off = rendered(PAGE_OFF, PAGE_OFF_INFRA)
		const { 'notify-discord': _before, ...before } = without

		for (const [id, job] of Object.entries(before)) {
			expect(off[id], id).toEqual(job)
		}

		for (const id of [
			'unit-tests-app-landing',
			'app-build-app-landing',
			'deploy-app-landing',
		]) {
			expect(off[id]?.if, id).toBe('${{ false }}')
		}

		const offInInfra = rendered(WITH_PAGE, PAGE_OFF_INFRA)

		expect(offInInfra['deploy-app-landing']?.if).toBe('${{ false }}')
		expect(runs(offInInfra['app-build-app-landing'])).toContain(
			'pnpm --filter ./apps/landing run build',
		)
	})

	it('is an app of the architecture document', () => {
		expect(
			pipelineArchitectureOf(WITH_PAGE).items.find(
				({ id }) => id === 'app:landing',
			),
		).toEqual({
			appKind: 'next',
			directory: 'apps/landing',
			e2eTests: false,
			id: 'app:landing',
			kind: 'app',
			name: 'landing',
			unitTests: true,
		})
	})
})

describe('a page in the declaration', () => {
	it('is refused with E2E tests', () => {
		expect(declarationProblems(WITH_PAGE)).toEqual([])
		expect(
			declarationProblems({
				...ACME,
				apps: [
					...ACME.apps,
					{
						e2eTests: true,
						kind: 'next',
						name: 'landing',
					},
				],
			}),
		).toEqual([
			'apps: landing (next) is declared with e2eTests — the E2E jobs run a suite against the API, which a page has none of; remove e2eTests',
		])
	})

	it('is held to its entry in infra/infra.ts, both ways', () => {
		expect(infraCoverageProblems(WITH_PAGE, WITH_PAGE_INFRA)).toEqual([])
		expect(infraCoverageProblems(PAGE_OFF, PAGE_OFF_INFRA)).toEqual([])
		expect(infraCoverageProblems(WITH_PAGE, PAGE_OFF_INFRA)).toEqual([])
		expect(infraCoverageProblems(WITH_PAGE, ACME_INFRA)).toEqual([
			'infra/infra.ts: apps/landing (next) is not deployed — add it as pages: { <name>: amplify({ … }) }',
		])
		expect(infraCoverageProblems(ACME, WITH_PAGE_INFRA)).toEqual([
			'infra/infra.ts: deploys apps/landing, which pipeline/pipeline.ts does not declare',
		])
		expect(infraCoverageProblems(PAGE_OFF, WITH_PAGE_INFRA)).toEqual([
			'infra/infra.ts: still deploys apps/landing, which pipeline/pipeline.ts has with enabled: false — add enabled: false to pages.front in infra/infra.ts, or take it out of landing in pipeline/pipeline.ts',
		])
		expect(
			infraCoverageProblems(
				{
					...ACME,
					apps: [
						...ACME.apps,
						{
							kind: 'spa',
							name: 'landing',
						},
					],
				},
				WITH_PAGE_INFRA,
			),
		).toEqual([
			'infra/infra.ts: deploys apps/landing as next, but pipeline/pipeline.ts declares it spa',
		])
	})
})

describe('check with a page', () => {
	const roots: string[] = []

	afterEach(() => {
		for (const root of roots.splice(0)) {
			rmSync(root, {
				force: true,
				recursive: true,
			})
		}
	})

	it('asks for its folder', async () => {
		const root = mkdtempSync(join(tmpdir(), 'pipeline-pages-'))
		const declaration: PipelineDeclaration = {
			...PAGE_OFF,
			apps: PAGE_OFF.apps.map((app) => ({
				...app,
				enabled: false,
			})),
			domains: [],
			packages: [],
		}
		const infra: InfraDeclaration = {
			...PAGE_OFF_INFRA,
			api: undefined,
			blueprint: undefined,
			sites: {},
		}

		roots.push(root)

		for (const app of ACME.apps) {
			mkdirSync(join(root, 'apps', app.name), {
				recursive: true,
			})
			writeFileSync(join(root, 'apps', app.name, 'package.json'), '{}')
		}

		await generate(root, declaration, infra)

		const missing =
			'pipeline/pipeline.ts: declares apps/landing, which is not a project folder (no package.json)'

		expect(await check(root, declaration, infra)).toContain(missing)

		mkdirSync(join(root, 'apps', 'landing'))
		writeFileSync(join(root, 'apps', 'landing', 'package.json'), '{}')

		expect(await check(root, declaration, infra)).not.toContain(missing)

		// A suite of its own is no reason to ask for the refused flag.
		writeFileSync(
			join(root, 'apps', 'landing', 'package.json'),
			JSON.stringify({
				scripts: {
					'test:smoke': 'playwright test',
				},
			}),
		)

		expect(
			(await check(root, WITH_PAGE, WITH_PAGE_INFRA)).filter(
				(problem) =>
					problem.includes('apps/landing') && problem.includes('e2eTests'),
			),
		).toEqual([])
	})
})
