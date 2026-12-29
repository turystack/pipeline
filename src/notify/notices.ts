import type { WorkflowId } from '@turystack/infra'

import { listed, type Notice, plain } from './discord.js'
import {
	type LeftoverKind,
	NOTICE_CHANNELS,
	NOTICE_TEXTS,
	NOTICE_TONES,
	type NoticeKind,
	type NoticeLocale,
	type NoticeTexts,
	type NoticeValues,
} from './messages.js'
import type { EndedJob, SweepLeftover } from './run.js'

import { projectJobName, STAGE_NAMES, stageTitle } from '../names.js'

/** What a notice may be about: a workflow's end. */
export type NoticeEvent = WorkflowId

/** Everything a notice may say of a run. */
export type RunFacts = {
	/** Who opened the pull request, pushed, or asked for the release or the rollback. */
	author: string
	/** The first line of the pushed commit's message. */
	commit?: string
	/** The commits a version adds to the one before it. */
	commits?: readonly string[]
	/** The version a rollback left. */
	from?: string
	jobs: readonly EndedJob[]
	/** The last version before what the branch holds now. */
	latest?: string
	pullRequest?: {
		number: string
		title: string
	}
	/** The workflow's page of the Release, when the project publishes with one. */
	releaseUrl?: string
	/** The workflow's page of the Rollback, when the project has one. */
	rollbackUrl?: string
	runUrl: string
	/** The scenarios that failed in the last stage's smoke. */
	scenarios?: readonly string[]
	/** The stage a Release ends in, or a Rollback acts on. */
	stage?: string
	sweeps?: readonly SweepLeftover[]
	/** The tag of a Release; the version a Rollback goes to. */
	version?: string
	/** Whether the branch was broken before this run. */
	wasBroken?: boolean
}

const BAD_RESULTS = [
	'cancelled',
	'failure',
]

/** Whether a job ended badly: a failure, a time limit or a person who stopped it — not one stopped with its run. */
export function endedBadly(job: EndedJob): boolean {
	return BAD_RESULTS.includes(job.result) && !job.stopped
}

