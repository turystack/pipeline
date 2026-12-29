import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Fetch } from './discord.js'
import {
	commitsOf,
	EVIDENCE_DIRECTORY,
	endedJobs,
	failedScenarios,
	type Git,
	outputOf,
	sweepLeftovers,
	versionOf,
	wasBroken,
	withFailedSteps,
} from './run.js'

/** GitHub's API answering by the end of the address; a 404 for the rest. */
function github(answers: Record<string, unknown>) {
	const asked: string[] = []
	const fetch: Fetch = async (input) => {
		const url = String(input)
		const found = Object.entries(answers).find(([end]) => url.endsWith(end))

		asked.push(url)

		return found
			? Response.json(found[1])
			: new Response(null, {
					status: 404,
				})
	}

	return {
		asked,
		fetch,
	}
}

const unreachable: Fetch = () => Promise.reject(new TypeError('fetch failed'))

const RUN = {
	GITHUB_REPOSITORY: 'acme/shop',
	GITHUB_RUN_ID: '7',
}

describe('the jobs a notice waited for', () => {
	it('are none when the workflow handed nothing', () => {
		expect(endedJobs({})).toEqual([])
		expect(outputOf({}, 'previous', 'version')).toBeUndefined()
	})

	it('go by their id when the workflow gave no name, and hand over their outputs', () => {
		const environment = {
			NOTICE_NEEDS: JSON.stringify({
				previous: {
					outputs: {
						empty: '',
						sha: 'abc',
					},
					result: 'success',
				},
				setup: {
					result: 'failure',
				},
			}),
		}

		expect(endedJobs(environment)).toEqual([
			{
				name: 'previous',
				result: 'success',
			},
			{
				name: 'setup',
				result: 'failure',
			},
		])
		expect(outputOf(environment, 'previous', 'sha')).toBe('abc')
		expect(outputOf(environment, 'previous', 'empty')).toBeUndefined()
		expect(outputOf(environment, 'setup', 'sha')).toBeUndefined()
	})

	it('get the step each failed on, from every page of a long run', async () => {
		const api = github({
			'page=1': {
				jobs: Array.from(
					{
						length: 100,
					},
					(_, index) => ({
						name: `Unit Tests · ${index}`,
					}),
				),
			},
			'page=2': {
				jobs: [
					{
						name: 'E2E Tests · api',
						steps: [
							{
								conclusion: null,
								name: 'Upload',
							},
							{
								conclusion: 'failure',
								name: 'Run The Suite',
							},
						],
					},
				],
			},
		})

		expect(
			await withFailedSteps(
				[
					{
						name: 'E2E Tests · api',
						result: 'failure',
					},
					{
						name: 'Unit Tests · 0',
						result: 'success',
					},
				],
				RUN,
				api.fetch,
			),
		).toEqual([
			{
				failedStep: 'Run The Suite',
				name: 'E2E Tests · api',
				result: 'failure',
			},
			{
				failedStep: undefined,
				name: 'Unit Tests · 0',
				result: 'success',
			},
		])
		expect(api.asked[0]).toBe(
			'https://api.github.com/repos/acme/shop/actions/runs/7/attempts/1/jobs?per_page=100&page=1',
		)
	})

	it('tell what failed or ran out of time from what was stopped with the run', async () => {
		const ended = (name: string, minutes: number, conclusion: string) => ({
			completed_at: `2026-01-01T00:${minutes}:00Z`,
			name,
			started_at: '2026-01-01T00:00:00Z',
			steps: [
				{
					conclusion,
					name: 'Unit Tests',
				},
			],
		})
		const api = github({
			'page=1': {
				jobs: [
					ended('failed', 10, 'failure'),
					ended('slow', 55, 'cancelled'),
					ended('going', 10, 'cancelled'),
				],
			},
		})
		const jobs = await withFailedSteps(
			[
				'failed',
				'slow',
				'going',
			].map((name) => ({
				name,
				result: 'cancelled',
			})),
			{
				...RUN,
				NOTICE_JOB_TIMEOUTS: '{"failed":55,"slow":55,"going":55}',
			},
			api.fetch,
		)

		expect(
			jobs.map(({ failedStep, name, stopped }) => [
				name,
				failedStep,
				stopped,
			]),
		).toEqual([
			[
				'failed',
				'Unit Tests',
				undefined,
			],
			[
				'slow',
				undefined,
				undefined,
			],
			[
				'going',
				undefined,
				true,
			],
		])
	})

	it('keep no step when GitHub cannot be reached', async () => {
		expect(
			await withFailedSteps(
				[
					{
						name: 'Setup',
						result: 'failure',
					},
				],
				RUN,
				unreachable,
			),
		).toEqual([
			{
				failedStep: undefined,
				name: 'Setup',
				result: 'failure',
			},
		])
	})
})

