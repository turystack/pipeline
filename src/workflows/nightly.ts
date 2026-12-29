import {
	declaredStages,
	deployedApps,
	isDeclaredStage,
	testEnvironmentName,
} from '@turystack/infra'

import { e2eSteps, stageEnvironment } from './deploy.js'
import { nightlyNativeJobs } from './native.js'
import { ANY_FAILED, NOTIFY_JOB, notifyJob } from './notify.js'
import {
	e2eTestsJob,
	packageBuildJob,
	setupJob,
	unitTestsJob,
	verifyResults,
} from './pull-request.js'
import {
	ACTIONS,
	assumeRole,
	job,
	OIDC_PERMISSIONS,
	setupSteps,
} from './steps.js'

import {
	e2eTestApps,
	localE2eApps,
	type PipelineDeclaration,
	unitTestProjects,
} from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { projectJobName, STAGE_NAMES } from '../names.js'
import { SWEEP_REPORT, sweepArtifact } from '../notify/run.js'
import { spaced, type YamlMap } from '../yaml.js'

/** 05:00 UTC, every night. */
export const NIGHTLY_SCHEDULE = '0 5 * * *'

/**
 * The Test Sweeper's call: `POST /api/v1/test/sweeps` with an empty JSON
 * object. The route validates a JSON body, and a POST without one reaches it
 * as no body at all, which it refuses with 400. `--fail-with-body` fails the
 * step on any 4xx or 5xx and prints what the API answered: a sweep that
 * leaves anything behind answers 500 `testing.sweep_incomplete` with its
 * report, which then reads in the job's log and is kept for the notice.
 */
export const SWEEP_COMMAND = `curl --fail-with-body --silent --show-error --request POST --header "content-type: application/json" --header "x-api-key: $TEST_API_KEY" --data '{}' "$API_URL/api/v1/test/sweeps" | tee ${SWEEP_REPORT}`

/**
 * `.github/workflows/nightly.yml`: once a night, every project whether it
 * changed or not — Unit Tests of each (a domain's on the declared
 * services), a native app's on its own runner, E2E Tests of the API and
 * each site on the local target, every case, and E2E Full of every app with
 * an E2E suite (the API, each SPA, the workers) against `dev` — with a
 * Dependency Audit and, per stage, Infra Drift and the Test Sweeper. The
 * last job posts to Discord when any of them failed.
 *
 * Only the declared stages: E2E Full needs `dev` (a full suite never runs
 * against `prd`). `prd` is swept with its test role, and never
 * drift-checked: its deploy role trusts no schedule.
 */
export function renderNightly(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): YamlMap {
	const jobs: YamlMap = spaced({})

	jobs.setup = setupJob(declaration)
	jobs['package-build'] = packageBuildJob(declaration, [
		'setup',
	])
	jobs['dependency-audit'] = job({
		name: STAGE_NAMES.dependencyAudit,
		needs: [
			'setup',
		],
		steps: [
			...setupSteps(declaration),
			{
				name: 'Dependency Audit',
				run: 'pnpm audit --prod --audit-level high',
			},
		],
	})

	for (const unit of unitTestProjects(declaration)) {
		jobs[`unit-tests-${unit.id}`] = unitTestsJob(declaration, unit, false)
	}

	for (const app of localE2eApps(declaration)) {
		jobs[`e2e-tests-${app.id}`] = e2eTestsJob(declaration, app, false)
	}

	Object.assign(jobs, nightlyNativeJobs(declaration))

	const stages = declaredStages(infra)
	// The deploy role of `prd` trusts no schedule: a tag or a Rollback only.
	const nightlyStages = stages.filter((stage) => stage !== 'prd')

	const deployed = deployedApps(infra).map(({ app }) => app)

	// Every job that runs a suite's code takes the stage's test role.
	for (const app of isDeclaredStage(infra, 'dev')
		? e2eTestApps(declaration).filter(({ name }) => deployed.includes(name))
		: []) {
		jobs[`e2e-full-${app.id}`] = job({
			env: {
				STAGE: 'dev',
			},
			environment: testEnvironmentName('dev'),
			name: projectJobName('e2eFull', app.name),
			needs: [
				'setup',
			],
			permissions: OIDC_PERMISSIONS,
			steps: [
				...setupSteps(declaration),
				assumeRole(infra, {
					tests: 'dev',
				}),
				...e2eSteps({
					app,
					declaration,
					infra,
					stage: 'dev',
					suite: 'e2eFull',
				}),
			],
			'timeout-minutes': 60,
		})
	}

	for (const stage of nightlyStages) {
		jobs[`infra-drift-${stage}`] = job({
			environment: stage,
			name: projectJobName('infraDrift', stage),
			needs: [
				'setup',
			],
			permissions: OIDC_PERMISSIONS,
			steps: [
				...setupSteps(declaration),
				assumeRole(infra, stage),
				{
					name: 'Infra Drift',
					run: `pnpm exec turystack-infra drift --stage ${stage}`,
				},
			],
		})
	}

	if (infra.api) {
		for (const stage of stages) {
			jobs[`test-sweeper-${stage}`] = job({
				environment: testEnvironmentName(stage),
				name: projectJobName('testSweeper', stage),
				needs: [
					'setup',
				],
				permissions: OIDC_PERMISSIONS,
				steps: [
					...setupSteps(declaration),
					assumeRole(infra, {
						tests: stage,
					}),
					...stageEnvironment(stage),
					{
						name: 'Sweep Test Runs',
						run: SWEEP_COMMAND,
						// `bash` by name runs with pipefail: the call's failure is the step's.
						shell: 'bash',
					},
					{
						if: '${{ failure() }}',
						name: 'Upload Sweep Report',
						uses: ACTIONS.uploadArtifact,
						with: {
							'if-no-files-found': 'ignore',
							name: sweepArtifact(stage),
							path: SWEEP_REPORT,
							'retention-days': 7,
						},
					},
				],
			})
		}
	}

	const checked = Object.keys(jobs)

	jobs['nightly-result'] = job({
		if: '${{ always() }}',
		name: 'Nightly Result',
		needs: checked,
		steps: [
			verifyResults('the Nightly'),
		],
	})
	jobs[NOTIFY_JOB] = notifyJob({
		declaration,
		event: 'nightly',
		evidence: sweepArtifact('*'),
		if: `!cancelled() && ${ANY_FAILED}`,
		jobs,
		without: [
			'nightly-result',
		],
	})

	return spaced({
		concurrency: {
			'cancel-in-progress': false,
			group: 'nightly',
		},
		jobs,
		name: 'Nightly',
		on: {
			schedule: [
				{
					cron: NIGHTLY_SCHEDULE,
				},
			],
			workflow_dispatch: {},
		},
		permissions: {
			contents: 'read',
		},
	})
}
