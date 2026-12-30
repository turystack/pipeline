import { execFile } from 'node:child_process'
import { appendFile, realpath } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import { promisify } from 'node:util'

import {
	declaredDirectories,
	enabledProjects,
	type PipelineDeclaration,
} from './declaration.js'
import { workspaceDirectories } from './sync.js'

const exec = promisify(execFile)

/** Runs a command in `cwd` and answers its standard output. */
export type CommandRunner = (
	command: string,
	args: string[],
	cwd: string,
) => Promise<string>

export const runCommand: CommandRunner = async (command, args, cwd) => {
	const { stdout } = await exec(command, args, {
		cwd,
		maxBuffer: 16 * 1024 * 1024,
	})

	return stdout
}

// The board lives at the root but only the blueprint reads it.
const BOARD_FILE = /^\.board\//
const BLUEPRINT_DIRECTORY = 'blueprint'

/** What GitHub calls "before" on a branch's first push: there is nothing to compare with. */
export const NO_COMMIT = /^0+$/

/** A text at the root — the README, the changelog: no project reads one. */
const ROOT_TEXT = /^[^/]+\.md$/

const PROJECT_FILE = /^((?:apps|domains|packages)\/[^/]+)\//

/**
 * The project folders a change touches, for every job after `Affected
 * Projects` to read.
 *
 * The changed files are git's, with rename detection off: a file moved from
 * one project to another is a deletion in the first and an addition in the
 * second, and both projects changed. pnpm's own `--filter "...[<base>]"`
 * diffs with renames on and sees only the destination, so it is not asked
 * which files changed — only which projects depend on the ones that did,
 * through `--filter "...{./<folder>}"`. A change outside the project
 * folders — the lockfile, a root config, the skills, this pipeline — can
 * reach any project, so it affects all of them. A Markdown file at the root
 * reaches none.
 */
export async function affectedProjects(
	root: string,
	base: string,
	run: CommandRunner = runCommand,
): Promise<string[]> {
	const workspace = await workspaceDirectories(root)

	if (NO_COMMIT.test(base)) {
		return workspace
	}

	const changed = (
		await run(
			'git',
			[
				'diff',
				'--name-only',
				'--no-renames',
				`${base}...HEAD`,
			],
			root,
		)
	)
		.split('\n')
		.map((line) => line.trim())
		.filter((file) => file !== '' && !ROOT_TEXT.test(file))

	// A project folder outside the groups — the blueprint at the root — is
	// found by its own name; the rest by their group.
	const projectOf = (file: string) => {
		if (BOARD_FILE.test(file)) {
			return BLUEPRINT_DIRECTORY
		}

		return (
			workspace.find((directory) => file.startsWith(`${directory}/`)) ??
			PROJECT_FILE.exec(file)?.[1]
		)
	}
	const touchesEverything = changed.some(
		(file) => projectOf(file) === undefined,
	)

	if (touchesEverything) {
		return workspace
	}

	// A folder without a package.json (a project being born, or one this
	// change deleted) has no dependents pnpm could name.
	const changedProjects = [
		...new Set(changed.map((file) => projectOf(file) ?? '')),
	]
		.filter((directory) => workspace.includes(directory))
		.sort()

	if (changedProjects.length === 0) {
		return []
	}

	const listed = JSON.parse(
		(await run(
			'pnpm',
			[
				...changedProjects.flatMap((directory) => [
					'--filter',
					`...{./${directory}}`,
				]),
				'list',
				'--json',
				'--depth',
				'-1',
			],
			root,
		)) || '[]',
	) as {
		path: string
	}[]
	const projects = new Set(workspace)
	// pnpm reports real paths; a root reached through a link (macOS `/tmp`)
	// would otherwise make every one of them relative to the wrong place.
	const realRoot = await realpath(root)
	const directories = await Promise.all(
		listed.map(async (entry) =>
			relative(realRoot, await realpath(entry.path).catch(() => entry.path))
				.split(sep)
				.join('/'),
		),
	)

	return [
		...new Set(directories),
	]
		.filter((directory) => projects.has(directory))
		.sort()
}

/** The affected projects without the ones declared `enabled: false`: no job reads them. */
export function enabledAffected(
	projects: string[],
	declaration: PipelineDeclaration,
): string[] {
	const on = declaredDirectories(enabledProjects(declaration))
	const off = declaredDirectories(declaration).filter(
		(directory) => !on.includes(directory),
	)

	return projects.filter((directory) => !off.includes(directory))
}

/**
 * Hands the list to the jobs after this one: `projects=<json>` in the step's
 * `GITHUB_OUTPUT`, when there is one.
 */
export async function writeAffectedOutput(
	projects: string[],
	output: string | undefined,
): Promise<void> {
	if (!output) {
		return
	}

	await appendFile(output, `projects=${JSON.stringify(projects)}\n`)
}
