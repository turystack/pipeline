import { ACTIONS, job, setupSteps } from './steps.js'

import { notificationLocale, type PipelineDeclaration } from '../declaration.js'
import { STAGE_NAMES } from '../names.js'
import type { NoticeEvent } from '../notify/notices.js'
import {
	EVENT_CHANNELS,
	STOPPABLE_EVENTS,
	WEBHOOK_SECRETS,
} from '../notify/notify.js'
import { EVIDENCE_DIRECTORY } from '../notify/run.js'
import type { YamlMap } from '../yaml.js'

/** The id of the job that ends every workflow. */
export const NOTIFY_JOB = 'notify-discord'

/** A job this one waited for failed, or ran out of time. */
export const ANY_FAILED =
	"(contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))"

/** A pull request from a fork gets no secret: it has nothing to post with. */
export const SAME_REPOSITORY =
	'github.event.pull_request.head.repo.full_name == github.repository'

/**
 * The first steps of a notice job. The install is the root's alone and does
 * not insist on the lockfile: a lockfile out of date is one of the failures
 * it has to tell. No script of a dependency runs.
 */
function noticeSetup(
	declaration: PipelineDeclaration,
	history: boolean,
): YamlMap[] {
	return setupSteps(declaration, {
		history,
	}).map((step) =>
		step.name === 'Install Dependencies'
			? {
					...step,
					run: 'pnpm install --no-frozen-lockfile --ignore-scripts --filter "{.}"',
				}
			: step,
	)
}

/**
 * A job that posts to Discord with `turystack-pipeline notify`. Each
 * channel's address is a repository secret, so a notice leaves even when what failed is
 * the way into AWS; whatever somebody else wrote reaches the command as a
 * variable, never inside the script. It never fails the run.
 */
function noticeJob(options: {
	declaration: PipelineDeclaration
	/** The artifacts of other jobs a notice quotes, as a pattern. */
	evidence?: string
	env: YamlMap
	event: NoticeEvent
	/** Whether it reads commits and tags. */
	history?: boolean
	if?: string
	name: string
	needs: string[]
}): YamlMap {
	const { declaration, evidence } = options

	return job({
		'continue-on-error': true,
		if: options.if,
		name: options.name,
		needs: options.needs,
		permissions: {
			actions: 'read',
			contents: 'read',
		},
		steps: [
			...noticeSetup(declaration, options.history ?? false),
			...(evidence
				? [
						{
							'continue-on-error': true,
							name: 'Download Reports',
							uses: ACTIONS.downloadArtifact,
							with: {
								path: EVIDENCE_DIRECTORY,
								pattern: evidence,
							},
						},
					]
				: []),
			{
				env: {
					...Object.fromEntries(
						EVENT_CHANNELS[options.event].map((channel) => [
							WEBHOOK_SECRETS[channel],
							`\${{ secrets.${WEBHOOK_SECRETS[channel]} }}`,
						]),
					),
					GH_TOKEN: '${{ github.token }}',
					...options.env,
				},
				name: 'Notify Discord',
				run: `pnpm exec turystack-pipeline notify --event ${options.event} --locale ${notificationLocale(declaration)}`,
			},
		],
	})
}

/**
 * `Notify Discord`: the last job of a workflow, after every other one. It
 * gets their results from GitHub and their names from here.
 */
export function notifyJob(options: {
	declaration: PipelineDeclaration
	env?: YamlMap
	event: NoticeEvent
	evidence?: string
	history?: boolean
	if: string
	jobs: YamlMap
	/** The jobs that only repeat another's result. */
	without?: readonly string[]
}): YamlMap {
	const waited = Object.entries(options.jobs).filter(
		([id]) => !options.without?.includes(id),
	)

	return noticeJob({
		...options,
		env: {
			NOTICE_JOB_NAMES: JSON.stringify(
				Object.fromEntries(
					waited.map(([id, entry]) => [
						id,
						(entry as YamlMap).name,
					]),
				),
			),
			// How long each may run: GitHub calls a job out of time `cancelled`,
			// as it does the ones the first failure stopped.
			...(STOPPABLE_EVENTS.includes(options.event) && {
				NOTICE_JOB_TIMEOUTS: JSON.stringify(
					Object.fromEntries(
						waited.map(([, entry]) => [
							(entry as YamlMap).name,
							(entry as YamlMap)['timeout-minutes'],
						]),
					),
				),
			}),
			NOTICE_NEEDS: '${{ toJSON(needs) }}',
			...options.env,
		},
		if: `\${{ ${options.if} }}`,
		name: STAGE_NAMES.notifyDiscord,
		needs: waited.map(([id]) => id),
	})
}