/** `Production Deploy · api` says `Deploy · api` under a title that names the stage. */
function withoutPrefix(name: string, prefix: string): string {
	return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

type Field = Notice['fields'][number]

/** Builds the notices of one run, in one language. */
class NoticeWriter {
	private readonly facts: RunFacts
	readonly texts: NoticeTexts

	constructor(facts: RunFacts, locale: NoticeLocale) {
		this.facts = facts
		this.texts = NOTICE_TEXTS[locale]
	}

	place(stage: string = this.facts.stage ?? 'prd'): string {
		return this.texts.place(stage)
	}

	notice<TKind extends NoticeKind>(
		kind: TKind,
		values: NoticeValues[TKind],
		fields: readonly (Field | undefined)[],
		links: Notice['links'] = [],
	): Notice {
		return {
			body: this.texts.bodies[kind]?.(values),
			channel: NOTICE_CHANNELS[kind],
			fields: fields.filter((field) => field !== undefined),
			links: [
				{
					label: this.texts.labels.run,
					url: this.facts.runUrl,
				},
				...links,
			],
			title: this.texts.titles[kind](values),
			tone: NOTICE_TONES[kind],
		}
	}

	/** One line of text somebody wrote; no field when there is none. */
	line(
		label: keyof NoticeTexts['labels'],
		value: string | undefined,
	): Field | undefined {
		return value
			? {
					name: this.texts.labels[label],
					value: plain(value),
				}
			: undefined
	}

	list(
		label: keyof NoticeTexts['labels'],
		items: readonly string[] = [],
	): Field | undefined {
		return items.length > 0
			? {
					name: this.texts.labels[label],
					value: listed(
						items.map((item) => plain(item)),
						this.texts.more,
					),
				}
			: undefined
	}

	/** A list that says `Nothing` when empty: silence would read as unknown. */
	explicitList(
		label: keyof NoticeTexts['labels'],
		items: readonly string[],
	): Field {
		return (
			this.list(label, items) ?? {
				name: this.texts.labels[label],
				value: this.texts.labels.nothing,
			}
		)
	}

	/** The jobs that ended badly, each with the step that failed. */
	failures(jobs: readonly EndedJob[]): Field | undefined {
		return this.list(
			'failedJobs',
			jobs
				.filter(endedBadly)
				.map(({ failedStep, name }) =>
					failedStep && failedStep !== name ? `${name} → ${failedStep}` : name,
				),
		)
	}

	undoLinks(): Notice['links'] {
		return this.facts.rollbackUrl
			? [
					{
						label: this.texts.labels.undo,
						url: this.facts.rollbackUrl,
					},
				]
			: []
	}

	leftover(sweep: SweepLeftover): Field | undefined {
		const kinds: LeftoverKind[] = [
			'runs',
			'organizations',
			'users',
		]

		return this.list(
			'left',
			kinds
				.filter((kind) => sweep[kind] > 0)
				.map((kind) => this.texts.left(kind, sweep[kind])),
		)
	}
}

function pullRequestNotices(facts: RunFacts, writer: NoticeWriter): Notice[] {
	return facts.jobs.some(endedBadly)
		? [
				writer.notice(
					'pullRequestFailed',
					{
						number: facts.pullRequest?.number ?? '',
					},
					[
						writer.line('pullRequest', facts.pullRequest?.title),
						writer.failures(facts.jobs),
						writer.line('author', facts.author),
					],
				),
			]
		: []
}

function mainNotices(facts: RunFacts, writer: NoticeWriter): Notice[] {
	const fields = [
		writer.line('commit', facts.commit),
		writer.failures(facts.jobs),
		writer.line('author', facts.author),
	]

	if (facts.jobs.some(endedBadly)) {
		return [
			writer.notice('mainFailed', {}, fields),
		]
	}

	// Somebody stopped it: the branch neither passed nor failed.
	if (facts.jobs.some(({ stopped }) => stopped)) {
		return []
	}

	return [
		...(facts.wasBroken
			? [
					writer.notice('mainRecovered', {}, fields),
				]
			: []),
		...(facts.releaseUrl
			? [
					writer.notice(
						'mainReady',
						{},
						[
							writer.line('commit', facts.commit),
							writer.line('latest', facts.latest),
							writer.list('commits', facts.commits),
							writer.line('author', facts.author),
						],
						[
							{
								label: writer.texts.labels.release,
								url: facts.releaseUrl,
							},
						],
					),
				]
			: []),
	]
}

/** The jobs of a stage that put something in it: all but its smoke and its record. */
function pieceJobs(jobs: readonly EndedJob[], prefix: string): EndedJob[] {
	return jobs.filter(
		({ name }) =>
			name.startsWith(prefix) &&
			!name.startsWith(`${prefix}${STAGE_NAMES.e2eSmoke}`) &&
			name !== `${prefix}Record Deployment`,
	)
}

function releaseNotices(facts: RunFacts, writer: NoticeWriter): Notice[] {
	const version = facts.version ?? ''
	const prefix = `${stageTitle(facts.stage ?? 'prd')} `
	const pieces = pieceJobs(facts.jobs, prefix)
	const said = (jobs: readonly EndedJob[]) =>
		jobs.map(({ name }) => withoutPrefix(name, prefix))
	const entered = pieces.filter(({ result }) => result === 'success')
	const missing = pieces.filter(({ result }) => result !== 'success')
	const bad = facts.jobs.filter(endedBadly)
	const smokeFailed = bad.some(({ name }) =>
		name.startsWith(`${prefix}${STAGE_NAMES.e2eSmoke}`),
	)
	const author = writer.line('requestedBy', facts.author)
	const values = {
		place: writer.place(),
		version,
	}

	if (bad.length === 0 && missing.length === 0) {
		return [
			writer.notice('released', values, [
				writer.list('published', said(entered)),
				writer.list('commits', facts.commits),
				author,
			]),
		]
	}

	if (smokeFailed && missing.length === 0) {
		return [
			writer.notice(
				'productionUnhealthy',
				values,
				[
					writer.list('scenarios', facts.scenarios),
					writer.failures(facts.jobs),
					author,
				],
				writer.undoLinks(),
			),
		]
	}

	const fields = [
		writer.failures(facts.jobs),
		writer.explicitList('entered', said(entered)),
		writer.explicitList('missing', said(missing)),
		author,
	]

	return [
		entered.length > 0
			? writer.notice('releasePartial', values, fields, writer.undoLinks())
			: writer.notice('releaseFailed', values, fields),
	]
}

function rollbackNotices(facts: RunFacts, writer: NoticeWriter): Notice[] {
	const prefix = projectJobName('rollback', '')
	const pieces = facts.jobs.filter(({ name }) => name.startsWith(prefix))
	const said = (jobs: readonly EndedJob[]) =>
		jobs.map(({ name }) => withoutPrefix(name, prefix))
	const versions = [
		writer.line('from', facts.from),
		writer.line('to', facts.version),
	]
	const author = writer.line('requestedBy', facts.author)
	const place = writer.place()

	if (facts.jobs.some(({ result }) => result !== 'success')) {
		return [
			writer.notice(
				'rollbackFailed',
				{
					place,
				},
				[
					writer.failures(facts.jobs),
					...versions,
					writer.explicitList(
						'entered',
						said(pieces.filter(({ result }) => result === 'success')),
					),
					writer.explicitList(
						'missing',
						said(pieces.filter(({ result }) => result !== 'success')),
					),
					author,
				],
			),
		]
	}

	return [
		writer.notice(
			'rolledBack',
			{
				place,
				version: facts.version ?? '',
			},
			[
				...versions,
				author,
			],
		),
	]
}

function nightlyNotices(facts: RunFacts, writer: NoticeWriter): Notice[] {
	const sweeps = facts.sweeps ?? []
	const swept = sweeps.map(({ stage }) => projectJobName('testSweeper', stage))
	// A sweeper that answered its report has a message of its own.
	const others = facts.jobs.filter(({ name }) => !swept.includes(name))

	return [
		...(others.some(endedBadly)
			? [
					writer.notice('nightlyFailed', {}, [
						writer.failures(others),
					]),
				]
			: []),
		...sweeps.map((sweep) =>
			writer.notice(
				'sweepIncomplete',
				{
					place: writer.place(sweep.stage),
				},
				[
					writer.leftover(sweep),
					writer.list('providers', sweep.providers),
				],
			),
		),
	]
}

/**
 * What a run has to say, which is often nothing: a pull request or a Nightly
 * that passed posts no message, and neither does a push to a branch that was
 * already well in a project that publishes nothing by hand.
 */
export function noticesOf(
	event: NoticeEvent,
	facts: RunFacts,
	locale: NoticeLocale,
): Notice[] {
	const writer = new NoticeWriter(facts, locale)

	switch (event) {
		case 'main':
			return mainNotices(facts, writer)
		case 'nightly':
			return nightlyNotices(facts, writer)
		case 'pull-request':
			return pullRequestNotices(facts, writer)
		case 'release':
			return releaseNotices(facts, writer)
		case 'rollback':
			return rollbackNotices(facts, writer)
	}
}
