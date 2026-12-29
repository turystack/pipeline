import {
	deployRoleName,
	type InfraDeclaration,
	previewRoleName,
	type Stage,
	testRoleName,
} from '@turystack/infra'

import type { PipelineDeclaration } from '../declaration.js'
import type { YamlMap } from '../yaml.js'

/**
 * The actions every job uses, pinned in one place: a bump is one line here
 * and one regenerate in each repository.
 */
export const ACTIONS = {
	cache: 'actions/cache@v4',
	checkout: 'actions/checkout@v5',
	configureAwsCredentials: 'aws-actions/configure-aws-credentials@v5',
	downloadArtifact: 'actions/download-artifact@v4',
	setupJava: 'actions/setup-java@v5',
	setupNode: 'actions/setup-node@v5',
	setupPnpm: 'pnpm/action-setup@v4',
	setupRuby: 'ruby/setup-ruby@v1',
	uploadArtifact: 'actions/upload-artifact@v4',
} as const

/** The runner every web job runs on, and an Android app's. */
export const RUNNER = 'ubuntu-latest'

/** The runner an iOS app's jobs run on: Xcode and the simulators are macOS's. */
export const MACOS_RUNNER = 'macos-latest'

/** The artifact `Package Build` hands to every job after it. */
export const PACKAGE_BUILD_ARTIFACT = 'package-build'

/** What `Package Build` compiles, and what the jobs after it download. */
export const PACKAGE_OUTPUTS = [
	'domains/*/dist',
	'packages/*/dist',
]

/**
 * Checkout, pnpm, Node with the pnpm store cached by the lockfile, and the
 * frozen install: the first four steps of every job, since each job starts
 * on a clean runner. `history` fetches every commit, which the affected
 * projects need to compare against the base branch.
 */
export function setupSteps(
	declaration: PipelineDeclaration,
	options: {
		history?: boolean
		/** The commit to check out instead of the one that started the run. */
		ref?: string
	} = {},
): YamlMap[] {
	const checkout: YamlMap = {
		...(options.history
			? {
					'fetch-depth': 0,
				}
			: {}),
		...(options.ref
			? {
					ref: options.ref,
				}
			: {}),
	}

	return [
		{
			name: 'Checkout',
			uses: ACTIONS.checkout,
			with: Object.keys(checkout).length > 0 ? checkout : undefined,
		},
		{
			name: 'Install Pnpm',
			uses: ACTIONS.setupPnpm,
			with: {
				version: declaration.pnpm,
			},
		},
		{
			name: 'Install Node',
			uses: ACTIONS.setupNode,
			with: {
				cache: 'pnpm',
				'node-version': declaration.node,
			},
		},
		{
			name: 'Install Dependencies',
			run: 'pnpm install --frozen-lockfile',
		},
	]
}

/**
 * The compiled packages, restored where `Package Build` left them, so a job
 * reads the `dist` of this commit instead of building it again.
 */
export function downloadPackageBuild(): YamlMap {
	return {
		name: 'Download Package Build',
		uses: ACTIONS.downloadArtifact,
		with: {
			name: PACKAGE_BUILD_ARTIFACT,
		},
	}
}

/** How long a job may run before GitHub stops it. */
export const TIMEOUT_MINUTES = 15

/**
 * How long a check's own command may run. The limit is the step's, not the
 * job's: a step out of time is a failure the job tells and stops the run on,
 * while a job out of time only reads as cancelled.
 */
export const CHECK_TIMEOUT_MINUTES = 40

/** The job around it: the command, the install before and the reports after. */
const CHECK_JOB_TIMEOUT_MINUTES = CHECK_TIMEOUT_MINUTES + 15

/**
 * A check or an App Build that, once a step of it fails, cancels the rest of
 * the run: the others could only spend minutes on a commit that has to
 * change. A pull request from a fork has a token that cannot; its jobs go on.
 */
export function stoppingRun(running: YamlMap): YamlMap {
	return {
		...running,
		permissions: {
			actions: 'write',
			contents: 'read',
			...(running.permissions as YamlMap | undefined),
		},
		steps: [
			...(running.steps as YamlMap[]),
			{
				'continue-on-error': true,
				env: {
					GH_TOKEN: '${{ github.token }}',
				},
				if: '${{ failure() }}',
				name: 'Stop The Run',
				run: 'gh run cancel "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY"',
			},
		],
	}
}

