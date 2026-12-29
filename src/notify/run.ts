import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { Fetch } from './discord.js'

const exec = promisify(execFile)

type Environment = Record<string, string | undefined>

/** One job of the run, as the notice job saw it end. */
export type EndedJob = {
	/** The step that failed, when GitHub told. */
	failedStep?: string
	name: string
	result: string
	/** Whether it was only stopped with the run: nothing of its own failed. */
	stopped?: boolean
}

type JobAnswer = {
	completed_at?: string | null
	name: string
	started_at?: string | null
	steps?: {
		conclusion: string | null
		name: string
	}[]
}

/** Where the notice job downloads what the other jobs left: suite reports, sweep reports. */
export const EVIDENCE_DIRECTORY = 'notice-evidence'

/** How long one call to GitHub may take. */
const TIMEOUT_MILLISECONDS = 10_000
const PAGE_SIZE = 100

/**
 * The jobs the notice job waited for: their results from `NOTICE_NEEDS`
 * (`toJSON(needs)`) and their names from `NOTICE_JOB_NAMES`, both written in the
 * workflow — so a notice leaves even when GitHub's API answers nothing.
 */
export function endedJobs(environment: Environment): EndedJob[] {
	const needs = JSON.parse(environment.NOTICE_NEEDS || '{}') as Record<
		string,
		{
			result: string
		}
	>
	const names = JSON.parse(environment.NOTICE_JOB_NAMES || '{}') as Record<
		string,
		string
	>

	return Object.entries(needs).map(([id, { result }]) => ({
		name: names[id] ?? id,
		result,
	}))
}

/** An output of a job the notice job waited for. */
export function outputOf(
	environment: Environment,
	job: string,
	name: string,
): string | undefined {
	const needs = JSON.parse(environment.NOTICE_NEEDS || '{}') as Record<
		string,
		{
			outputs?: Record<string, string>
		}
	>

	return needs[job]?.outputs?.[name] || undefined
}

/**
 * Reads GitHub's API with the job's own token. What it adds is a detail — a
 * step's name, whether the run before failed — so anything wrong reads as
 * "not known", and the notice goes without it.
 */
async function github<TBody>(
	path: string,
	environment: Environment,
	fetch: Fetch,
): Promise<TBody | undefined> {
	const base = `${environment.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${environment.GITHUB_REPOSITORY}`

	try {
		const response = await fetch(`${base}${path}`, {
			headers: {
				accept: 'application/vnd.github+json',
				authorization: `Bearer ${environment.GH_TOKEN ?? ''}`,
			},
			signal: AbortSignal.timeout(TIMEOUT_MILLISECONDS),
		})

		return response.ok ? ((await response.json()) as TBody) : undefined
	} catch {
		return undefined
	}
}

/** Every job of one attempt of a run, as GitHub tells; none when it does not answer. */
async function jobsOf(
	run: string | undefined,
	attempt: number | string,
	environment: Environment,
	fetch: Fetch,
): Promise<JobAnswer[]> {
	const jobs: JobAnswer[] = []

	for (let page = 1; ; page++) {
		const answer = await github<{
			jobs: JobAnswer[]
		}>(
			`/actions/runs/${run}/attempts/${attempt}/jobs?per_page=${PAGE_SIZE}&page=${page}`,
			environment,
			fetch,
		)

		jobs.push(...(answer?.jobs ?? []))

		if ((answer?.jobs.length ?? 0) < PAGE_SIZE) {
			return jobs
		}
	}
}

function failedStepOf(job: JobAnswer | undefined): string | undefined {
	return job?.steps?.find((step) => step.conclusion === 'failure')?.name
}

/** Whether a job used its whole limit: GitHub says `cancelled` of it too. */
function ranOutOfTime(job: JobAnswer, limit: number | undefined): boolean {
	const spent =
		Date.parse(job.completed_at ?? '') - Date.parse(job.started_at ?? '')

	return limit !== undefined && spent >= limit * 60_000
}

/**
 * The jobs with the step each one failed on, and which were only stopped:
 * the first check that fails cancels the run, and so does a person, and
 * neither says anything of the jobs that were still going.
 */
export async function withFailedSteps(
	jobs: readonly EndedJob[],
	environment: Environment,
	fetch: Fetch,
): Promise<EndedJob[]> {
	const limits = JSON.parse(environment.NOTICE_JOB_TIMEOUTS || '{}') as Record<
		string,
		number
	>
	const answers = new Map(
		(
			await jobsOf(
				environment.GITHUB_RUN_ID,
				environment.GITHUB_RUN_ATTEMPT ?? 1,
				environment,
				fetch,
			)
		).map((answer) => [
			answer.name,
			answer,
		]),
	)

	return jobs.map((job) => {
		const answer = answers.get(job.name)
		const failedStep = failedStepOf(answer)
		const stopped =
			job.result === 'cancelled' &&
			answer !== undefined &&
			failedStep === undefined &&
			!ranOutOfTime(answer, limits[job.name])

		return {
			...job,
			failedStep,
			...(stopped && {
				stopped,
			}),
		}
	})
}