describe('whether the branch was broken before', () => {
	it.each([
		[
			'failure',
			true,
		],
		[
			'timed_out',
			true,
		],
		[
			'success',
			false,
		],
		[
			null,
			false,
		],
	])(
		'reads the attempt before, when the run was started again (%s)',
		async (conclusion, broken) => {
			expect(
				await wasBroken(
					'main.yml',
					{
						...RUN,
						GITHUB_RUN_ATTEMPT: '2',
					},
					github({
						'/actions/runs/7/attempts/1': {
							conclusion,
						},
					}).fetch,
				),
			).toBe(broken)
		},
	)

	it('is not known, so not broken, when GitHub answers nothing', async () => {
		expect(await wasBroken('main.yml', RUN, unreachable)).toBe(false)
		expect(
			await wasBroken(
				'main.yml',
				{
					...RUN,
					GITHUB_RUN_ATTEMPT: '2',
				},
				unreachable,
			),
		).toBe(false)
	})
})

describe('what the other jobs left', () => {
	let root: string

	const leave = (path: string, content: unknown) => {
		const file = join(root, EVIDENCE_DIRECTORY, path)

		mkdirSync(dirname(file), {
			recursive: true,
		})
		writeFileSync(
			file,
			typeof content === 'string' ? content : JSON.stringify(content),
		)
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'pipeline-run-'))
	})

	afterEach(() => {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	})

	it('names each failed scenario once, whatever the suite wrote around it', async () => {
		leave(
			'api/smoke.junit.xml',
			[
				'<testcase name="signs in"/>',
				'<testcase name="pays &amp; ships"><failure/></testcase>',
				'<testcase><error/></testcase>',
			].join(''),
		)
		leave(
			'console/smoke.junit.xml',
			'<testcase name="pays &amp; ships"><error/></testcase>',
		)
		leave('console/readme.txt', 'nothing')

		expect(await failedScenarios(root)).toEqual([
			'pays & ships',
		])
	})

	it('adds up what each sweep kept, and says nothing of a stage nobody knows about', async () => {
		leave('test-sweep-dev/sweep.json', {
			error: {
				details: {
					failed_run_ids: [
						'run-1',
					],
					orphan_organizations: 2,
					orphan_users: 3,
					orphans_purged: false,
					providers: [
						{
							provider: 'stripe',
							status: 'failed',
						},
					],
					runs: [
						{
							ledger_removed: false,
							providers: [
								{
									provider: 'ses',
									status: 'failed',
								},
								{
									provider: 's3',
									status: 'purged',
								},
							],
						},
						{
							ledger_removed: true,
						},
						{
							ledger_removed: false,
						},
					],
				},
			},
		})
		leave('test-sweep-stg/sweep.json', {
			failed_run_ids: [],
			orphans_purged: false,
		})
		leave('test-sweep-prd/sweep.json', 'upstream connect error')
		leave('test-sweep-qa/sweep.json', {
			error: 'unauthorized',
		})

		expect(
			await sweepLeftovers(root, [
				'dev',
				'stg',
				'prd',
				'qa',
				'never-ran',
			]),
		).toEqual([
			{
				organizations: 2,
				providers: [
					'ses',
					'stripe',
				],
				runs: 3,
				stage: 'dev',
				users: 3,
			},
			{
				organizations: 0,
				providers: [],
				runs: 0,
				stage: 'stg',
				users: 0,
			},
		])
	})
})

describe('the version of a commit', () => {
	it('is its newest release tag, or its short sha without one', async () => {
		const tagged: Git = async () => 'v1.2.0\nv1.1.9'
		const refused: Git = () => Promise.reject(new Error('not a repository'))

		expect(await versionOf('abc1234def', '/repo', tagged)).toBe('v1.2.0')
		expect(await versionOf('abc1234def', '/repo', async () => '')).toBe(
			'abc1234',
		)
		expect(await versionOf('abc1234def', '/repo', refused)).toBe('abc1234')
	})

	it('brings the commits since the one before, and none when it is the first', async () => {
		const git: Git = async ([command]) =>
			command === 'describe' ? 'v1.1.0' : 'feat: two\nfix: one\n'
		const first: Git = () => Promise.reject(new Error('no names found'))

		expect(await commitsOf('v1.2.0', '/repo', git)).toEqual([
			'feat: two',
			'fix: one',
		])
		expect(await commitsOf('v1.0.0', '/repo', first)).toEqual([])
	})
})
