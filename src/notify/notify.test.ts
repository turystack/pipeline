import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { NoticeEvent } from './notices.js'
import { type NotifyOptions, notify } from './notify.js'
import { EVIDENCE_DIRECTORY, failedCases } from './run.js'

type Embed = {
	description: string
	fields: {
		name: string
		value: string
	}[]
	title: string
}

/** Discord and GitHub's API, both on this machine: nothing leaves it. */
let server: Server
let origin: string
let root: string
let posted: {
	allowed_mentions: unknown
	embeds: Embed[]
}[]
let asked: string[]
/** The channel of each message, by the address it was posted to. */
let channels: (string | undefined)[]
/** What Discord answers, one per call; 204 once they are over. */
let discord: {
	retryAfter?: string
	status: number
}[]
let github: Record<string, unknown>

beforeEach(async () => {
	posted = []
	asked = []
	channels = []
	discord = []
	github = {}
	root = mkdtempSync(join(tmpdir(), 'pipeline-notify-'))
	server = createServer((request, response) => {
		let body = ''

		request.on('data', (chunk: Buffer) => {
			body += chunk.toString()
		})
		request.on('end', () => {
			const url = request.url ?? ''

			if (request.method === 'POST') {
				const answer = discord.shift() ?? {
					status: 204,
				}

				posted.push(JSON.parse(body))
				channels.push(url.split('/').at(-1))
				response.writeHead(
					answer.status,
					answer.retryAfter
						? {
								'retry-after': answer.retryAfter,
							}
						: {},
				)
				response.end()

				return
			}

			asked.push(`${request.headers.authorization} ${url}`)

			const found = Object.entries(github).find(([path]) => url.includes(path))

			response.writeHead(found ? 200 : 404, {
				'content-type': 'application/json',
			})
			response.end(JSON.stringify(found?.[1] ?? {}))
		})
	})

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
	rmSync(root, {
		force: true,
		recursive: true,
	})
	await new Promise((resolve) => server.close(resolve))
})

const SECRET_PATH = '/api/webhooks/1/very-secret'

function environment(
	jobs: Record<
		string,
		[
			name: string,
			result: string,
		]
	>,
	more: Record<string, string> = {},
): Record<string, string> {
	return {
		DISCORD_WEBHOOK_DEPLOYS: `${origin}${SECRET_PATH}/deploys`,
		DISCORD_WEBHOOK_PIPELINE: `${origin}${SECRET_PATH}/pipeline`,
		DISCORD_WEBHOOK_PRODUCTION: `${origin}${SECRET_PATH}/production`,
		GH_TOKEN: 'job-token',
		GITHUB_API_URL: origin,
		GITHUB_REF_NAME: 'main',
		GITHUB_REPOSITORY: 'acme/shop',
		GITHUB_RUN_ATTEMPT: '1',
		GITHUB_RUN_ID: '7',
		GITHUB_RUN_NUMBER: '30',
		GITHUB_SERVER_URL: 'https://github.com',
		GITHUB_SHA: 'abc1234def',
		NOTICE_AUTHOR: 'ana',
		NOTICE_JOB_NAMES: JSON.stringify(
			Object.fromEntries(
				Object.entries(jobs).map(([id, [name]]) => [
					id,
					name,
				]),
			),
		),
		NOTICE_NEEDS: JSON.stringify(
			Object.fromEntries(
				Object.entries(jobs).map(([id, [, result]]) => [
					id,
					{
						outputs: {},
						result,
					},
				]),
			),
		),
		...more,
	}
}

async function run(
	event: NoticeEvent,
	values: Record<string, string | undefined>,
	more: Partial<NotifyOptions> = {},
): Promise<string[]> {
	const lines: string[] = []

	await notify({
		environment: values,
		event,
		locale: 'en',
		log: (line) => lines.push(line),
		root,
		...more,
	})

	return lines
}

const embeds = () => posted.flatMap((message) => message.embeds)
const field = (name: string) =>
	embeds()[0]?.fields.find((entry) => entry.name === name)?.value

