import {
	APPROVAL_ENVIRONMENT,
	declaredStages,
	RELEASE_TAG_PATTERN,
	type Stage,
} from '@turystack/infra'

import { deployJobs } from './deploy.js'
import { COMMIT_SHA } from './main.js'
import { nativeReleaseJob } from './native.js'
import { NOTIFY_JOB, notifyApprovalJob, notifyJob } from './notify.js'
import { GUARDED_DEPLOY_PERMISSIONS, job, refuseWhileRunning } from './steps.js'

import {
	isWorkflowEnabled,
	nativeApps,
	type PipelineDeclaration,
} from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { STAGE_NAMES, stageTitle } from '../names.js'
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
 * `.github/workflows/release.yml`: a `v*` tag on a commit of the base
 * branch. That commit's artifacts — built once by Main — go through every
 * declared stage between `dev` and `prd`, one after the other and each with
 * its smoke: the project's own in the order it wrote them, then `stg`. A
 * person approves (`Promote`), and the same artifacts go to `prd` with its
 * smoke. Nothing of the web is compiled. A native app is the exception: its
 * binary carries the stage's config, so the tag's commit is built for `stg`
 * beside the staging deploy (stored, and `Promote` waits for it) and for
 * `prd` after the approval, which goes to the stores' review.
 *
 * Only the declared stages: with `prd` alone the approval opens the
 * Release; without `prd` it ends at the last stage's smoke. With only `dev`,
 * no Release is rendered (`renderWorkflows`).
 */
export function renderRelease(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): YamlMap {
	const stages = declaredStages(infra)
	const before = stages.filter((stage) => stage !== 'dev' && stage !== 'prd')
	// A native binary carries its stage's config: each stage builds its own
	// from the tag's commit, the staging one beside the staging deploy.
	const native = nativeApps(declaration)
	const jobs: YamlMap = spaced({})
	let finished: string[] = []

	for (const stage of before) {
		const deploy = deployJobs({
			declaration,
			idPrefix: `${stageTitle(stage).toLowerCase()}-`,
			infra,
			needs: finished,
			prefix: `${stageTitle(stage)} `,
			sha: COMMIT_SHA,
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
		jobs['notify-approval'] = notifyApprovalJob(declaration, finished)
		jobs.promote = job({
			environment: APPROVAL_ENVIRONMENT,
			name: STAGE_NAMES.promote,
			needs: finished,
			steps: [
				{
					name: 'Approve Promotion',
					run:
						before.length > 0
							? `echo "\${{ github.ref_name }} (${COMMIT_SHA}) passed ${before.map(stageTitle).join(', ')}: promoted to ${stageTitle('prd')}."`
							: `echo "\${{ github.ref_name }} (${COMMIT_SHA}): approved for ${stageTitle('prd')}."`,
				},
			],
		})

		const production = deployJobs({
			declaration,
			idPrefix: 'production-',
			infra,
			needs: [
				'promote',
			],
			prefix: `${stageTitle('prd')} `,
			sha: COMMIT_SHA,
			stage: 'prd',
		})

		Object.assign(jobs, production.jobs)

		for (const app of native) {
			jobs[`production-app-build-${app.id}`] = nativeReleaseJob({
				app,
				declaration,
				infra,
				needs: [
					'promote',
				],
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
			STAGE: last,
		},
		event: 'release',
		evidence: `e2e-smoke-${last}-*`,
		history: true,
		// Even when a person stopped it: part of the version may be in.
		if: 'always()',
		jobs,
		without: [
			'notify-approval',
		],
	})

	return spaced({
		concurrency: {
			'cancel-in-progress': false,
			group: RELEASE_GROUP,
		},
		jobs,
		name: 'Release',
		on: {
			push: {
				tags: [
					RELEASE_TAG_PATTERN,
				],
			},
		},
		permissions: {
			contents: 'read',
		},
	})
}
