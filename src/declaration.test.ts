import { describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import {
	appHasUnitTests,
	declarationProblems,
	declaredDirectories,
	definePipeline,
	unitTestProjects,
} from './declaration.js'

describe('declarationProblems', () => {
	it('takes names for the E2E Tests, and never a value', () => {
		expect(
			declarationProblems({
				...ACME,
				e2e: {
					generated: [
						'PAYMENTS_WEBHOOK_SECRET',
					],
					secrets: {
						PAYMENTS_SECRET_KEY: 'PAYMENTS_TEST_SECRET_KEY',
					},
				},
				failFast: false,
			}),
		).toEqual([])
		expect(
			declarationProblems({
				...ACME,
				e2e: {
					secrets: {
						PAYMENTS_SECRET_KEY: 'a-pasted-value',
					},
				},
				failFast: 'no',
			}),
		).toEqual([
			'failFast: "no" — true or false',
			'e2e: PAYMENTS_SECRET_KEY names no secret — write the variable and the repository secret by name, in capitals, never a value',
		])
	})

	it('takes a language the notices exist in, and names the ones there are', () => {
		const problems = (notifications: unknown) =>
			declarationProblems({
				...ACME,
				notifications,
			})

		expect(
			problems({
				locale: 'pt-BR',
			}),
		).toEqual([])
		expect(problems({})).toEqual([])
		expect(
			problems({
				locale: 'pt',
			}),
		).toEqual([
			'notifications: "pt" — expected { locale }, one of en, pt-BR',
		])
		expect(problems('pt-BR')).toHaveLength(1)
	})

	it('accepts what create writes', () => {
		expect(declarationProblems(definePipeline(ACME))).toEqual([])
	})

	it('refuses what is not a declaration', () => {
		expect(declarationProblems(undefined)).toEqual([
			expect.stringContaining('the default export is not a declaration'),
		])
	})

	it('names every field that cannot be rendered', () => {
		expect(
			declarationProblems({
				apps: [
					{
						kind: 'lambda',
						name: 'api',
					},
					{
						kind: 'spa',
						name: 'api',
					},
				],
				baseBranch: '',
				domains: 'iam',
				node: 'latest',
				packages: [
					{
						name: 'Web UI',
					},
				],
				pnpm: '10',
				project: 'Acme',
				services: {
					mysql: '8',
					postgres: '',
				},
			}),
		).toEqual([
			'project: expected a lowercase name (\'acme\'), got "Acme"',
			'node: expected a major version (\'24\'), got "latest"',
			'baseBranch: expected a branch name (\'main\'), got ""',
			'apps: api is declared twice',
			'domains: expected a list',
			'packages: "Web UI" is not a folder name (lowercase, digits and dashes)',
			'apps: api has kind "lambda" — one of android, api, docs, ios, next, spa, workers',
			'services: mysql is not a service the jobs know',
			'services: postgres needs an image tag, got ""',
		])
		expect(
			declarationProblems({
				...ACME,
				services: null,
			}),
		).toEqual([
			'services: expected { postgres?, redis?, dynamodb?, floci? }',
		])
	})
})

describe('declarationProblems on job names', () => {
	it('refuses two projects whose jobs GitHub would show under one name', () => {
		expect(
			declarationProblems({
				...ACME,
				domains: [
					{
						name: 'billing',
					},
					{
						name: 'customer',
					},
				],
				packages: [
					{
						name: 'billing',
					},
					{
						name: 'theme',
						unitTests: false,
					},
				],
			}),
		).toEqual([
			'Unit Tests · billing: named by domains/billing and packages/billing — two jobs, one name; rename one of the folders',
			'Unit Tests · customer: named by apps/customer and domains/customer — two jobs, one name; rename one of the folders',
		])
	})

	it('accepts a shared folder name when only one of the two runs that job', () => {
		expect(
			declarationProblems({
				...ACME,
				domains: [
					{
						name: 'iam',
					},
					{
						name: 'theme',
					},
				],
			}),
		).toEqual([])
	})
})

describe('declarationProblems on the domain that joins the others', () => {
	const joining = (name: string) => ({
		...ACME,
		domains: [
			...ACME.domains,
			{
				name,
			},
		],
	})

	it('accepts ~orchestration under domains/, and the ~ nowhere else', () => {
		expect(declarationProblems(joining('~orchestration'))).toEqual([])
		expect(declarationProblems(joining('order~'))).toEqual([
			'domains: "order~" is not a folder name (lowercase, digits and dashes)',
		])
		expect(
			declarationProblems({
				...ACME,
				packages: [
					{
						name: '~shared',
					},
				],
			}),
		).toEqual([
			'packages: "~shared" is not a folder name (lowercase, digits and dashes)',
		])
	})

	it('keeps the folder with its ~, and the job without it', () => {
		expect(unitTestProjects(joining('~orchestration'))).toContainEqual({
			directory: 'domains/~orchestration',
			id: 'domain-orchestration',
			name: 'orchestration',
		})
	})
})

describe('the declaration helpers', () => {
	it('runs unit tests for every app but the docs unless told otherwise', () => {
		expect(
			appHasUnitTests({
				kind: 'docs',
				name: 'blueprint',
			}),
		).toBe(false)
		expect(
			appHasUnitTests({
				kind: 'spa',
				name: 'console',
			}),
		).toBe(true)
		expect(
			appHasUnitTests({
				kind: 'spa',
				name: 'console',
				unitTests: false,
			}),
		).toBe(false)
	})

	it('lists every declared folder, sorted', () => {
		expect(declaredDirectories(ACME)).toEqual([
			'apps/api',
			'apps/auth',
			'apps/backoffice',
			'apps/blueprint',
			'apps/console',
			'apps/customer',
			'domains/iam',
			'packages/database',
			'packages/oauth-clients',
			'packages/theme',
			'packages/web-ui',
		])
	})

	it('takes an exact pnpm or its major, and nothing between', () => {
		const withPnpm = (pnpm: string) =>
			declarationProblems({
				...ACME,
				pnpm,
			})

		expect(withPnpm('10')).toEqual([])
		expect(withPnpm('10.34.10')).toEqual([])
		expect(withPnpm('10.34')).toEqual([
			"pnpm: expected a version ('10.34.10'), or a major one ('10'), got \"10.34\"",
		])
	})
})
