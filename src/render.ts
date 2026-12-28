import { declaredStages } from '@turystack/infra'

import {
	declarationProblems,
	enabledProjects,
	isWorkflowEnabled,
	type PipelineDeclaration,
} from './declaration.js'
import {
	disabledWorkflow,
	everyApp,
	everyProject,
	withDisabledJobs,
} from './disabled.js'
import {
	deployedInfra,
	disabledApiInfraProblems,
	type InfraDeclaration,
} from './infra.js'
import { WORKFLOWS, type WorkflowId } from './names.js'
import { renderMain } from './workflows/main.js'
import { renderNightly } from './workflows/nightly.js'
import { renderPullRequest } from './workflows/pull-request.js'
import { renderRelease } from './workflows/release.js'
import { renderRollback } from './workflows/rollback.js'
import { renderYaml, type YamlMap } from './yaml.js'

/** The first line of every file the generator owns. */
export const GENERATED_MARKER = 'generated — do not edit'

/** Where the generator writes, from the repository root. */
export const WORKFLOWS_DIRECTORY = '.github/workflows'

/** The header every generated workflow opens with. */
export const HEADER = [
	GENERATED_MARKER,
	'Source: pipeline/pipeline.ts and infra/infra.ts, rendered by @turystack/pipeline.',
	'Change a declaration and run pnpm pipeline:generate; pnpm pipeline:check',
	'fails on any difference between this file and what the declarations render.',
]

/** Whether a workflow file's text is one the generator wrote. */
export function isGenerated(text: string): boolean {
	return text.startsWith(`# ${GENERATED_MARKER}`)
}

/**
 * Every workflow the declaration renders, by file name under
 * `.github/workflows/`: `pull-request.yml` always; `main.yml`,
 * `release.yml` (unless only `dev` is declared), `nightly.yml`
 * and `rollback.yml` — and the Infra Preview of the first, with `dev` — once
 * `infra/infra.ts` declares where the apps go. What is `enabled: false` in
 * either file is taken out here, once, so no renderer sees it, and comes back as
 * a job that is always skipped: listed, and never run.
 */
export function renderWorkflows(
	declared: PipelineDeclaration,
	declaredInfra?: InfraDeclaration,
): Record<string, string> {
	const problems = declarationProblems(declared)

	if (problems.length === 0 && declaredInfra) {
		problems.push(...disabledApiInfraProblems(declared, declaredInfra))
	}

	if (problems.length > 0) {
		throw new Error(
			[
				'pipeline/pipeline.ts cannot be rendered:',
				...problems.map((problem) => `  ${problem}`),
			].join('\n'),
		)
	}

	const every = everyProject(declared)
	const everyInfra = declaredInfra && everyApp(declaredInfra)
	const declaration = enabledProjects(declared)
	const infra = declaredInfra && deployedInfra(declared, declaredInfra)

	const renderers: Record<
		WorkflowId,
		(projects: PipelineDeclaration, infra: InfraDeclaration) => YamlMap
	> = {
		main: renderMain,
		nightly: renderNightly,
		'pull-request': renderPullRequest,
		release: renderRelease,
		rollback: renderRollback,
	}

	return Object.fromEntries(
		WORKFLOWS.flatMap((workflow) => {
			if (workflow.requires === 'none' && !infra) {
				return [
					[
						workflow.file,
						renderYaml(
							withDisabledJobs(
								renderPullRequest(declaration),
								renderPullRequest(every),
							),
							HEADER,
						),
					],
				]
			}

			if (!infra || !everyInfra) {
				return []
			}

			// Main deploys dev, a Release every other stage: with none, there
			// is nothing to release, and no workflow either.
			if (
				workflow.id === 'release' &&
				declaredStages(infra).every((stage) => stage === 'dev')
			) {
				return []
			}

			const render = renderers[workflow.id]
			const full = render(every, everyInfra)

			return [
				[
					workflow.file,
					renderYaml(
						isWorkflowEnabled(declaration, workflow.id)
							? withDisabledJobs(render(declaration, infra), full)
							: disabledWorkflow(full),
						HEADER,
					),
				],
			]
		}),
	)
}
