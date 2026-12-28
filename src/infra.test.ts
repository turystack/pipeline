import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import { infraCoverageProblems, loadInfraDeclaration } from './infra.js'

const roots: string[] = []

function repository(infra?: string): string {
	const root = mkdtempSync(join(tmpdir(), 'pipeline-infra-'))

	roots.push(root)

	if (infra !== undefined) {
		mkdirSync(join(root, 'infra'))
		writeFileSync(join(root, 'infra', 'infra.ts'), infra)
	}

	return root
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	}
})

describe('loadInfraDeclaration', () => {
	it('is undefined without infra/infra.ts, the declaration with one, and refuses an invalid one', async () => {
		expect(await loadInfraDeclaration(repository())).toBeUndefined()
		expect(
			await loadInfraDeclaration(
				repository(`export default ${JSON.stringify(ACME_INFRA)}\n`),
			),
		).toEqual(ACME_INFRA)
		await expect(
			loadInfraDeclaration(repository("export default { project: 'Acme' }\n")),
		).rejects.toThrow(
			"infra/infra.ts is not a valid declaration:\n  project: expected a lowercase name of at most 16 characters ('acme')",
		)
	})
})

describe('infraCoverageProblems', () => {
	it('asks nothing of a repository with no deployable app, and holds the workers to their entry', () => {
		expect(
			infraCoverageProblems(
				{
					...ACME,
					apps: [
						{
							identifier: 'com.acme.customer',
							kind: 'ios',
							name: 'customer-ios',
						},
					],
				},
				undefined,
			),
		).toEqual([])
		expect(
			infraCoverageProblems(
				{
					...ACME,
					apps: [
						...ACME.apps,
						{
							kind: 'workers',
							name: 'workers',
						},
					],
				},
				ACME_INFRA,
			),
		).toEqual([
			'infra/infra.ts: apps/workers (workers) is not deployed — add it as workers: workers({ … })',
		])
		expect(
			infraCoverageProblems(
				{
					...ACME,
					apps: [
						{
							kind: 'api',
							name: 'api',
						},
					],
				},
				undefined,
			),
		).toEqual([
			'infra/infra.ts: missing — apps/api is deployable and nothing deploys it; declare it with defineInfra',
		])
	})
})

describe('the base branch the roles trust', () => {
	it('fails when the pipeline pushes to a branch the infra does not name', () => {
		expect(infraCoverageProblems(ACME, ACME_INFRA)).toEqual([])
		expect(
			infraCoverageProblems(
				{
					...ACME,
					baseBranch: 'trunk',
				},
				ACME_INFRA,
			),
		).toEqual([
			'infra/infra.ts: baseBranch main (the default) differs from pipeline/pipeline.ts (trunk) — the deploy roles trust the workflows of one branch',
		])
		expect(
			infraCoverageProblems(
				{
					...ACME,
					baseBranch: 'trunk',
				},
				{
					...ACME_INFRA,
					baseBranch: 'trunk',
				},
			),
		).toEqual([])
	})
})
