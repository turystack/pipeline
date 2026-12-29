import { declaredStages } from '@turystack/infra'

import { deployApiStep, pieces } from './deploy.js'
import { NOTIFY_JOB, notifyJob } from './notify.js'
import {
	assumeRole,
	GUARDED_DEPLOY_PERMISSIONS,
	job,
	OIDC_PERMISSIONS,
	refuseWhileRunning,
	setupSteps,
} from './steps.js'

import type { PipelineDeclaration } from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { projectJobName } from '../names.js'
import { spaced, type YamlMap } from '../yaml.js'

/** The stage the person picked: a choice, so it is never free text in a script. */
const STAGE = '${{ inputs.stage }}'

/** A Release that holds a Rollback back: running, or about to. */
const RELEASE_STATUSES = [
	'queued',
	'requested',
	'pending',
	'in_progress',
]

/** The commit Resolve Artifact found. */
const PREVIOUS = '${{ needs.resolve-artifact.outputs.sha }}'

/**
 * `.github/workflows/rollback.yml`: by hand, for one stage. It finds the
 * commit deployed before the current one in the stage's record and
 * redeploys its artifacts, piece by piece — the API on that image, each
 * site, the workers, the blueprint — without building anything. The
 * migrations stay: they only go forward and every one is compatible with
 * the API before it (expand/contract).
 */
export function renderRollback(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): YamlMap {
	const jobs: YamlMap = spaced({})
	const steps = (more: YamlMap[]) => [
		...setupSteps(declaration, {
			ref: PREVIOUS,
		}),
		assumeRole(infra, {
			expression: STAGE,
		}),
		...more,
	]

	jobs['resolve-artifact'] = job({
		environment: STAGE,
		name: 'Resolve Artifact',
		outputs: {
			sha: '${{ steps.previous.outputs.sha }}',
		},
		permissions: OIDC_PERMISSIONS,
		steps: [
			...setupSteps(declaration),
			assumeRole(infra, {
				expression: STAGE,
			}),
			{
				id: 'previous',
				name: 'Find Previous Deployment',
				run: `pnpm exec turystack-infra previous --stage ${STAGE}`,
			},
		],
	})

	const rolled: string[] = []

	if (infra.api) {
		jobs[`rollback-app-${infra.api.app}`] = job({
			environment: STAGE,
			name: projectJobName('rollback', infra.api.app),
			needs: [
				'resolve-artifact',
			],
			permissions: OIDC_PERMISSIONS,
			steps: steps([
				deployApiStep(STAGE, PREVIOUS),
			]),
			'timeout-minutes': 30,
		})
		rolled.push(`rollback-app-${infra.api.app}`)
	}

	for (const piece of pieces(infra)) {
		jobs[`rollback-${piece.id}`] = job({
			concurrency: piece.concurrency?.(STAGE),
			environment: STAGE,
			name: projectJobName('rollback', piece.app),
			needs: [
				'resolve-artifact',
			],
			permissions: OIDC_PERMISSIONS,
			steps: steps(piece.command(STAGE, PREVIOUS)),
			'timeout-minutes': piece.timeoutMinutes ?? 30,
		})
		rolled.push(`rollback-${piece.id}`)
	}

	jobs['record-deployment'] = job({
		environment: STAGE,
		name: 'Record Deployment',
		needs: [
			'resolve-artifact',
			...rolled,
		],
		permissions: OIDC_PERMISSIONS,
		steps: steps([
			{
				name: 'Record Deployment',
				run: `pnpm exec turystack-infra record --stage ${STAGE} --sha ${PREVIOUS} --rollback`,
			},
		]),
	})

	// Every job that deploys checks it, a re-run of one failed job included:
	// not a Release that runs (or waits for its runner). A Release waiting
	// for its approval does not hold a Rollback back; its own deploys refuse
	// while the Rollback runs.
	for (const entry of Object.values(jobs)) {
		const deploy = entry as {
			permissions?: unknown
			steps: YamlMap[]
		}

		deploy.permissions = GUARDED_DEPLOY_PERMISSIONS
		deploy.steps = [
			refuseWhileRunning({
				file: 'release.yml',
				hint: 'cancel the Release in the Actions tab, then run the Rollback again',
				name: 'Refuse While Release Runs',
				statuses: RELEASE_STATUSES,
			}),
			...deploy.steps,
		]
	}

	jobs[NOTIFY_JOB] = notifyJob({
		declaration,
		env: {
			NOTICE_AUTHOR: '${{ github.actor }}',
			STAGE,
		},
		event: 'rollback',
		history: true,
		if: 'always()',
		jobs,
	})

	return spaced({
		concurrency: {
			'cancel-in-progress': false,
			// Its own group per stage — `deploy-dev` is Main's too — never the
			// Release's: a Rollback is neither dropped by a newer tag nor kept
			// waiting for a Release (refuseWhileRunning holds the two apart).
			group: `deploy-${STAGE}`,
		},
		jobs,
		name: 'Rollback',
		on: {
			workflow_dispatch: {
				inputs: {
					stage: {
						description: 'The stage to roll back to its previous deployment',
						// Only the stages the project declares.
						options: [
							...declaredStages(infra),
						],
						required: true,
						type: 'choice',
					},
				},
			},
		},
		permissions: {
			contents: 'read',
		},
	})
}
