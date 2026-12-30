import type { PipelineDeclaration } from './declaration.js'
import type { InfraDeclaration } from './infra.js'
import { job } from './workflows/steps.js'
import { spaced, type YamlMap } from './yaml.js'

/** The declaration with everything on: what the pipeline would be. */
export function everyProject(
	declaration: PipelineDeclaration,
): PipelineDeclaration {
	const turn = <TProject extends object>(project: TProject): TProject => ({
		...project,
		enabled: undefined,
	})

	return {
		...declaration,
		apps: declaration.apps.map(turn),
		checks: undefined,
		domains: declaration.domains.map(turn),
		packages: declaration.packages.map(turn),
		workflows: undefined,
	}
}

/** The infrastructure with every app on. */
export function everyApp(infra: InfraDeclaration): InfraDeclaration {
	const turn = <TPiece extends object>(piece: TPiece): TPiece => ({
		...piece,
		enabled: undefined,
	})

	return {
		...infra,
		...(infra.api && {
			api: turn(infra.api),
		}),
		...(infra.blueprint && {
			blueprint: turn(infra.blueprint),
		}),
		...(infra.pages && {
			pages: Object.fromEntries(
				Object.entries(infra.pages).map(([name, page]) => [
					name,
					turn(page),
				]),
			),
		}),
		sites: Object.fromEntries(
			Object.entries(infra.sites).map(([name, site]) => [
				name,
				turn(site),
			]),
		),
		...(infra.workers && {
			workers: turn(infra.workers),
		}),
	}
}

/**
 * A job that is off: in the list, under its name and in its place, and always
 * skipped. No other job names it in `needs`, so it holds nothing back.
 */
function disabledJob(rendered: YamlMap): YamlMap {
	return job({
		if: '${{ false }}',
		name: rendered.name,
		needs: rendered.needs,
		steps: [
			{
				name: 'Disabled',
				run: 'echo "enabled: false in pipeline/pipeline.ts or infra/infra.ts"',
			},
		],
	})
}

/** `on` as rendered, with each job of `every` that is not in it listed as disabled. */
export function withDisabledJobs(on: YamlMap, every: YamlMap): YamlMap {
	const jobs = on.jobs as YamlMap
	const all = every.jobs as YamlMap

	return spaced({
		...on,
		jobs: spaced(
			Object.fromEntries(
				Object.entries(all).map(([id, rendered]) => [
					id,
					jobs[id] ?? disabledJob(rendered as YamlMap),
				]),
			),
		),
	})
}

/** A whole workflow that is off: every job listed as disabled, and nothing starts it but a person. */
export function disabledWorkflow(every: YamlMap): YamlMap {
	const { schedule: _schedule, ...triggers } = every.on as YamlMap

	return spaced({
		...withDisabledJobs(
			{
				...every,
				jobs: {},
			},
			every,
		),
		on: triggers,
	})
}
