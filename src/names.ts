import { type Stage, WORKFLOW_FILES, type WorkflowId } from '@turystack/infra'

/**
 * The vocabulary a person reads in GitHub Actions: every workflow, job and
 * step name the generator writes comes from here.
 *
 * The rule (owner, 2026-11-23): English, every word capitalised, `E2E` always
 * upper case, and a job that runs for one project ends in ` · <project>` —
 * `Unit Tests · console`, `App Build · api`. Three deploy jobs act on no
 * project and end in a target of their own: `Deploy · Infra`,
 * `Deploy · Database Migration` and `Deploy · Database Seed`. {@link NAME_RULE} is that rule as a
 * pattern, and the tests hold every generated name to it.
 */
export const NAME_RULE =
	/^[A-Z0-9][A-Za-z0-9]*( [A-Z0-9][A-Za-z0-9]*)*( · ([a-z0-9-]+|Infra|Database Migration|Database Seed))?$/

/**
 * {@link NAME_RULE}, plus the one spelling the pattern cannot see: `E2E` is
 * always upper case, never `E2e`.
 */
export function followsNameRule(name: string): boolean {
	const e2eSpelledOtherwise = name
		.split(/[ ·]+/)
		.some((word) => word.toLowerCase() === 'e2e' && word !== 'E2E')

	return NAME_RULE.test(name) && !e2eSpelledOtherwise
}

/** The stages of roadmap 29, in the order a change travels through them. */
export const STAGE_NAMES = {
	affectedProjects: 'Affected Projects',
	appBuild: 'App Build',
	dependencyAudit: 'Dependency Audit',
	deploy: 'Deploy',
	e2eFull: 'E2E Full',
	e2eSmoke: 'E2E Smoke',
	e2eTests: 'E2E Tests',
	infraDrift: 'Infra Drift',
	infraPreview: 'Infra Preview',
	notifyDiscord: 'Notify Discord',
	packageBuild: 'Package Build',
	patternGates: 'Pattern Gates',
	resolveVersion: 'Resolve Version',
	rollback: 'Rollback',
	setup: 'Setup',
	staticChecks: 'Static Checks',
	testSweeper: 'Test Sweeper',
	unitTests: 'Unit Tests',
} as const

export type StageId = keyof typeof STAGE_NAMES

/** What a workflow needs before the generator can write it. */
export type WorkflowRequirement =
	/** Nothing: the generator writes it today. */
	| 'none'
	/**
	 * `infra/infra.ts`, the declaration of `@turystack/infra`: the deploy, the
	 * preview, the drift and the rollback all call it. Rendered when the
	 * repository declares its infrastructure.
	 */
	| 'infra'

export type WorkflowEntry = {
	/** The file under `.github/workflows/`. */
	file: string
	id: WorkflowId
	name: string
	/**
	 * Which projects a run covers: the ones changed since the base branch, or
	 * every project of the repository whether it changed or not.
	 */
	projects: 'affected' | 'every'
	/** What the generator needs before it writes this workflow. */
	requires: WorkflowRequirement
	/** The stages this workflow runs, in order. */
	stages: readonly StageId[]
	/** In one sentence, what starts it. */
	trigger: string
}

/** One spelling with `@turystack/infra`, whose roles trust these workflows by file. */
export type { WorkflowId }

/**
 * The five workflows of roadmap 29. `Pull Request` is rendered for every
 * repository; the other four, and the `Infra Preview` stage of the first,
 * once `infra/infra.ts` declares where the apps go.
 */
export const WORKFLOWS: readonly WorkflowEntry[] = [
	{
		file: WORKFLOW_FILES['pull-request'],
		id: 'pull-request',
		name: 'Pull Request',
		projects: 'affected',
		requires: 'none',
		stages: [
			'setup',
			'affectedProjects',
			'packageBuild',
			'staticChecks',
			'patternGates',
			'unitTests',
			'e2eTests',
			'appBuild',
			'infraPreview',
			'notifyDiscord',
		],
		trigger: 'a pull request into the base branch',
	},
	{
		file: WORKFLOW_FILES.main,
		id: 'main',
		name: 'Main',
		projects: 'affected',
		requires: 'infra',
		stages: [
			'setup',
			'affectedProjects',
			'packageBuild',
			'staticChecks',
			'patternGates',
			'unitTests',
			'e2eTests',
			'appBuild',
			'deploy',
			'e2eSmoke',
			'notifyDiscord',
		],
		trigger: 'a push to the base branch, deployed to dev',
	},
	{
		file: WORKFLOW_FILES.release,
		id: 'release',
		name: 'Release',
		projects: 'every',
		requires: 'infra',
		stages: [
			'resolveVersion',
			'deploy',
			'e2eSmoke',
			'deploy',
			'e2eSmoke',
			'notifyDiscord',
		],
		trigger:
			'by hand, with a version: every stage between dev and prd, then prd — the artifact built once',
	},
	{
		file: WORKFLOW_FILES.nightly,
		id: 'nightly',
		name: 'Nightly',
		projects: 'every',
		requires: 'infra',
		stages: [
			'setup',
			'packageBuild',
			'dependencyAudit',
			'unitTests',
			'e2eTests',
			'e2eFull',
			'infraDrift',
			'testSweeper',
			'notifyDiscord',
		],
		trigger: 'once a night, for every project whether it changed or not',
	},
	{
		file: WORKFLOW_FILES.rollback,
		id: 'rollback',
		name: 'Rollback',
		projects: 'every',
		requires: 'infra',
		stages: [
			'rollback',
			'notifyDiscord',
		],
		trigger: 'by hand, per stage: the previous artifact, never a rebuild',
	},
]

/**
 * How a stage reads in the Release's job names, which run the same jobs once
 * per stage: `Staging Deploy · api`, `Production Deploy · api`, and a stage
 * the project named by its own, `Qa Deploy · api`.
 */
export function stageTitle(stage: Stage): string {
	if (stage === 'prd') {
		return 'Production'
	}

	return stage === 'stg'
		? 'Staging'
		: `${stage.charAt(0).toUpperCase()}${stage.slice(1)}`
}

/** The deploy targets that are no project. */
export const DEPLOY_TARGETS = {
	databaseMigration: 'Database Migration',
	databaseSeed: 'Database Seed',
	infra: 'Infra',
} as const

/** A job's display name for one project: `Unit Tests · console`. */
export function projectJobName(stage: StageId, project: string): string {
	return `${STAGE_NAMES[stage]} · ${project}`
}
