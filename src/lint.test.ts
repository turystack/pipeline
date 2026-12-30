import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { lintCommand, lintScope } from './lint.js'

let root = ''

const git = (...args: string[]) =>
	execFileSync('git', args, {
		cwd: root,
		encoding: 'utf8',
	}).trim()

const commit = (files: Record<string, string | undefined>) => {
	for (const [file, content] of Object.entries(files)) {
		if (content === undefined) {
			rmSync(join(root, file))
		} else {
			mkdirSync(dirname(join(root, file)), {
				recursive: true,
			})
			writeFileSync(join(root, file), content)
		}
	}

	git('add', '-A')
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'change')

	return git('rev-parse', 'HEAD')
}

const LOCKFILE = [
	"  '@biomejs/biome@2.5.4':",
	"  '@turystack/frontend-config@1.8.2':",
	"  'zod@4.3.6':",
	'',
].join('\n')

let base = ''

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'pipeline-lint-'))
	git('init', '-q')
	base = commit({
		'apps/console/src/a.tsx': 'a',
		'apps/console/src/b.tsx': 'b',
		'pnpm-lock.yaml': LOCKFILE,
	})
})

afterEach(() =>
	rmSync(root, {
		force: true,
		recursive: true,
	}),
)

describe('lintScope', () => {
	it('reads the files the change touched, without the deleted ones', async () => {
		commit({
			'apps/console/src/a.tsx': undefined,
			'apps/console/src/b.tsx': 'other',
			'domains/~orchestration/src/ação nova.ts': 'new',
		})

		expect(await lintScope(root, base)).toEqual({
			files: [
				'apps/console/src/b.tsx',
				'domains/~orchestration/src/ação nova.ts',
			],
			kind: 'changed',
		})
	})

	it.each([
		'biome.jsonc',
		'apps/console/biome.json',
	])('reads everything when %s changed', async (file) => {
		commit({
			[file]: '{}',
		})

		expect(await lintScope(root, base)).toEqual({
			kind: 'everything',
			reason: `${file} changed`,
		})
	})

	it.each([
		[
			'@biomejs/biome@2.5.4',
			'@biomejs/biome@2.6.0',
		],
		[
			'@turystack/frontend-config@1.8.2',
			'@turystack/frontend-config@1.9.0',
		],
	])('reads everything when the lockfile moves %s', async (from, to) => {
		commit({
			'pnpm-lock.yaml': LOCKFILE.replace(from, to),
		})

		expect((await lintScope(root, base)).kind).toBe('everything')
	})

	it('reads only the files when the lockfile moves another package', async () => {
		commit({
			'pnpm-lock.yaml': LOCKFILE.replace('zod@4.3.6', 'zod@4.4.0'),
		})

		expect(await lintScope(root, base)).toEqual({
			files: [
				'pnpm-lock.yaml',
			],
			kind: 'changed',
		})
	})

	it('takes no package that only names a config one for the rules', async () => {
		const entry =
			"  '@acme/access@1.0.0(@turystack/nestjs-config@1.3.1)(@turystack/config@1.3.0)':\n  '@turystack/nestjs-config@1.4.0':\n"

		commit({
			'pnpm-lock.yaml': `${LOCKFILE}${entry}`,
		})

		expect((await lintScope(root, base)).kind).toBe('changed')
	})

	it('reads everything on the first push of a branch', async () => {
		expect((await lintScope(root, '0'.repeat(40))).kind).toBe('everything')
	})

	it('fails when the base is no commit, instead of reading nothing', async () => {
		await expect(lintScope(root, 'nowhere')).rejects.toThrow()
	})
})

describe('lintCommand', () => {
	it('hands Biome the changed files, or the project its own script', () => {
		expect(
			lintCommand({
				files: [
					'a.ts',
				],
				kind: 'changed',
			}),
		).toEqual([
			'pnpm',
			'exec',
			'biome',
			'check',
			'--files-ignore-unknown=true',
			'--no-errors-on-unmatched',
			'--',
			'a.ts',
		])
		expect(
			lintCommand({
				kind: 'everything',
				reason: 'any',
			}),
		).toEqual([
			'pnpm',
			'check',
		])
		expect(
			lintCommand({
				files: [],
				kind: 'changed',
			}),
		).toBeUndefined()
	})
})
