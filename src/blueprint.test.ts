import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { resolveBlueprintFolder } from './blueprint.js'

let root: string

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'blueprint-'))
})

afterEach(() => {
	rmSync(root, {
		force: true,
		recursive: true,
	})
})

const folder = (name: string) =>
	mkdirSync(join(root, name), {
		recursive: true,
	})

const configure = (blueprint: unknown) =>
	writeFileSync(
		join(root, 'package.json'),
		JSON.stringify({
			turystack: {
				blueprint,
			},
		}),
	)

describe('resolveBlueprintFolder', () => {
	it.each([
		[
			'docs/blueprint',
			'docs/blueprint',
		],
		[
			' ./docs/blueprint/ ',
			'docs/blueprint',
		],
	])('takes the folder package.json names: %j', (configured, expected) => {
		folder('blueprint')
		configure(configured)

		expect(resolveBlueprintFolder(root)).toBe(expected)
	})

	it.each([
		'',
		'./',
		'/etc',
		'../other',
		'docs/../../other',
		'docs//blueprint',
		42,
	])(
		'ignores one that is no folder inside the repository: %j',
		(configured) => {
			configure(configured)

			expect(resolveBlueprintFolder(root)).toBe('blueprint')
		},
	)

	it('finds the folder of a project made before it moved to the root', () => {
		folder('apps/blueprint')

		expect(resolveBlueprintFolder(root)).toBe('apps/blueprint')
	})

	it('prefers the root folder when both exist', () => {
		folder('apps/blueprint')
		folder('blueprint')

		expect(resolveBlueprintFolder(root)).toBe('blueprint')
	})

	it('answers the default for a repository with neither, or a broken package.json', () => {
		expect(resolveBlueprintFolder(root)).toBe('blueprint')

		writeFileSync(join(root, 'package.json'), '{')

		expect(resolveBlueprintFolder(root)).toBe('blueprint')
	})
})