/** The conclusions that say the branch was broken; a cancelled run says it only with a failed step in it. */
const FAILED_RUNS = [
	'failure',
	'startup_failure',
	'timed_out',
]

/** Whether one attempt of a run ended broken; nothing when it does not say. */
async function endedBroken(
	run: {
		attempt: number
		conclusion: string | null
		id: number | string | undefined
	},
	environment: Environment,
	fetch: Fetch,
): Promise<boolean | undefined> {
	if (run.conclusion === 'cancelled') {
		const jobs = await jobsOf(String(run.id), run.attempt, environment, fetch)

		return jobs.some(failedStepOf) || undefined
	}

	return FAILED_RUNS.includes(run.conclusion ?? '')
}

/**
 * Whether the branch was broken before this run: the attempt before this
 * one failed, or the last run of this workflow on the branch that ended in
 * a success or a failure did.
 */
export async function wasBroken(
	workflow: string,
	environment: Environment,
	fetch: Fetch,
): Promise<boolean> {
	const attempt = Number(environment.GITHUB_RUN_ATTEMPT ?? 1)

	if (attempt > 1) {
		const before = await github<{
			conclusion: string | null
		}>(
			`/actions/runs/${environment.GITHUB_RUN_ID}/attempts/${attempt - 1}`,
			environment,
			fetch,
		)

		return (
			(await endedBroken(
				{
					attempt: attempt - 1,
					conclusion: before?.conclusion ?? null,
					id: environment.GITHUB_RUN_ID,
				},
				environment,
				fetch,
			)) ?? false
		)
	}

	const answer = await github<{
		workflow_runs: {
			conclusion: string | null
			id: number
			run_attempt?: number
			run_number: number
		}[]
	}>(
		`/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(environment.GITHUB_REF_NAME ?? '')}&status=completed&per_page=50`,
		environment,
		fetch,
	)
	const before = (answer?.workflow_runs ?? [])
		.filter(
			(run) =>
				run.run_number < Number(environment.GITHUB_RUN_NUMBER) &&
				[
					'cancelled',
					'success',
					...FAILED_RUNS,
				].includes(run.conclusion ?? ''),
		)
		.sort((left, right) => right.run_number - left.run_number)

	for (const run of before) {
		const broken = await endedBroken(
			{
				attempt: run.run_attempt ?? 1,
				conclusion: run.conclusion,
				id: run.id,
			},
			environment,
			fetch,
		)

		if (broken !== undefined) {
			return broken
		}
	}

	return false
}

const ENTITIES: Record<string, string> = {
	'&amp;': '&',
	'&apos;': "'",
	'&gt;': '>',
	'&lt;': '<',
	'&quot;': '"',
}

/** The cases a JUnit report says failed, by name, each once. */
export function failedCases(junit: string): string[] {
	const names = junit
		.split(/<testcase\b/)
		.slice(1)
		.flatMap((entry) => {
			const [tag = ''] = /^[^>]*(?:"[^"]*"[^>]*)*>/.exec(entry) ?? []
			const name = /\sname="([^"]*)"/.exec(tag)?.[1]
			const failed =
				!tag.endsWith('/>') &&
				/<(?:failure|error)\b/.test(entry.split('</testcase>')[0] ?? '')

			return failed && name
				? [
						name.replace(
							/&(?:amp|apos|gt|lt|quot);/g,
							(entity) => ENTITIES[entity] ?? entity,
						),
					]
				: []
		})

	return [
		...new Set(names),
	]
}

/** The files under a folder whose names pass, with their text; none when it is not there. */
async function filesUnder(
	directory: string,
	matches: (path: string) => boolean,
): Promise<
	{
		path: string
		text: string
	}[]
> {
	const paths = await readdir(directory, {
		recursive: true,
	}).catch(() => [])

	return Promise.all(
		paths
			.filter(matches)
			.sort()
			.map(async (path) => ({
				path,
				text: await readFile(join(directory, path), 'utf8'),
			})),
	)
}

/** The scenarios that failed, in the suite reports the notice job downloaded. */
export async function failedScenarios(root: string): Promise<string[]> {
	const reports = await filesUnder(join(root, EVIDENCE_DIRECTORY), (path) =>
		path.endsWith('.xml'),
	)

	return [
		...new Set(reports.flatMap(({ text }) => failedCases(text))),
	]
}

