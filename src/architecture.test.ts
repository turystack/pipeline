import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
	clearPipelineArchitecture,
	describeArchitecture,
	describePipelineArchitecture,
	pipelineArchitectureOf,
} from './architecture.js'
import { definePipeline, type PipelineDeclaration } from './declaration.js'
import { WORKFLOWS } from './names.js'

const SENTINEL = 'sentinel-value-from-the-environment-91c2'

function declaration(): PipelineDeclaration {
	return {
		apps: [
			{
				kind: 'api',
				name: 'api',
			},
			{
				kind: 'docs',
				name: 'blueprint',
			},
			{
				kind: 'workers',
				name: 'workers',
				unitTests: false,
			},
		],
		baseBranch: 'main',
		domains: [
			{
				name: 'iam',
			},
		],
		node: '24',
		packages: [
			{
				name: 'database',
				unitTests: false,
			},
			{
				name: 'web-ui',
			},
		],
		pnpm: '10',
		project: 'acme',
		services: {
			postgres: '16-alpine',
		},
	}
}

afterEach(() => {
	clearPipelineArchitecture()
	delete process.env.DISCORD_WEBHOOK_PIPELINE
})

describe('definePipeline records the declaration', () => {
	it('returns the same declaration and records it on globalThis', () => {
		const declared = declaration()

		expect(definePipeline(declared)).toBe(declared)

		const registry = (globalThis as Record<symbol, unknown>)[
			Symbol.for('@turystack/pipeline:architecture')
		] as {
			declaration?: PipelineDeclaration
		}

		expect(registry.declaration?.project).toBe('acme')
		expect(registry.declaration).not.toBe(declared)
	})

	it('describes nothing before a declaration, and the last one after two', () => {
		expect(describeArchitecture()).toEqual([])

		definePipeline({
			...declaration(),
			project: 'first',
		})
		definePipeline(declaration())

		expect(describeArchitecture()[0]?.meta?.project).toBe('acme')
	})
})

describe('describeArchitecture', () => {
	it('lists the workflows and every project with its jobs, sorted by id', () => {
		definePipeline(declaration())

		const [section] = describePipelineArchitecture()
		const ids = section?.items.map((item) => item.id) ?? []

		expect(section).toMatchObject({
			meta: {
				baseBranch: 'main',
				node: '24',
				pnpm: '10',
				project: 'acme',
				services: {
					postgres: '16-alpine',
				},
			},
			section: 'pipeline',
			source: '@turystack/pipeline',
			version: 1,
		})
		expect(ids).toEqual(
			[
				...ids,
			].sort((left, right) => left.localeCompare(right)),
		)
		expect(ids.filter((id) => id.startsWith('workflow:'))).toHaveLength(
			WORKFLOWS.length,
		)
		expect(
			section?.items.find((item) => item.id === 'workflow:pull-request'),
		).toMatchObject({
			file: 'pull-request.yml',
			kind: 'workflow',
			name: 'Pull Request',
			projects: 'affected',
			requires: 'none',
		})
		expect(
			section?.items.find((item) => item.id === 'workflow:main')?.stages,
		).toContain('Deploy')
		expect(section?.items.find((item) => item.id === 'app:workers')).toEqual({
			appKind: 'workers',
			directory: 'apps/workers',
			e2eTests: true,
			id: 'app:workers',
			kind: 'app',
			name: 'workers',
			unitTests: false,
		})
		expect(
			section?.items.find((item) => item.id === 'app:blueprint'),
		).toMatchObject({
			e2eTests: false,
			unitTests: false,
		})
		expect(
			section?.items.find((item) => item.id === 'package:database'),
		).toMatchObject({
			unitTests: false,
		})
		expect(
			section?.items.find((item) => item.id === 'domain:iam'),
		).toMatchObject({
			directory: 'domains/iam',
			unitTests: true,
		})
	})

	it("puts the docs app in the blueprint's folder the collector's root resolves", () => {
		const root = mkdtempSync(join(tmpdir(), 'pipeline-architecture-'))

		try {
			definePipeline(declaration())

			const docsOf = () =>
				describeArchitecture({
					root,
				})[0]?.items.find((item) => item.id === 'app:blueprint')

			expect(docsOf()).toMatchObject({
				directory: 'blueprint',
			})

			mkdirSync(join(root, 'apps', 'blueprint'), {
				recursive: true,
			})

			expect(docsOf()).toMatchObject({
				directory: 'apps/blueprint',
			})
			expect(
				describeArchitecture()[0]?.items.find(
					(item) => item.id === 'app:blueprint',
				),
			).toMatchObject({
				directory: 'apps/blueprint',
			})
		} finally {
			rmSync(root, {
				force: true,
				recursive: true,
			})
		}
	})

	it('is plain JSON and carries no environment value', () => {
		process.env.DISCORD_WEBHOOK_PIPELINE = SENTINEL
		definePipeline(declaration())

		const sections = describeArchitecture()
		const text = JSON.stringify(sections)

		expect(JSON.parse(text)).toEqual(sections)
		expect(text).not.toContain(SENTINEL)
	})

	it('never makes definePipeline throw on a declaration it cannot copy', () => {
		const circular = declaration() as PipelineDeclaration & {
			self?: unknown
		}
		circular.self = circular

		expect(definePipeline(circular)).toBe(circular)
	})
})

describe('pipelineArchitectureOf', () => {
	it('lists only the workflows of a declaration with no project and no service', () => {
		const { apps, domains, packages, services, ...bare } = declaration()
		const { items, meta } = pipelineArchitectureOf(
			// A declaration written in plain JavaScript may leave the lists out.
			bare as PipelineDeclaration,
		)

		expect(items.length).toBeGreaterThan(0)
		expect(items.every((item) => item.kind === 'workflow')).toBe(true)
		expect(meta.services).toEqual({})
	})

	it('says a project is off, and that none of its tests run', () => {
		const { items } = pipelineArchitectureOf({
			...declaration(),
			domains: [
				{
					enabled: false,
					name: 'iam',
				},
				{
					name: 'billing',
				},
			],
		})
		const item = (id: string) => items.find((entry) => entry.id === id)

		expect(item('domain:iam')).toMatchObject({
			enabled: false,
			unitTests: false,
		})
		expect(item('domain:billing')).toMatchObject({
			unitTests: true,
		})
		expect(item('domain:billing')).not.toHaveProperty('enabled')
	})
})