function evidence(path: string, text: string): void {
	const file = join(root, EVIDENCE_DIRECTORY, path)

	mkdirSync(dirname(file), {
		recursive: true,
	})
	writeFileSync(file, text)
}

describe('notify', () => {
	it('posts a failed pull request, with the step GitHub says failed', async () => {
		github['/actions/runs/7/attempts/1/jobs'] = {
			jobs: [
				{
					name: 'Static Checks',
					steps: [
						{
							conclusion: 'success',
							name: 'Checkout',
						},
						{
							conclusion: 'failure',
							name: 'Biome',
						},
					],
				},
			],
		}

		expect(
			await run(
				'pull-request',
				environment(
					{
						'static-checks': [
							'Static Checks',
							'failure',
						],
					},
					{
						NOTICE_PULL_REQUEST_NUMBER: '42',
						NOTICE_PULL_REQUEST_TITLE: 'feat: `$(rm -rf /)` @everyone',
					},
				),
			),
		).toEqual([
			'sent to #pipeline: PR #42 failed',
		])
		expect(field('Failed')).toBe('• Static Checks → Biome')
		expect(field('Pull request')).toBe(
			'feat: \\`$\\(rm -rf /\\)\\` \\@everyone',
		)
		expect(posted[0]?.allowed_mentions).toEqual({
			parse: [],
		})
		expect(embeds()[0]?.description).toContain(
			'https://github.com/acme/shop/actions/runs/7',
		)
		expect(asked[0]).toContain('Bearer job-token')
	})

	it('still posts when GitHub answers nothing: the jobs and their names are in the workflow', async () => {
		await run(
			'pull-request',
			environment({
				setup: [
					'Setup',
					'failure',
				],
			}),
		)

		expect(field('Failed')).toBe('• Setup')
	})

	it('says so and sends nothing without the secret', async () => {
		expect(
			await run('main', {
				...environment({}),
				DISCORD_WEBHOOK_DEPLOYS: '',
				DISCORD_WEBHOOK_PIPELINE: '',
			}),
		).toEqual([
			'DISCORD_WEBHOOK_DEPLOYS is not a secret of this repository: nothing was sent to #deploys',
			'DISCORD_WEBHOOK_PIPELINE is not a secret of this repository: nothing was sent to #pipeline',
		])
		expect(posted).toEqual([])
	})

	it('posts each notice to its own channel, and says which one has no secret', async () => {
		const version = {
			NOTICE_VERSION: 'v1.2.0',
		}
		const smoke = (result: string) =>
			environment(
				{
					deploy: [
						'Production Deploy · api',
						'success',
					],
					smoke: [
						'Production E2E Smoke · api',
						result,
					],
				},
				version,
			)

		await run('release', smoke('success'))
		await run('release', smoke('failure'))
		expect(channels).toEqual([
			'deploys',
			'production',
		])

		const lines = await run('release', {
			...smoke('failure'),
			DISCORD_WEBHOOK_PRODUCTION: '',
		})

		expect(lines).toEqual([
			'DISCORD_WEBHOOK_PRODUCTION is not a secret of this repository: nothing was sent to #production',
		])
		expect(channels).toHaveLength(2)
	})

	it('never throws and never tells the address when Discord fails', async () => {
		const failed = environment({
			setup: [
				'Setup',
				'failure',
			],
		})

		discord.push({
			status: 500,
		})

		const lines = [
			...(await run('main', failed)),
			...(await run('main', {
				...failed,
				DISCORD_WEBHOOK_PIPELINE: 'not-an-address/very-secret',
			})),
			...(await run('main', {
				...failed,
				DISCORD_WEBHOOK_PIPELINE: 'http://127.0.0.1:1/very-secret',
			})),
			...(await run('main', {
				...failed,
				NOTICE_NEEDS: '{broken',
			})),
		]

		expect(lines).toEqual([
			'::warning::the notice was not sent: Discord answered 500',
			'::warning::the notice was not sent: Discord could not be reached (TypeError)',
			'::warning::the notice was not sent: Discord could not be reached (TypeError)',
			'::warning::the notice was not sent (SyntaxError)',
		])
		expect(lines.join()).not.toContain('very-secret')
	})

	it('waits as long as Discord asks and tries once more, but not for minutes', async () => {
		const failed = environment({
			setup: [
				'Setup',
				'failure',
			],
		})
		const waited: number[] = []
		const wait = async (milliseconds: number) => {
			waited.push(milliseconds)
		}

		discord.push({
			retryAfter: '2',
			status: 429,
		})
		expect(
			await run('main', failed, {
				wait,
			}),
		).toEqual([
			'sent to #pipeline: main is broken',
		])
		expect(waited).toEqual([
			2000,
		])

		discord.push({
			retryAfter: '600',
			status: 429,
		})
		expect(
			await run('main', failed, {
				wait,
			}),
		).toEqual([
			'::warning::the notice was not sent: Discord answered 429',
		])
		expect(waited).toHaveLength(1)
	})

	describe('a main that passed', () => {
		const passed = (more?: Record<string, string>) =>
			environment(
				{
					setup: [
						'Setup',
						'success',
					],
				},
				{
					NOTICE_COMMIT_MESSAGE: 'fix: frete\n\nthe body',
					...more,
				},
			)
		const runs = (
			...list: [
				conclusion: string,
				number: number,
			][]
		) => ({
			workflow_runs: list.map(([conclusion, run_number]) => ({
				conclusion,
				run_number,
			})),
		})

		it('is back to normal when the last run that ended said it was broken', async () => {
			// A newer run and a cancelled one say nothing about before this one.
			github['/actions/workflows/main.yml/runs'] = runs(
				[
					'success',
					31,
				],
				[
					'cancelled',
					29,
				],
				[
					'failure',
					28,
				],
				[
					'success',
					27,
				],
			)

			expect(await run('main', passed())).toEqual([
				'sent to #pipeline: main is back to normal',
			])
			expect(field('Commit')).toBe('abc1234 fix: frete')
		})

		it('reads a run its first failure cancelled as broken', async () => {
			github['/actions/workflows/main.yml/runs'] = {
				workflow_runs: [
					{
						conclusion: 'cancelled',
						id: 5,
						run_attempt: 1,
						run_number: 29,
					},
				],
			}
			github['/actions/runs/5/attempts/1/jobs'] = {
				jobs: [
					{
						name: 'Unit Tests · iam',
						steps: [
							{
								conclusion: 'failure',
								name: 'Unit Tests',
							},
						],
					},
				],
			}

			expect(await run('main', passed())).toEqual([
				'sent to #pipeline: main is back to normal',
			])
		})

		it('says nothing of a run a person stopped', async () => {
			github['/actions/runs/7/attempts/1/jobs'] = {
				jobs: [
					{
						name: 'Setup',
						steps: [],
					},
				],
			}

			expect(
				await run(
					'main',
					environment(
						{
							setup: [
								'Setup',
								'cancelled',
							],
						},
						{
							NOTICE_HAS_RELEASE: 'true',
						},
					),
				),
			).toEqual([
				'nothing to tell',
			])
		})

		it('says nothing when it was well, or when GitHub does not tell', async () => {
			expect(await run('main', passed())).toEqual([
				'nothing to tell',
			])

			github['/actions/workflows/main.yml/runs'] = runs(
				[
					'success',
					29,
				],
				[
					'failure',
					28,
				],
			)

			expect(await run('main', passed())).toEqual([
				'nothing to tell',
			])
			expect(posted).toEqual([])
		})

		it('compares a re-run with the attempt before it', async () => {
			github['/actions/runs/7/attempts/1'] = {
				conclusion: 'failure',
			}

			expect(
				await run(
					'main',
					passed({
						GITHUB_RUN_ATTEMPT: '2',
					}),
				),
			).toEqual([
				'sent to #pipeline: main is back to normal',
			])
		})
	})

	it('reads the scenarios of a failed production smoke, each once', async () => {
		evidence(
			'e2e-smoke-prd-app-api/smoke.junit.xml',
			`<testsuites><testsuite name="a"><testcase classname="a" name="signs &quot;ana&quot; in" time="1"><failure message="x &gt; y">at a > b</failure></testcase><testcase classname="a" name="passes" time="1"></testcase><testcase name="skipped"/></testsuite></testsuites>`,
		)
		evidence(
			'e2e-smoke-prd-app-api/projects/iam.junit.xml',
			`<testcase name="signs &quot;ana&quot; in"><error/></testcase>`,
		)

		await run(
			'release',
			environment(
				{
					deploy: [
						'Production Deploy · api',
						'success',
					],
					smoke: [
						'Production E2E Smoke · api',
						'failure',
					],
				},
				{
					NOTICE_HAS_ROLLBACK: 'true',
					NOTICE_VERSION: 'v1.2.0',
					STAGE: 'prd',
				},
			),
		)

		expect(embeds()[0]?.title).toBe('Production has a problem after v1.2.0')
		expect(field('Failed scenarios')).toBe('• signs "ana" in')
		expect(embeds()[0]?.description).toContain(
			'https://github.com/acme/shop/actions/workflows/rollback.yml',
		)
	})

	it('counts what a sweep left, and takes a sweeper with no report for a failed job', async () => {
		evidence(
			'test-sweep-prd/sweep.json',
			JSON.stringify({
				code: 'testing.sweep_incomplete',
				details: {
					failed_run_ids: [
						'a',
					],
					orphan_organizations: 3,
					orphan_users: 0,
					orphans_purged: false,
					providers: [
						{
							provider: 'stripe',
							status: 'failed',
						},
						{
							provider: 'resend',
							status: 'purged',
						},
					],
					runs: [
						{
							ledger_removed: false,
							providers: [
								{
									provider: 'stripe',
									status: 'failed',
								},
							],
						},
						{
							ledger_removed: true,
						},
					],
				},
			}),
		)
		evidence('test-sweep-stg/sweep.json', '<html>502</html>')
		evidence('test-sweep-dev/sweep.json', '{"code":"internal"}')

		expect(
			await run(
				'nightly',
				environment({
					dev: [
						'Test Sweeper · dev',
						'failure',
					],
					prd: [
						'Test Sweeper · prd',
						'failure',
					],
					stg: [
						'Test Sweeper · stg',
						'failure',
					],
				}),
			),
		).toEqual([
			'sent to #pipeline: The nightly run failed',
			'sent to #pipeline: Test data was left in production',
		])
		expect(field('Failed')).toBe('• Test Sweeper · dev\n• Test Sweeper · stg')
		expect(embeds()[1]?.fields).toEqual([
			{
				name: 'What is left',
				value: '• 2 test runs\n• 3 organizations',
			},
			{
				name: 'Services that kept data',
				value: '• stripe',
			},
		])
	})

	describe('with the repository', () => {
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
					cwd: root,
					encoding: 'utf8',
				},
			).trim()
		const commit = (message: string) => {
			git('commit', '--allow-empty', '--quiet', '--message', message)

			return git('rev-parse', 'HEAD')
		}

		it('lists the commits between two versions, and none for the first', async () => {
			git('init', '--quiet')
			commit('feat: start')
			git('tag', 'v1.0.0')
			commit('feat: coupon')
			commit('fix: freight')
			git('tag', 'v1.1.0')

			const release = (version: string) =>
				run(
					'release',
					environment(
						{
							deploy: [
								'Production Deploy · api',
								'success',
							],
						},
						{
							NOTICE_VERSION: version,
						},
					),
				)

			expect(await release('v1.1.0')).toEqual([
				'sent to #deploys: v1.1.0 is in production',
			])
			expect(field('Since the previous version')).toBe(
				'• fix: freight\n• feat: coupon',
			)

			posted = []
			await release('v1.0.0')
			expect(field('Since the previous version')).toBeUndefined()
		})

		it('tells a main that passed is ready, with the last version and what came after it', async () => {
			git('init', '--quiet')

			const ready = (sha: string, more: Record<string, string> = {}) =>
				run(
					'main',
					environment(
						{
							deploy: [
								'Deploy · api',
								'success',
							],
						},
						{
							GITHUB_SHA: sha,
							NOTICE_COMMIT_MESSAGE: 'fix: freight',
							NOTICE_HAS_RELEASE: 'true',
							...more,
						},
					),
				)

			expect(await ready(commit('feat: start'))).toEqual([
				'sent to #deploys: main is ready for production',
			])
			expect(field('Latest version')).toBeUndefined()

			posted = []
			git('tag', 'v1.0.0')

			const now = commit('fix: freight')

			await ready(now)
			expect(field('Commit')).toBe(`${now.slice(0, 7)} fix: freight`)
			expect(field('Latest version')).toBe('v1.0.0')
			expect(field('Since the previous version')).toBe('• fix: freight')
			expect(embeds()[0]?.description).toContain(
				'https://github.com/acme/shop/actions/workflows/release.yml',
			)
			// A project with no Release to run has nothing to press.
			expect(
				await ready(now, {
					NOTICE_HAS_RELEASE: 'false',
				}),
			).toEqual([
				'nothing to tell',
			])
		})

		it('names a rollback by the versions of its commits, or their short sha', async () => {
			git('init', '--quiet')

			const before = commit('feat: start')

			git('tag', 'v1.0.0')

			const now = commit('feat: untagged')
			const values = environment(
				{},
				{
					NOTICE_JOB_NAMES: '{"resolve-artifact":"Resolve Artifact"}',
					NOTICE_NEEDS: JSON.stringify({
						'resolve-artifact': {
							outputs: {
								current: now,
								sha: before,
							},
							result: 'success',
						},
					}),
					STAGE: 'prd',
				},
			)

			expect(await run('rollback', values)).toEqual([
				'sent to #deploys: Production is back on v1.0.0',
			])
			expect(field('From')).toBe(now.slice(0, 7))
			expect(field('To')).toBe('v1.0.0')
		})
	})
})

