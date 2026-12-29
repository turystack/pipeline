import { declaredStages, type Stage } from '@turystack/infra'

import { deployJobs } from './deploy.js'
import { nativeReleaseJob } from './native.js'
import { NOTIFY_JOB, notifyJob } from './notify.js'
import {
	RELEASE_SHA,
	RELEASE_VERSION,
	RESOLVE_VERSION_JOB,
	resolveVersionJob,
} from './resolve-version.js'
import {
	ACTIONS,
	GUARDED_DEPLOY_PERMISSIONS,
	refuseWhileRunning,
} from './steps.js'

import {
	isWorkflowEnabled,
	nativeApps,
	type PipelineDeclaration,
} from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { stageTitle } from '../names.js'
import { spaced, type YamlMap } from '../yaml.js'

/**
 * The Release's workflow group: one Release at a time. A Rollback holds its
 * own (`deploy-<stage>`); each refuses to deploy while the other runs
 * (`refuseWhileRunning`, in every deploy job), and Pulumi's stack lock fails
 * a second `up` too.
 */
export const RELEASE_GROUP = 'release'

/**
 * A Rollback that is queued, waiting or running: the Release refuses to
 * deploy over it, whichever Release job is (re-)run.
 */
const ROLLBACK_STATUSES = [
	'queued',
	'requested',
	'pending',
	'waiting',
	'in_progress',
]

/** Every job of the Release that deploys a stage starts with this guard. */
function guardDeploys(jobs: YamlMap, stages: readonly Stage[]): void {
	for (const entry of Object.values(jobs)) {
		const deploy = entry as {
			environment?: string
			permissions?: unknown
			steps: YamlMap[]
		}

		if (!deploy.environment || !stages.includes(deploy.environment)) {
			continue
		}

		deploy.permissions = GUARDED_DEPLOY_PERMISSIONS
		deploy.steps = [
			refuseWhileRunning({
				file: 'rollback.yml',
				hint: 'let the Rollback finish, then re-run the failed jobs of this Release',
				name: 'Refuse While Rollback Runs',
				statuses: ROLLBACK_STATUSES,
			}),
			...deploy.steps,
		]
	}
}

/**
 * Every job after Resolve Version works on the commit it found, never on the
 * run's own, which is the base branch's: each waits for it by name — GitHub
 * gives a job the outputs of what it needs directly, and of nothing else —
 * and checks that commit out.
 */
function onResolvedVersion(jobs: YamlMap): void {
	for (const [id, entry] of Object.entries(jobs)) {
		if (id === RESOLVE_VERSION_JOB) {
			continue
		}

		const released = entry as {
			needs?: string[]
			steps: YamlMap[]
		}

		released.needs = [
			...new Set([
				RESOLVE_VERSION_JOB,
				...(released.needs ?? []),
			]),
		]
		released.steps = released.steps.map((step) =>
			step.uses === ACTIONS.checkout
				? {
						...step,
						with: {
							...(step.with as YamlMap | undefined),
							ref: RELEASE_SHA,
						},
					}
				: step,
		)
	}
}

/**
 * `.github/workflows/release.yml`: by hand, with a version. `Resolve
 * Version` turns it into a commit Main passed on, and tags it when the
 * version is new. That commit's artifacts — built once by Main — go through
 * every declared stage between `dev` and `prd`, one after the other and each
 * with its smoke: the project's own in the order it wrote them, then `stg`.
 * With every smoke passed they go to `prd`: whoever pressed the button
 * decided it, and nothing else is asked. Nothing of the web is compiled. A
 * native app is the exception: its binary carries the stage's config, so the
 * version's commit is built for `stg` beside the staging deploy (stored, and
 * production waits for it) and for `prd`, which goes to the stores' review.
 *
 * Only the declared stages: without `prd` it ends at the last stage's
 * smoke. With only `dev`, no Release is rendered (`renderWorkflows`).
 */
export function renderRelease(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): YamlMap {
	const stages = declaredStages(infra)
	const before = stages.filter((stage) => stage !== 'dev' && stage !== 'prd')
	// A native binary carries its stage's config: each stage builds its own
	// from the version's commit, the staging one beside the staging deploy.
	const native = nativeApps(declaration)
	const jobs: YamlMap = spaced({
		[RESOLVE_VERSION_JOB]: resolveVersionJob(declaration),
	})
	let finished: string[] = []

	for (const stage of before) {
		const deploy = deployJobs({
			declaration,
			idPrefix: `${stageTitle(stage).toLowerCase()}-`,
			infra,
			needs: finished,
			prefix: `${stageTitle(stage)} `,
			sha: RELEASE_SHA,
			stage,
		})

		Object.assign(jobs, deploy.jobs)
		finished = deploy.finished
	}

	for (const app of stages.includes('stg') ? native : []) {
		jobs[`staging-app-build-${app.id}`] = nativeReleaseJob({
			app,
			declaration,
			infra,
			needs: [],
			prefix: `${stageTitle('stg')} `,
			stage: 'stg',
		})
		finished = [
			...finished,
			`staging-app-build-${app.id}`,
		]
	}

	if (stages.includes('prd')) {
		const production = deployJobs({
			declaration,
			idPrefix: 'production-',
			infra,
			needs: finished,
			prefix: `${stageTitle('prd')} `,
			sha: RELEASE_SHA,
			stage: 'prd',
		})

		Object.assign(jobs, production.jobs)

		for (const app of native) {
			jobs[`production-app-build-${app.id}`] = nativeReleaseJob({
				app,
				declaration,
				infra,
				needs: finished,
				prefix: `${stageTitle('prd')} `,
				stage: 'prd',
			})
		}
	}

	// The guard asks GitHub for the runs of rollback.yml, which must exist.
	if (isWorkflowEnabled(declaration, 'rollback')) {
		guardDeploys(jobs, stages)
	}

	const last = stages.at(-1) ?? 'prd'

	jobs[NOTIFY_JOB] = notifyJob({
		declaration,
		env: {
			NOTICE_AUTHOR: '${{ github.actor }}',
			NOTICE_HAS_ROLLBACK: String(isWorkflowEnabled(declaration, 'rollback')),
			NOTICE_VERSION: RELEASE_VERSION,
			STAGE: last,
		},
		event: 'release',
		evidence: `e2e-smoke-${last}-*`,
		history: true,
		// Even when a person stopped it: part of the version may be in. A
		// version refused is told to who typed it, in the run, and to no channel.
		if: `always() && needs.${RESOLVE_VERSION_JOB}.result == 'success'`,
		jobs,
	})

	onResolvedVersion(jobs)

	return spaced({
		concurrency: {
			'cancel-in-progress': false,
			group: RELEASE_GROUP,
		},
		jobs,
		name: 'Release',
		on: {
			workflow_dispatch: {
				inputs: {
					version: {
						description:
							'The version to publish, like v1.4.0: a new one, or one that exists',
						required: true,
						type: 'string',
					},
				},
			},
		},
		permissions: {
			contents: 'read',
		},
		'run-name': 'Release ${{ inputs.version }}',
	})
}