/** A check's job, with room for a command that takes its whole limit. */
export function checkJob(fields: YamlMap): YamlMap {
	return job({
		'timeout-minutes': CHECK_JOB_TIMEOUT_MINUTES,
		...fields,
	})
}

/** A job with the keys every generated job has, in reading order. */
export function job(fields: YamlMap): YamlMap {
	return {
		concurrency: fields.concurrency,
		'continue-on-error': fields['continue-on-error'],
		env: fields.env,
		environment: fields.environment,
		if: fields.if,
		name: fields.name,
		needs: fields.needs,
		outputs: fields.outputs,
		permissions: fields.permissions,
		'runs-on': fields['runs-on'] ?? RUNNER,
		services: fields.services,
		steps: fields.steps,
		'timeout-minutes': fields['timeout-minutes'] ?? TIMEOUT_MINUTES,
	}
}

/**
 * The AWS credentials of a job, through GitHub's OIDC token — no key is
 * stored anywhere. A deploy job assumes its stage's role (`<stage>-<project>
 * -deploy`, scoped to that stage); a job that runs a suite — E2E, the Test
 * Sweeper, the failure notice — the stage's test role (`<stage>-<project>
 * -tests`), which deploys nothing; Infra Preview the read-only preview role.
 * Each role trusts only its environment and its workflows (`@turystack/infra`,
 * `githubTrustPolicy`). The account is the repository variable `AWS_ACCOUNT`.
 * `stage` may be an expression, for the Rollback's chosen stage.
 */
export function assumeRole(
	infra: InfraDeclaration,
	role:
		| 'preview'
		| Stage
		| {
				expression: string
		  }
		| {
				tests: Stage
		  },
): YamlMap {
	const name =
		role === 'preview'
			? previewRoleName(infra.project)
			: typeof role === 'string'
				? deployRoleName(role, infra.project)
				: 'tests' in role
					? testRoleName(role.tests, infra.project)
					: `${role.expression}-${infra.project}-deploy`

	return {
		name:
			role === 'preview'
				? 'Assume Preview Role'
				: typeof role === 'object' && 'tests' in role
					? 'Assume Test Role'
					: 'Assume Deploy Role',
		uses: ACTIONS.configureAwsCredentials,
		with: {
			'aws-region': infra.region,
			'role-to-assume': `arn:aws:iam::\${{ vars.AWS_ACCOUNT }}:role/${name}`,
		},
	}
}

/** What a job needs to assume a role: GitHub's OIDC token, and to read the code. */
export const OIDC_PERMISSIONS = {
	contents: 'read',
	'id-token': 'write',
}

/**
 * A deploy job's permissions when it first checks the repository's runs: the
 * OIDC token, the code, and reading Actions (`gh run list`).
 */
export const GUARDED_DEPLOY_PERMISSIONS = {
	actions: 'read',
	...OIDC_PERMISSIONS,
}

/**
 * Fails the job, at once and with a message, while a run of another deploy
 * workflow is in one of `statuses`: a Release and a Rollback hold different
 * concurrency groups — in one group GitHub keeps a single pending run and
 * cancels the one before it, so a Rollback queued behind a Release could be
 * dropped by the next one, and would wait for the Release's smoke during an
 * incident — so each refuses to deploy while the other runs. Every deploy job
 * carries it, since re-running one failed job re-runs that job and the ones
 * after it, never the ones before ("Re-running workflows and jobs").
 * `gh` is on GitHub's hosted runners; the job's token reads the runs.
 */
export function refuseWhileRunning(options: {
	/** The other workflow's file: `release.yml`, `rollback.yml`. */
	file: string
	/** What to do, said to the person who reads the failure. */
	hint: string
	name: string
	/** The other workflow's run statuses that refuse (`gh run list --status`). */
	statuses: readonly string[]
}): YamlMap {
	return {
		env: {
			GH_TOKEN: '${{ github.token }}',
		},
		name: options.name,
		run: `for status in ${options.statuses.join(' ')}; do running="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow ${options.file} --status "$status" --json databaseId --jq length)"; if [ "$running" != "0" ]; then echo "::error::${options.file} is $status: ${options.hint}"; exit 1; fi; done`,
	}
}