describe('the command', () => {
	const command = (args: string[], values: Record<string, string>) =>
		new Promise<{
			code: number
			output: string
		}>((resolve) => {
			execFile(
				process.execPath,
				[
					'--import',
					new URL('../__fixtures__/typescript-loader.mjs', import.meta.url)
						.pathname,
					new URL('../cli.ts', import.meta.url).pathname,
					...args,
				],
				{
					cwd: root,
					env: {
						PATH: process.env.PATH,
						...values,
					},
				},
				(error, stdout, stderr) =>
					resolve({
						code: error ? Number(error.code ?? 1) : 0,
						output: `${stdout}${stderr}`,
					}),
			)
		})

	it('posts in the language of the workflow and ends well, whatever Discord answers', async () => {
		discord.push({
			status: 404,
		})

		const values = environment({
			setup: [
				'Setup',
				'failure',
			],
		})
		const args = [
			'notify',
			'--event',
			'main',
			'--locale',
			'pt-BR',
		]

		expect(await command(args, values)).toEqual({
			code: 0,
			output: '::warning::the notice was not sent: Discord answered 404\n',
		})
		expect(await command(args, values)).toEqual({
			code: 0,
			output: 'sent to #pipeline: A main está quebrada\n',
		})
		expect(
			(
				await command(
					[
						'notify',
						'--event',
						'deploy',
					],
					values,
				)
			).output,
		).toContain('notify needs --event')
	})
})

describe('failedCases', () => {
	it('reads only the cases that failed, whatever their attributes hold', () => {
		expect(
			failedCases(
				'<testcase name="a &gt; b" file="x > y"><failure/></testcase><testcase name="ok"><system-out>&lt;failure</system-out></testcase>',
			),
		).toEqual([
			'a > b',
		])
		expect(failedCases('')).toEqual([])
	})
})
