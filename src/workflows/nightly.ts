import {
	declaredStages,
	deployedApps,
	isDeclaredStage,
	notifyStage,
	testEnvironmentName,
} from '@turystack/infra'

import { e2eSteps, stageEnvironment } from './deploy.js'
import { nightlyNativeJobs } from './native.js'
import {
	packageBuildJob,
	setupJob,
	unitTestsJob,
	verifyResults,
} from './pull-request.js'
import { assumeRole, job, OIDC_PERMISSIONS, setupSteps } from './steps.js'

import {
	e2eTestApps,
	type PipelineDeclaration,
	unitTestProjects,
} from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { projectJobName, STAGE_NAMES } from '../names.js'
import { spaced, type YamlMap } from '../yaml.js'

/** 05:00 UTC, every night. */
export const NIGHTLY_SCHEDULE = '0 5 * * *'

/**
 * The Test Sweeper's call: `POST /api/v1/test/sweeps` with an empty JSON
 * object. The route validates a JSON body, and a POST without one reaches it
 * as no body at all, which it refuses with 400. `--fail-with-body` fails the
 * step on any 4xx or 5xx and prints what the API answered: a sweep that
 * leaves anything behind answers 500 `testing.sweep_incomplete` with its
 * report, which then reads in the job's log.
 */
export const SWEEP_COMMAND =
	'curl --fail-with-body --silent --show-error --request POST --header "content-type: application/json" --header "x-api-key: $TEST_API_KEY" --data \'{}\' "$API_URL/api/v1/test/sweeps"'

/** The link a failure notice carries. */
const RUN_URL =
	'${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}'

/**
 * `.github/workflows/nightly.yml`: once a night, every project whether it
 * changed or not — Unit Tests of each (a domain's on the declared
 * services), a native app's on its own runner, E2E Full of every app
 * with an E2E suite (the API, each SPA, the workers) against `dev` — and,
 * per stage, Infra Drift and the Test
 * Sweeper, with a Dependency Audit. The last job posts to Discord when any
 * of them failed, with the link to the run.
 *
 * Only the declared stages: E2E Full and the Discord notice need `dev`
 * (`prd-tests` takes only `v*` tags, and a full suite never runs against
 * `prd`); without it the last job only fails the run, and GitHub notifies.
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

	Object.assign(jobs, nightlyNativeJobs(declaration))

	const stages = declaredStages(infra)
	// `prd` trusts no schedule: its environments take a tag or a Rollback.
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
		for (const stage of nightlyStages) {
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
					},
				],
			})
		}
	}

	const checked = Object.keys(jobs)
	const notify = notifyStage(stages)

	jobs['nightly-result'] = notify
		? job({
				environment: testEnvironmentName(notify),
				if: '${{ always() }}',
				name: 'Nightly Result',
				needs: checked,
				permissions: OIDC_PERMISSIONS,
				steps: [
					...setupSteps(declaration),
					assumeRole(infra, {
						tests: notify,
					}),
					{
						if: "${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') }}",
						name: 'Notify Discord',
						run: `pnpm exec turystack-infra notify --stage ${notify} --message "Nightly failed: ${RUN_URL}"`,
					},
					verifyResults('the Nightly'),
				],
			})
		: job({
				if: '${{ always() }}',
				name: 'Nightly Result',
				needs: checked,
				steps: [
					verifyResults('the Nightly'),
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
