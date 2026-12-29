import { execFileSync } from 'node:child_process'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import {
	affectedProjects,
	type CommandRunner,
	writeAffectedOutput,
} from './affected.js'

const root = mkdtempSync(join(tmpdir(), 'pipeline-affected-'))

for (const directory of [
	'apps/api',
	'apps/console',
	'domains/iam',
	'packages/web-ui',
]) {
	mkdirSync(join(root, directory), {
		recursive: true,
	})
	writeFileSync(join(root, directory, 'package.json'), '{}')
}

afterAll(() =>
	rmSync(root, {
		force: true,
		recursive: true,
	}),
)

/** git answers `changed`; pnpm answers the folders `listed`, as real paths. */
function runner(
	changed: string[],
	listed: string[],
	calls: string[][] = [],
): CommandRunner {
	return async (command, args) => {
		calls.push([
			command,
			...args,
		])

		if (command === 'git') {
			return changed.join('\n')
		}

		return JSON.stringify(
			listed.map((directory) => ({
				path: join(root, directory),
			})),
		)
	}
}

describe('affectedProjects', () => {
	it('affects every project on the first push of a branch, which has no commit before', async () => {
		const calls: string[][] = []

		expect(
			await affectedProjects(root, '0'.repeat(40), runner([], [], calls)),
		).toEqual([
			'apps/api',
			'apps/console',
			'domains/iam',
			'packages/web-ui',
		])
		expect(calls).toEqual([])
	})

	it('asks pnpm for the changed projects and their dependents', async () => {
		const calls: string[][] = []

		expect(
			await affectedProjects(
				root,
				'origin/main',
				runner(
					[
						'domains/iam/src/user.ts',
					],
					[
						'domains/iam',
						'apps/api',
					],
					calls,
				),
			),
		).toEqual([
			'apps/api',
			'domains/iam',
		])
		expect(calls).toEqual([
			[
				'git',
				'diff',
				'--name-only',
				'--no-renames',
				'origin/main...HEAD',
			],
			[
				'pnpm',
				'--filter',
				'...{./domains/iam}',
				'list',
				'--json',
				'--depth',
				'-1',
			],
		])
	})

	it('affects every project when a file outside the project folders changed', async () => {
		expect(
			await affectedProjects(
				root,
				'origin/main',
				runner(
					[
						'apps/console/src/main.tsx',
						'pnpm-lock.yaml',
					],
					[],
				),
			),
		).toEqual([
			'apps/api',
			'apps/console',
			'domains/iam',
			'packages/web-ui',
		])
	})

	it('affects nothing when only a text at the root changed, and what else changed when one did too', async () => {
		expect(
			await affectedProjects(
				root,
				'origin/main',
				runner(
					[
						'README.md',
					],
					[],
				),
			),
		).toEqual([])
		expect(
			await affectedProjects(
				root,
				'origin/main',
				runner(
					[
						'README.md',
						'apps/api/README.md',
					],
					[
						'apps/api',
					],
				),
			),
		).toEqual([
			'apps/api',
		])
	})

	it('affects nothing when nothing changed, and ignores what pnpm lists outside the projects', async () => {
		expect(await affectedProjects(root, 'origin/main', runner([], []))).toEqual(
			[],
		)
		expect(
			await affectedProjects(
				root,
				'origin/main',
				runner(
					[
						'apps/console/src/main.tsx',
					],
					[
						'.',
						'apps/console',
					],
				),
			),
		).toEqual([
			'apps/console',
		])
	})

	it.each([
		'blueprint/content/index.mdx',
		'.board/tasks/T-1.json',
	])(
		'reads a change in %s as the blueprint, not as a change to everything',
		async (changed) => {
			const withBlueprint = mkdtempSync(join(tmpdir(), 'pipeline-affected-'))

			try {
				for (const directory of [
					'apps/api',
					'blueprint',
				]) {
					mkdirSync(join(withBlueprint, directory), {
						recursive: true,
					})
					writeFileSync(join(withBlueprint, directory, 'package.json'), '{}')
				}

				const calls: string[][] = []

				expect(
					await affectedProjects(
						withBlueprint,
						'origin/main',
						async (command, args) => {
							calls.push([
								command,
								...args,
							])

							return command === 'git'
								? changed
								: JSON.stringify([
										{
											path: join(withBlueprint, 'blueprint'),
										},
									])
						},
					),
				).toEqual([
					'blueprint',
				])
				expect(calls[1]).toContain('...{./blueprint}')
			} finally {
				rmSync(withBlueprint, {
					force: true,
					recursive: true,
				})
			}
		},
	)
})

describe('affectedProjects in a real repository', () => {
	const repository = mkdtempSync(join(tmpdir(), 'pipeline-affected-git-'))

	afterAll(() =>
		rmSync(repository, {
			force: true,
			recursive: true,
		}),
	)

	function git(...args: string[]): void {
		execFileSync('git', args, {
			cwd: repository,
			stdio: 'ignore',
		})
	}

	it('counts both ends of a file moved between projects, and the dependents of each', async () => {
		writeFileSync(
			join(repository, 'pnpm-workspace.yaml'),
			"packages:\n  - 'apps/*'\n  - 'domains/*'\n",
		)
		writeFileSync(
			join(repository, 'package.json'),
			'{"name":"root","private":true}',
		)

		for (const [directory, manifest] of [
			[
				'apps/api',
				'{"name":"api","dependencies":{"order":"workspace:*"}}',
			],
			[
				'apps/console',
				'{"name":"console","dependencies":{"iam":"workspace:*"}}',
			],
			[
				'domains/iam',
				'{"name":"iam"}',
			],
			[
				'domains/order',
				'{"name":"order"}',
			],
		] as const) {
			mkdirSync(join(repository, directory), {
				recursive: true,
			})
			writeFileSync(join(repository, directory, 'package.json'), manifest)
		}

		// Long enough for git to see the move as a rename.
		writeFileSync(
			join(repository, 'domains/iam/user.ts'),
			Array.from(
				{
					length: 40,
				},
				(_, index) => `export const line${index} = ${index}`,
			).join('\n'),
		)
		git('init', '--quiet', '--initial-branch', 'main')
		git('add', '--all')
		git(
			'-c',
			'user.email=pipeline@turystack.dev',
			'-c',
			'user.name=pipeline',
			'commit',
			'--quiet',
			'--message',
			'base',
		)
		git('checkout', '--quiet', '-b', 'feature')
		git('mv', 'domains/iam/user.ts', 'domains/order/user.ts')
		git(
			'-c',
			'user.email=pipeline@turystack.dev',
			'-c',
			'user.name=pipeline',
			'commit',
			'--quiet',
			'--message',
			'move',
		)

		expect(await affectedProjects(repository, 'main')).toEqual([
			'apps/api',
			'apps/console',
			'domains/iam',
			'domains/order',
		])
	})
})

describe('writeAffectedOutput', () => {
	it('appends the list as JSON to GITHUB_OUTPUT, and does nothing without one', async () => {
		const output = join(root, 'output')

		writeFileSync(output, 'before=1\n')
		await writeAffectedOutput(
			[
				'apps/api',
			],
			output,
		)
		await writeAffectedOutput(
			[
				'apps/api',
			],
			undefined,
		)

		expect(readFileSync(output, 'utf8')).toBe(
			'before=1\nprojects=["apps/api"]\n',
		)
	})
})
