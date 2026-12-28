import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { declarationProblems } from './declaration.js'
import { loadDeclaration } from './load.js'

describe('loadDeclaration', () => {
	it('imports pipeline/pipeline.ts and answers its default export', async () => {
		const root = join(import.meta.dirname, '__fixtures__', 'repository')
		const loaded = await loadDeclaration(root)

		expect(declarationProblems(loaded)).toEqual([])
		expect(loaded).toMatchObject({
			project: 'fixture',
		})
	})

	it('says where the declaration is expected when it is not there', async () => {
		await expect(loadDeclaration(import.meta.dirname)).rejects.toThrow(
			'pipeline/pipeline.ts not found',
		)
	})
})