/** What a stage's Test Sweeper left behind. */
export type SweepLeftover = {
	organizations: number
	/** The outside services that kept something. */
	providers: string[]
	runs: number
	stage: string
	users: number
}

/** The file a Test Sweeper keeps the API's answer in, inside its artifact. */
export const SWEEP_REPORT = 'sweep.json'

/** The artifact that holds it: `test-sweep-prd`. */
export function sweepArtifact(stage: string): string {
	return `test-sweep-${stage}`
}

type SweepReport = {
	failed_run_ids: string[]
	orphan_organizations?: number
	orphan_users?: number
	orphans_purged?: boolean
	providers?: SweepProvider[]
	runs?: {
		ledger_removed: boolean
		providers?: SweepProvider[]
	}[]
}

type SweepProvider = {
	provider: string
	status: string
}

/** The sweep's report wherever the error body holds it. */
function sweepReportOf(value: unknown): SweepReport | undefined {
	if (typeof value !== 'object' || value === null) {
		return undefined
	}

	if ('failed_run_ids' in value) {
		return value as SweepReport
	}

	return Object.values(value)
		.map(sweepReportOf)
		.find((report) => report !== undefined)
}

function leftoverOf(stage: string, report: SweepReport): SweepLeftover {
	const kept = (report.runs ?? []).filter((run) => !run.ledger_removed)
	const orphans = report.orphans_purged === false
	const providers = [
		...(report.providers ?? []),
		...kept.flatMap((run) => run.providers ?? []),
	]
		.filter(({ status }) => status === 'failed')
		.map(({ provider }) => provider)

	return {
		organizations: orphans ? (report.orphan_organizations ?? 0) : 0,
		providers: [
			...new Set(providers),
		].sort(),
		runs: report.failed_run_ids.length + kept.length,
		stage,
		users: orphans ? (report.orphan_users ?? 0) : 0,
	}
}

/**
 * What each Test Sweeper that failed says is left, by stage. One that failed
 * before the API answered its report — no credentials, the API down — is not
 * here: nobody knows what is left there.
 */
export async function sweepLeftovers(
	root: string,
	stages: readonly string[],
): Promise<SweepLeftover[]> {
	const leftovers = await Promise.all(
		stages.map(async (stage) => {
			const [file] = await filesUnder(
				join(root, EVIDENCE_DIRECTORY, sweepArtifact(stage)),
				(path) => path.endsWith(SWEEP_REPORT),
			)

			try {
				const report = sweepReportOf(JSON.parse(file?.text ?? 'null'))

				return report
					? [
							leftoverOf(stage, report),
						]
					: []
			} catch {
				return []
			}
		}),
	)

	return leftovers.flat()
}

export type Git = (args: string[], cwd: string) => Promise<string>

const runGit: Git = async (args, cwd) => {
	const { stdout } = await exec('git', args, {
		cwd,
	})

	return stdout.trim()
}

/** The release tag of a commit, or its short sha when it has none. */
export async function versionOf(
	sha: string,
	root: string,
	git: Git = runGit,
): Promise<string> {
	const tags = await git(
		[
			'tag',
			'--points-at',
			sha,
			'--list',
			'v*',
			'--sort=-creatordate',
		],
		root,
	).catch(() => '')

	return tags.split('\n')[0] || sha.slice(0, 7)
}

/** The last version up to a commit, itself included. */
function lastVersion(ref: string, root: string, git: Git): Promise<string> {
	return git(
		[
			'describe',
			'--tags',
			'--abbrev=0',
			'--match',
			'v*',
			ref,
		],
		root,
	)
}

/** The subjects of the commits between two refs, newest first. */
async function subjectsOf(
	from: string,
	to: string,
	root: string,
	git: Git,
): Promise<string[]> {
	const subjects = await git(
		[
			'log',
			'--no-merges',
			'--format=%s',
			`${from}..${to}`,
		],
		root,
	)

	return subjects.split('\n').filter(Boolean)
}

/** The subjects of the commits a version adds to the one before it, newest first. */
export async function commitsOf(
	version: string,
	root: string,
	git: Git = runGit,
): Promise<string[]> {
	try {
		const before = await lastVersion(`${version}^`, root, git)

		return await subjectsOf(before, version, root, git)
	} catch {
		// The first version has none before it.
		return []
	}
}

/** The last version published, and what a commit adds to it; nothing before the first. */
export async function sinceLastVersion(
	sha: string,
	root: string,
	git: Git = runGit,
): Promise<{
	commits?: string[]
	latest?: string
}> {
	try {
		const latest = await lastVersion(sha, root, git)

		return {
			commits: await subjectsOf(latest, sha, root, git),
			latest,
		}
	} catch {
		return {}
	}
}
