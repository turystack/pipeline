import { execFileSync, spawnSync } from 'node:child_process'
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { ACME, ACME_NATIVE } from './__fixtures__/declaration.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import { renderWorkflows } from './render.js'

type Step = {
	env?: Record<string, string>
	run?: string
	uses?: string
	with?: Record<string, unknown>
}
type Job = {
	environment?: string
	if?: string
	needs?: string[]
	outputs?: Record<string, string>
	permissions?: Record<string, string>
	steps: Step[]
}

const text = renderWorkflows(ACME, ACME_INFRA)['release.yml'] ?? ''
const release = parse(text) as {
	jobs: Record<string, Job>
}
const SHA = '${{ needs.resolve-version.outputs.sha }}'

describe('the commit of a Release', () => {
	it.each([
		[
			'web',
			ACME,
		],
		[
			'native',
			ACME_NATIVE,
		],
	])(
		'is the resolved one in every job after the first: %s',
		(_, declaration) => {
			const rendered =
				renderWorkflows(declaration, ACME_INFRA)['release.yml'] ?? ''
			const [first, ...rest] = Object.entries(
				(parse(rendered) as typeof release).jobs,
			)

			expect(first?.[0]).toBe('resolve-version')
			expect(rendered).not.toMatch(/github\.(sha|ref|ref_name)\b/)

			for (const [id, job] of rest) {
				// GitHub gives a job the outputs of what it needs directly, only.
				expect(job.needs, id).toContain('resolve-version')
				expect(
					job.steps
						.filter((step) => step.uses?.startsWith('actions/checkout@'))
						.map((step) => step.with?.ref),
					id,
				).toEqual([
					SHA,
				])
			}
		},
	)

	it('is found before any credential, by the only job that may write to the repository', () => {
		const { 'resolve-version': resolve, ...others } = release.jobs

		expect(resolve?.environment).toBeUndefined()
		expect(resolve?.needs).toBeUndefined()
		expect(resolve?.permissions).toEqual({
			actions: 'read',
			contents: 'write',
		})

		for (const [id, job] of Object.entries(others)) {
			expect(job.permissions?.contents, id).toBe('read')
		}
	})

	it('comes from text no script ever holds', () => {
		for (const [id, job] of Object.entries(release.jobs)) {
			for (const step of job.steps) {
				expect(step.run ?? '', id).not.toMatch(/\$\{\{[^}]*inputs\./)
			}
		}
	})

	it('hands the first job no variable of its own: every name is one the catalog or GitHub knows', () => {
		expect(
			release.jobs['resolve-version']?.steps.flatMap((step) =>
				Object.keys(step.env ?? {}),
			),
		).toEqual([
			'GH_TOKEN',
		])
	})

	it('names the version in the notice, which a refused one never sends', () => {
		const notify = release.jobs['notify-discord']

		expect(notify?.if).toBe(
			"${{ always() && needs.resolve-version.result == 'success' }}",
		)
		expect(notify?.steps.at(-1)?.env).toMatchObject({
			NOTICE_VERSION: '${{ needs.resolve-version.outputs.version }}',
		})
	})
})

describe('the script of Resolve Version', () => {
	const script =
		release.jobs['resolve-version']?.steps.find((step) => step.run)?.run ?? ''
	let root: string
	let repository: string

	const git = (...args: string[]) =>
		execFileSync(
			'git',
			[
				'-c',
				'user.name=t',
				'-c',
				'user.email=t@example.com',
				'-c',
				'commit.gpgsign=false',
				'-c',
				'tag.gpgsign=false',
				...args,
			],
			{
				cwd: repository,
				encoding: 'utf8',
			},
		).trim()
	const commit = (message: string) => {
		git('commit', '--allow-empty', '--quiet', '--message', message)

		return git('rev-parse', 'HEAD')
	}

	/** Runs the step as GitHub does, with a `gh` that knows the commits Main passed on. */
	function resolve(
		version: string,
		options: {
			github?: 'down'
			passed?: string[]
			ref?: string
			sha: string
		},
	) {
		const output = join(root, 'output')
		const calls = join(root, 'calls')
		const event = join(root, 'event.json')

		rmSync(calls, {
			force: true,
		})
		writeFileSync(output, '')
		writeFileSync(
			event,
			JSON.stringify({
				inputs: {
					version,
				},
			}),
		)

		const { status, stdout } = spawnSync(
			'bash',
			[
				'--noprofile',
				'--norc',
				'-eo',
				'pipefail',
				'-c',
				script,
			],
			{
				cwd: repository,
				encoding: 'utf8',
				env: {
					CALLS: calls,
					GITHUB_EVENT_PATH: event,
					GITHUB_OUTPUT: output,
					GITHUB_REF: options.ref ?? 'refs/heads/main',
					GITHUB_REPOSITORY: 'acme/shop',
					GITHUB_SHA: options.sha,
					GITHUB_STATE: options.github ?? 'up',
					PASSED: (
						options.passed ?? [
							options.sha,
						]
					).join(' '),
					PATH: `${join(root, 'bin')}:${process.env.PATH}`,
				},
			},
		)
		const asked = existsSync(calls)
			? readFileSync(calls, 'utf8').trim().split('\n')
			: []

		return {
			created: asked.filter((line) => line.startsWith('api ')),
			output: readFileSync(output, 'utf8'),
			said: stdout.trim(),
			status,
		}
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'resolve-version-'))
		repository = join(root, 'repository')
		mkdirSync(repository)
		mkdirSync(join(root, 'bin'))

		const gh = join(root, 'bin/gh')

		writeFileSync(
			gh,
			[
				'#!/bin/bash',
				'echo "$*" >> "$CALLS"',
				'[ "$GITHUB_STATE" = "down" ] && exit 1',
				'[ "$1" = "run" ] || exit 0',
				'while [ "$1" != "--commit" ]; do shift; done',
				'case " $PASSED " in *" $2 "*) echo 1 ;; *) echo 0 ;; esac',
			].join('\n'),
		)
		chmodSync(gh, 0o755)
		git('init', '--quiet', '--initial-branch', 'main')
	})

	afterEach(() => {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	})

	it('tags the commit the button was pressed on, when the version is new', () => {
		commit('feat: start')

		const sha = commit('feat: coupon')

		expect(
			resolve('v1.4.0', {
				sha,
			}),
		).toEqual({
			created: [
				`api --silent --method POST repos/acme/shop/git/refs --raw-field ref=refs/tags/v1.4.0 --raw-field sha=${sha}`,
			],
			output: `sha=${sha}\nversion=v1.4.0\n`,
			said: `v1.4.0 is ${sha}`,
			status: 0,
		})
		expect(
			resolve('v2.0.0-rc.1', {
				sha,
			}).status,
		).toBe(0)
	})

	it.each([
		[
			'lightweight',
			[],
		],
		[
			'annotated',
			[
				'--annotate',
				'--message',
				'v1.4.0',
			],
		],
	])('takes the commit of the tag, when the version exists: %s', (_, how) => {
		const released = commit('feat: start')

		git('tag', ...how, 'v1.4.0')

		const sha = commit('feat: coupon')
		const result = resolve('v1.4.0', {
			passed: [
				released,
			],
			sha,
		})

		expect(result.output).toBe(`sha=${released}\nversion=v1.4.0\n`)
		expect(result.created).toEqual([])
	})

	it.each([
		'',
		'1.4.0',
		'v1.4',
		'v01.4.0',
		'v1.4.0 ',
		' v1.4.0',
		'v1.4.0-',
		'v1.4.0-rc..1',
		'v1.4.0+build',
		'main',
		'--help',
		"v1.4.0'",
		'v1.4.0"; touch pwned; "',
		'v$(touch pwned).0.0',
		'v1.4.0`touch pwned`',
		'v1.4.0\n',
		'v1.4.0\nsha=0000000000000000000000000000000000000000',
		'x\n::error::v1.4.0\nv1.4.0',
	])(
		'refuses what is not a version, without running or repeating it: %j',
		(version) => {
			const sha = commit('feat: start')

			expect(
				resolve(version, {
					sha,
				}),
			).toEqual({
				created: [],
				output: '',
				said: '::error::That is not a version: write it like v1.4.0, with nothing before or after.',
				status: 1,
			})
			expect(existsSync(join(repository, 'pwned'))).toBe(false)
		},
	)

	it('refuses to run from another branch', () => {
		const sha = commit('feat: start')

		for (const ref of [
			'refs/heads/feature',
			'refs/tags/main',
		]) {
			expect(
				resolve('v1.4.0', {
					ref,
					sha,
				}),
			).toMatchObject({
				created: [],
				output: '',
				said: '::error::A Release runs from main only: choose main in Run workflow.',
				status: 1,
			})
		}
	})

	it('refuses a tag whose commit is not on the base branch', () => {
		const sha = commit('feat: start')

		git('checkout', '--quiet', '-b', 'feature')

		const outside = commit('feat: never merged')

		git('tag', 'v1.4.0')

		expect(
			resolve('v1.4.0', {
				passed: [
					sha,
					outside,
				],
				sha,
			}),
		).toMatchObject({
			output: '',
			said: '::error::v1.4.0 is a commit outside main: merge it, then release a new version.',
			status: 1,
		})
	})

	it('refuses a commit Main has not passed on, and leaves no tag', () => {
		const before = commit('feat: start')
		const sha = commit('feat: coupon')

		expect(
			resolve('v1.4.0', {
				passed: [
					before,
				],
				sha,
			}),
		).toMatchObject({
			created: [],
			output: '',
			said: `::error::Main has not passed on ${sha.slice(0, 7)}: wait for it, or fix it, then run the Release again.`,
			status: 1,
		})
	})

	it('stops when GitHub does not answer, and leaves no tag', () => {
		const sha = commit('feat: start')
		const result = resolve('v1.4.0', {
			github: 'down',
			sha,
		})

		expect(result.status).not.toBe(0)
		expect(result.created).toEqual([])
		expect(result.output).toBe('')
	})
})
