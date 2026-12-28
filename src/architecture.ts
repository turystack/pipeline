import { resolveBlueprintFolder } from './blueprint.js'
import {
	type AppKind,
	appDirectory,
	appHasE2eTests,
	appHasUnitTests,
	isEnabled,
	isWorkflowEnabled,
	type PipelineDeclaration,
} from './declaration.js'
import { STAGE_NAMES, WORKFLOWS } from './names.js'

/**
 * `pipeline/pipeline.ts` as plain data, for the project's architecture
 * document: the workflows the generator writes, with what starts each and
 * the stages it runs, and every project the declaration names with the
 * jobs it gets. The declaration is the only input — no environment, no
 * secret, no GitHub call.
 *
 * `definePipeline` records here, on `globalThis` under a `Symbol.for` key,
 * so a second copy of this package in `node_modules` reads the same record.
 * The last declaration wins: a repository has one `pipeline/pipeline.ts`.
 */

/** Where the reader runs: the app folder and the repository root. Unused here. */
export type ArchitectureContext = {
	appDir?: string
	root?: string
}

export type ArchitectureItem = {
	id: string
} & Record<string, unknown>

/** One section of the architecture document, as every library returns it. */
export type ArchitectureSection = {
	items: ArchitectureItem[]
	meta?: Record<string, unknown>
	section: string
	source: string
	version: 1
}

/** A workflow under `.github/workflows/`. */
export type PipelineWorkflowItem = {
	file: string
	/** `workflow:<id>` — `workflow:pull-request`, `workflow:main`. */
	id: string
	kind: 'workflow'
	name: string
	/** The projects a run covers: the changed ones, or every one. */
	projects: 'affected' | 'every'
	/** `infra` when it is written only once `infra/infra.ts` exists. */
	requires: 'infra' | 'none'
	/** The stage names, in the order the workflow runs them. */
	stages: string[]
	trigger: string
}

/** A project the declaration names, and the jobs it gets. */
export type PipelineProjectItem = {
	/** The app's kind, for an app. */
	appKind?: AppKind
	/** The folder: `apps/api`, `domains/iam`, `packages/web-ui`. */
	directory: string
	/** Whether it has E2E Smoke and E2E Full jobs (apps only). */
	e2eTests?: boolean
	/** `false` when the declaration turned it off, and it has no job; absent otherwise. */
	enabled?: false
	/** `app:<name>`, `domain:<name>`, `package:<name>`. */
	id: string
	kind: 'app' | 'domain' | 'package'
	name: string
	unitTests: boolean
}

export type PipelineArchitectureItem =
	| PipelineProjectItem
	| PipelineWorkflowItem

export type PipelineArchitectureMeta = {
	baseBranch: string
	node: string
	pnpm: string
	project: string
	/** The containers the tests run against, by image tag. */
	services: Record<string, string>
}

export const PIPELINE_ARCHITECTURE_SOURCE = '@turystack/pipeline'

type PipelineArchitectureRegistry = {
	declaration?: PipelineDeclaration
}

const REGISTRY = Symbol.for('@turystack/pipeline:architecture')

function registry(): PipelineArchitectureRegistry {
	const scope = globalThis as Record<
		symbol,
		PipelineArchitectureRegistry | undefined
	>
	scope[REGISTRY] ??= {}
	return scope[REGISTRY]
}

/**
 * Records the declaration `definePipeline` received, as plain data. Never
 * throws: a declaration that cannot be copied is simply not recorded, and
 * `declarationProblems` is what reports a broken one.
 */
export function recordPipelineArchitecture(
	declaration: PipelineDeclaration,
): void {
	try {
		registry().declaration = JSON.parse(
			JSON.stringify(declaration),
		) as PipelineDeclaration
	} catch {
		// Recording is a description, never a reason for the declaration to fail.
	}
}

/** Forgets the recorded declaration — for tests. */
export function clearPipelineArchitecture(): void {
	delete registry().declaration
}

/** The items and the meta of a declaration — pure, for tests and the reader. */
export function pipelineArchitectureOf(declaration: PipelineDeclaration): {
	items: PipelineArchitectureItem[]
	meta: PipelineArchitectureMeta
} {
	/** What a project that is off says instead of its jobs. */
	const flag = (project: { enabled?: boolean }) =>
		isEnabled(project)
			? {}
			: {
					enabled: false as const,
				}
	const workflows: PipelineWorkflowItem[] = WORKFLOWS.filter((workflow) =>
		isWorkflowEnabled(declaration, workflow.id),
	).map((workflow) => ({
		file: workflow.file,
		id: `workflow:${workflow.id}`,
		kind: 'workflow',
		name: workflow.name,
		projects: workflow.projects,
		requires: workflow.requires,
		stages: workflow.stages.map((stage) => STAGE_NAMES[stage]),
		trigger: workflow.trigger,
	}))
	const apps: PipelineProjectItem[] = (declaration.apps ?? []).map((app) => ({
		appKind: app.kind,
		directory: appDirectory(declaration, app),
		e2eTests: isEnabled(app) && appHasE2eTests(app),
		...flag(app),
		id: `app:${app.name}`,
		kind: 'app',
		name: app.name,
		unitTests: isEnabled(app) && appHasUnitTests(app),
	}))
	const domains: PipelineProjectItem[] = (declaration.domains ?? []).map(
		(domain) => ({
			directory: `domains/${domain.name}`,
			...flag(domain),
			id: `domain:${domain.name}`,
			kind: 'domain',
			name: domain.name,
			unitTests: isEnabled(domain),
		}),
	)
	const packages: PipelineProjectItem[] = (declaration.packages ?? []).map(
		(workspacePackage) => ({
			directory: `packages/${workspacePackage.name}`,
			...flag(workspacePackage),
			id: `package:${workspacePackage.name}`,
			kind: 'package',
			name: workspacePackage.name,
			unitTests:
				isEnabled(workspacePackage) && (workspacePackage.unitTests ?? true),
		}),
	)

	return {
		items: [
			...workflows,
			...apps,
			...domains,
			...packages,
		].sort((left, right) => left.id.localeCompare(right.id)),
		meta: {
			baseBranch: declaration.baseBranch,
			node: declaration.node,
			pnpm: declaration.pnpm,
			project: declaration.project,
			services: Object.fromEntries(
				Object.entries(declaration.services ?? {})
					.filter(
						(
							entry,
						): entry is [
							string,
							string,
						] => Boolean(entry[1]),
					)
					.sort(([left], [right]) => left.localeCompare(right)),
			),
		},
	}
}

/**
 * The `pipeline` section: the workflows and every declared project. Empty
 * (no section) when no `definePipeline` ran.
 */
export function describeArchitecture(
	context: ArchitectureContext = {},
): ArchitectureSection[] {
	const { declaration } = registry()

	if (!declaration) {
		return []
	}

	// The blueprint's folder is the repository's to say: read it from the
	// root the collector names, as the CLI does before it renders.
	const { items, meta } = pipelineArchitectureOf(
		declaration.blueprint === undefined && context.root
			? {
					...declaration,
					blueprint: resolveBlueprintFolder(context.root),
				}
			: declaration,
	)

	return [
		{
			items,
			meta,
			section: 'pipeline',
			source: PIPELINE_ARCHITECTURE_SOURCE,
			version: 1,
		},
	]
}

/** {@link describeArchitecture}, by the library's name. */
export const describePipelineArchitecture = describeArchitecture
