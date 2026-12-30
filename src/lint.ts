import { type CommandRunner, NO_COMMIT, runCommand } from './affected.js'

/** A Biome config, of the root or of a project: it can change what any file answers. */
const LINT_CONFIG = /(?:^|\/)biome\.jsonc?$/

const LOCKFILE = 'pnpm-lock.yaml'

/**
 * A changed entry of the lockfile for Biome or a package its rules come from:
 * another version of the rules. Only the entry of the package itself counts —
 * others name it among their peers, and `nestjs-config` holds no rule.
 */
const LINT_PACKAGE =
	/^[+-] {2}'?(?:@biomejs\/biome|@turystack\/(?:(?:backend|frontend|native)-)?config)@/m

/** Past this many files, the whole project in one run costs the same. */
const MOST_FILES = 2000

export type LintScope =
	| {
			files: string[]
			kind: 'changed'
	  }
	| {
			kind: 'everything'
			reason: string
	  }

/**
 * What `Biome` reads in a run: the files changed since `base`, or the whole
 * project when the change can alter the answer for a file it did not touch —
 * a Biome config, or another version of Biome or of the packages its rules
 * come from — and on a branch's first push, with nothing to compare.
 */
export async function lintScope(
	root: string,
	base: string,
	run: CommandRunner = runCommand,
): Promise<LintScope> {
	if (NO_COMMIT.test(base)) {
		return {
			kind: 'everything',
			reason: 'the first push of the branch',
		}
	}

	const list = async (...options: string[]) =>
		(
			await run(
				'git',
				[
					'diff',
					'--name-only',
					'--no-renames',
					'-z',
					...options,
					`${base}...HEAD`,
				],
				root,
			)
		)
			.split('\0')
			.filter((file) => file !== '')
	const changed = await list()
	const config = changed.find((file) => LINT_CONFIG.test(file))

	if (config) {
		return {
			kind: 'everything',
			reason: `${config} changed`,
		}
	}

	if (changed.includes(LOCKFILE)) {
		const lockfile = await run(
			'git',
			[
				'diff',
				'--unified=0',
				`${base}...HEAD`,
				'--',
				LOCKFILE,
			],
			root,
		)

		if (LINT_PACKAGE.test(lockfile)) {
			return {
				kind: 'everything',
				reason: 'Biome or a config package has another version',
			}
		}
	}

	// A deleted file has nothing left to read.
	const files = await list('--diff-filter=d')

	return files.length > MOST_FILES
		? {
				kind: 'everything',
				reason: `${files.length} files changed`,
			}
		: {
				files,
				kind: 'changed',
			}
}

/** The command of a scope, or none when no file is left to read. */
export function lintCommand(scope: LintScope): string[] | undefined {
	if (scope.kind === 'everything') {
		return [
			'pnpm',
			'check',
		]
	}

	return scope.files.length === 0
		? undefined
		: [
				'pnpm',
				'exec',
				'biome',
				'check',
				'--files-ignore-unknown=true',
				'--no-errors-on-unmatched',
				'--',
				...scope.files,
			]
}
