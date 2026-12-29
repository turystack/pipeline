import { WORKFLOW_FILES } from '@turystack/infra'

import { type Fetch, type Send, sendNotice } from './discord.js'
import type { NoticeChannel, NoticeLocale } from './messages.js'
import {
	endedBadly,
	type NoticeEvent,
	noticesOf,
	type RunFacts,
} from './notices.js'
import {
	commitsOf,
	endedJobs,
	failedScenarios,
	type Git,
	outputOf,
	sinceLastVersion,
	sweepLeftovers,
	versionOf,
	wasBroken,
	withFailedSteps,
} from './run.js'

import { projectJobName } from '../names.js'

/** The GitHub secret with the address of each channel. */
export const WEBHOOK_SECRETS: Record<NoticeChannel, string> = {
	deploys: 'DISCORD_WEBHOOK_DEPLOYS',
	pipeline: 'DISCORD_WEBHOOK_PIPELINE',
	production: 'DISCORD_WEBHOOK_PRODUCTION',
}

/** The channels an event may post to: its job gets the address of no other. */
export const EVENT_CHANNELS: Record<NoticeEvent, readonly NoticeChannel[]> = {
	main: [
		'deploys',
		'pipeline',
	],
	nightly: [
		'pipeline',
	],
	'pull-request': [
		'pipeline',
	],
	release: [
		'deploys',
		'production',
	],
	rollback: [
		'deploys',
		'production',
	],
}

/** The events a notice job names on its command line. */
export const NOTICE_EVENTS: readonly NoticeEvent[] = [
	'main',
	'nightly',
	'pull-request',
	'release',
	'rollback',
]

/** The events whose run the first failure cancels. */
export const STOPPABLE_EVENTS: readonly NoticeEvent[] = [
	'main',
	'pull-request',
]

export type NotifyOptions = Send & {
	environment: Record<string, string | undefined>
	event: NoticeEvent
	git?: Git
	locale: NoticeLocale
	log: (line: string) => void
	root: string
}

/** Reads what the event's notices say, and nothing the others would. */
async function factsOf(options: NotifyOptions): Promise<RunFacts> {
	const { environment, event, git, root } = options
	const fetch: Fetch = options.fetch ?? globalThis.fetch
	const repository = `${environment.GITHUB_SERVER_URL ?? 'https://github.com'}/${environment.GITHUB_REPOSITORY}`
	const ended = endedJobs(environment)
	const detailed = ended.some(endedBadly)
		? await withFailedSteps(ended, environment, fetch)
		: ended
	// Only a check is stopped with its run: a Release or a Rollback cut
	// halfway left something out, and says so.
	const jobs = STOPPABLE_EVENTS.includes(event)
		? detailed
		: detailed.map((job) => ({
				...job,
				stopped: undefined,
			}))
	const facts: RunFacts = {
		author: environment.NOTICE_AUTHOR ?? '',
		jobs,
		runUrl: `${repository}/actions/runs/${environment.GITHUB_RUN_ID}`,
		stage: environment.STAGE || undefined,
	}

	switch (event) {
		case 'pull-request':
			return {
				...facts,
				pullRequest: {
					number: environment.NOTICE_PULL_REQUEST_NUMBER ?? '',
					title: environment.NOTICE_PULL_REQUEST_TITLE ?? '',
				},
			}
		case 'main': {
			const passed = jobs.every((job) => !endedBadly(job) && !job.stopped)
			const sha = environment.GITHUB_SHA ?? ''
			const ready = passed && environment.NOTICE_HAS_RELEASE === 'true'

			return {
				...facts,
				...(ready
					? {
							...(await sinceLastVersion(sha, root, git)),
							releaseUrl: `${repository}/actions/workflows/${WORKFLOW_FILES.release}`,
						}
					: {}),
				commit: [
					sha.slice(0, 7),
					environment.NOTICE_COMMIT_MESSAGE?.split('\n')[0],
				]
					.filter(Boolean)
					.join(' '),
				wasBroken:
					passed && (await wasBroken(WORKFLOW_FILES.main, environment, fetch)),
			}
		}
		case 'nightly':
			return {
				...facts,
				sweeps: await sweepLeftovers(
					root,
					jobs
						.filter(endedBadly)
						.map(({ name }) => name)
						.filter((name) =>
							name.startsWith(projectJobName('testSweeper', '')),
						)
						.map((name) =>
							name.slice(projectJobName('testSweeper', '').length),
						),
				),
			}
		case 'rollback': {
			const to = outputOf(environment, 'resolve-artifact', 'sha')
			const from = outputOf(environment, 'resolve-artifact', 'current')

			return {
				...facts,
				from: from && (await versionOf(from, root, git)),
				version: to && (await versionOf(to, root, git)),
			}
		}
		case 'release': {
			const version = environment.NOTICE_VERSION ?? ''

			return {
				...facts,
				commits: await commitsOf(version, root, git),
				rollbackUrl:
					environment.NOTICE_HAS_ROLLBACK === 'true'
						? `${repository}/actions/workflows/${WORKFLOW_FILES.rollback}`
						: undefined,
				scenarios: await failedScenarios(root),
				version,
			}
		}
	}
}

/**
 * `turystack-pipeline notify`: the last step of a run. It posts what the run
 * has to say, each notice to its channel, and never fails it — a project
 * without a channel's secret, Discord
 * down, a report nobody can read: each is a line in the log and nothing
 * more, and no line holds the address.
 */
export async function notify(options: NotifyOptions): Promise<void> {
	const webhookOf = (channel: NoticeChannel) =>
		options.environment[WEBHOOK_SECRETS[channel]]?.trim()
	const missing = (channel: NoticeChannel) =>
		`${WEBHOOK_SECRETS[channel]} is not a secret of this repository: nothing was sent to #${channel}`
	const channels = EVENT_CHANNELS[options.event]

	if (!channels.some(webhookOf)) {
		for (const channel of channels) {
			options.log(missing(channel))
		}

		return
	}

	try {
		const notices = noticesOf(
			options.event,
			await factsOf(options),
			options.locale,
		)

		if (notices.length === 0) {
			options.log('nothing to tell')
		}

		// One at a time: Discord shows them in this order.
		for (const notice of notices) {
			const webhook = webhookOf(notice.channel)

			if (!webhook) {
				options.log(missing(notice.channel))
				continue
			}

			const problem = await sendNotice(webhook, notice, options)

			options.log(
				problem
					? `::warning::the notice was not sent: ${problem}`
					: `sent to #${notice.channel}: ${notice.title}`,
			)
		}
	} catch (error) {
		options.log(
			`::warning::the notice was not sent (${error instanceof Error ? error.name : 'unknown error'})`,
		)
	}
}
