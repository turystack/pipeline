import { existsSync } from 'node:fs'
import { join } from 'node:path'

import {
	DEFAULT_BASE_BRANCH,
	enabledInfra,
	INFRA_FILE,
	type InfraDeclaration,
	infraProblems,
	loadInfra,
} from '@turystack/infra'

import {
	type AppKind,
	appDirectory,
	appsThatCallTheApi,
	isEnabled,
	type PipelineDeclaration,
} from './declaration.js'

export type { InfraDeclaration }

/**
 * The deploy workflows read `infra/infra.ts` rather than a copy of it: what
 * a stage runs — which apps, the region, the API — is declared once, there.
 * The pipeline adds only how CI reaches it. `undefined` when the repository
 * declares no infrastructure; then only the Pull Request is rendered.
 */
export async function loadInfraDeclaration(
	root: string,
): Promise<InfraDeclaration | undefined> {
	if (!existsSync(join(root, INFRA_FILE))) {
		return undefined
	}

	const loaded = await loadInfra(root)
	const problems = infraProblems(loaded)

	if (problems.length > 0) {
		throw new Error(
			[
				`${INFRA_FILE} is not a valid declaration:`,
				...problems.map((problem) => `  ${problem}`),
			].join('\n'),
		)
	}

	return loaded as InfraDeclaration
}

/**
 * Which infra entry deploys an app of each kind. A native app has none:
 * Main stores its signed build in the mobile artifacts bucket `bootstrap`
 * creates, and no stage runs it.
 */
const DEPLOYED_BY: Partial<Record<AppKind, string>> = {
	api: 'api: service({ … })',
	docs: 'blueprint: amplify({ … })',
	next: 'pages: { <name>: amplify({ … }) }',
	spa: 'sites: { <name>: site({ … }) }',
	workers: 'workers: workers({ … })',
}

type InfraApp = {
	enabled: boolean
	/** The entry as a person finds it in the file: `blueprint`, `sites.console`, `pages.landing`. */
	entry: string
	kind: AppKind
}

/** The app folder and kind of each entry of `infra/infra.ts`, off or on. */
function infraApps(infra: InfraDeclaration): Map<string, InfraApp> {
	const apps = new Map<string, InfraApp>()
	const add = (
		entry: string,
		kind: AppKind,
		piece:
			| {
					app: string
					enabled?: boolean
			  }
			| undefined,
	) => {
		if (piece) {
			apps.set(piece.app, {
				enabled: isEnabled(piece),
				entry,
				kind,
			})
		}
	}

	add('api', 'api', infra.api)

	for (const [name, site] of Object.entries(infra.sites)) {
		add(`sites.${name}`, 'spa', site)
	}

	add('blueprint', 'docs', infra.blueprint)

	for (const [name, page] of Object.entries(infra.pages ?? {})) {
		add(`pages.${name}`, 'next', page)
	}

	add('workers', 'workers', infra.workers)

	return apps
}

/**
 * The infrastructure the workflows deploy: only what is on in both files, so
 * an app off in either has no deploy, no smoke and no rollback.
 */
export function deployedInfra(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): InfraDeclaration {
	const off = new Set(
		declaration.apps.filter((app) => !isEnabled(app)).map((app) => app.name),
	)
	const turn = <
		TPiece extends {
			app: string
		},
	>(
		piece: TPiece,
	): TPiece =>
		off.has(piece.app)
			? {
					...piece,
					enabled: false,
				}
			: piece

	return enabledInfra({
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
	})
}

/**
 * The jobs that call a deployed API — E2E Smoke, E2E Full, a native build —
 * while `infra/infra.ts` has it off: a pipeline that could never pass.
 */
export function disabledApiInfraProblems(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): string[] {
	if (!infra.api || isEnabled(infra.api)) {
		return []
	}

	const entries = infraApps(infra)
	const callers = appsThatCallTheApi(declaration)
		.filter((app) => entries.get(app.name)?.enabled ?? true)
		.map((app) => app.name)

	return callers.length > 0
		? [
				`${INFRA_FILE}: api has enabled: false, but the jobs of ${callers.join(', ')} call it in every stage — set enabled: false there too, or turn api on`,
			]
		: []
}

/**
 * Every deployable app of `pipeline/pipeline.ts` against `infra/infra.ts`
 * (`ARC-TOP-10`): an app the pipeline builds and nothing deploys, an entry
 * deploying an app the pipeline does not know, knows as another kind or has
 * off, and a repository with deployable apps and no infrastructure at all. Empty
 * when the two agree.
 */
export function infraCoverageProblems(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration | undefined,
): string[] {
	const deployable = declaration.apps.filter(
		(app) => DEPLOYED_BY[app.kind] !== undefined && isEnabled(app),
	)

	if (!infra) {
		return deployable.length > 0
			? [
					`${INFRA_FILE}: missing — ${deployable.map((app) => appDirectory(declaration, app)).join(', ')} ${deployable.length === 1 ? 'is deployable and nothing deploys it; declare it' : 'are deployable and nothing deploys them; declare them'} with defineInfra`,
				]
			: []
	}

	const problems: string[] = []
	const deployed = infraApps(infra)

	const infraBaseBranch = infra.baseBranch ?? DEFAULT_BASE_BRANCH

	// The deploy roles trust the workflows read at the infra's base branch:
	// a pipeline that pushes elsewhere would deploy with no role to assume.
	if (infraBaseBranch !== declaration.baseBranch) {
		problems.push(
			`${INFRA_FILE}: baseBranch ${infraBaseBranch}${infra.baseBranch === undefined ? ' (the default)' : ''} differs from pipeline/pipeline.ts (${declaration.baseBranch}) — the deploy roles trust the workflows of one branch`,
		)
	}

	if (infra.project !== declaration.project) {
		problems.push(
			`${INFRA_FILE}: project ${infra.project} differs from pipeline/pipeline.ts (${declaration.project}) — one project, one name`,
		)
	}

	for (const app of deployable) {
		const kind = deployed.get(app.name)?.kind

		if (kind === undefined) {
			problems.push(
				`${INFRA_FILE}: ${appDirectory(declaration, app)} (${app.kind}) is not deployed — add it as ${DEPLOYED_BY[app.kind]}`,
			)
		} else if (kind !== app.kind) {
			problems.push(
				`${INFRA_FILE}: deploys ${appDirectory(declaration, app)} as ${kind}, but pipeline/pipeline.ts declares it ${app.kind}`,
			)
		}
	}

	for (const app of declaration.apps.filter((entry) => !isEnabled(entry))) {
		const deploy = deployed.get(app.name)

		if (deploy?.enabled) {
			problems.push(
				`${INFRA_FILE}: still deploys ${appDirectory(declaration, app)}, which pipeline/pipeline.ts has with enabled: false — add enabled: false to ${deploy.entry} in ${INFRA_FILE}, or take it out of ${app.name} in pipeline/pipeline.ts`,
			)
		}
	}

	const known = new Set(declaration.apps.map((app) => app.name))

	for (const [app] of [
		...deployed,
	].sort(([left], [right]) => left.localeCompare(right))) {
		if (!known.has(app)) {
			problems.push(
				`${INFRA_FILE}: deploys apps/${app}, which pipeline/pipeline.ts does not declare`,
			)
		}
	}

	return problems
}
