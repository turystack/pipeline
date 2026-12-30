import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { resolveBlueprintFolder } from './blueprint.js'
import {
	appDirectory,
	appHasE2eTests,
	appHasLocalE2eTests,
	COMPOSE_FILE,
	COVERAGE_SCRIPT,
	declaredDirectories,
	E2E_SCRIPTS,
	enabledProjects,
	isWebApp,
	LOCAL_E2E_SCRIPT,
	LOCAL_SERVICES_SCRIPT,
	LOCAL_SMOKE_SCRIPT,
	localE2eApps,
	MOLDA_CONFIG,
	NATIVE_SCRIPTS,
	nativeApps,
	type PipelineDeclaration,
	projectLabel,
} from './declaration.js'
import { type InfraDeclaration, infraCoverageProblems } from './infra.js'
import { projectJobName } from './names.js'
import { isGenerated, renderWorkflows, WORKFLOWS_DIRECTORY } from './render.js'

const PROJECT_GROUPS = [
	'apps',
	'domains',
	'packages',
]

/**
 * Every project folder of the repository: a folder of `apps/`, `domains/` or
 * `packages/` holding a `package.json`, and the blueprint's folder when it is
 * outside them (`blueprint/` at the root, or wherever the root
 * `package.json`'s `turystack.blueprint` puts it) and holds one. A folder
 * without one (a package born as folders only, like `packages/mobile-ui`) is
 * not a project yet.
 */
export async function workspaceDirectories(root: string): Promise<string[]> {
	const found: string[] = []
	const blueprint = resolveBlueprintFolder(root)
	const blueprintInGroup = PROJECT_GROUPS.some((group) =>
		blueprint.startsWith(`${group}/`),
	)

	if (!blueprintInGroup && existsSync(join(root, blueprint, 'package.json'))) {
		found.push(blueprint)
	}

	for (const group of PROJECT_GROUPS) {
		const entries = await readdir(join(root, group), {
			withFileTypes: true,
		}).catch(() => [])

		for (const entry of entries) {
			const isProject =
				entry.isDirectory() &&
				existsSync(join(root, group, entry.name, 'package.json'))

			if (isProject) {
				found.push(`${group}/${entry.name}`)
			}
		}
	}

	return found.sort()
}

/** Every workflow file on disk, by name, generated or not. */
async function workflowsOnDisk(root: string): Promise<Map<string, string>> {
	const directory = join(root, WORKFLOWS_DIRECTORY)
	const names = await readdir(directory).catch(() => [])
	const files = new Map<string, string>()

	for (const name of names.sort()) {
		const isWorkflow = /\.ya?ml$/.test(name)

		if (isWorkflow) {
			files.set(name, await readFile(join(directory, name), 'utf8'))
		}
	}

	return files
}

/** The workflows on disk the generator wrote: they open with its header. */
async function generatedOnDisk(root: string): Promise<Map<string, string>> {
	const files = await workflowsOnDisk(root)

	return new Map(
		[
			...files,
		].filter(([, text]) => isGenerated(text)),
	)
}

/**
 * Writes every workflow the declaration renders and deletes the generated
 * ones it no longer renders. A workflow without the generated header is not
 * deleted — it may be the only copy of what someone wrote — but `check`
 * fails on it until its work is declared and the file removed.
 */
export async function generate(
	root: string,
	declaration: PipelineDeclaration,
	infra?: InfraDeclaration,
): Promise<{
	removed: string[]
	written: string[]
}> {
	const rendered = renderWorkflows(declaration, infra)
	const directory = join(root, WORKFLOWS_DIRECTORY)
	const existing = await generatedOnDisk(root)
	const removed = [
		...existing.keys(),
	].filter((name) => !(name in rendered))

	await mkdir(directory, {
		recursive: true,
	})

	for (const [name, text] of Object.entries(rendered)) {
		await writeFile(join(directory, name), text)
	}

	for (const name of removed) {
		await rm(join(directory, name))
	}

	return {
		removed,
		written: Object.keys(rendered).sort(),
	}
}

/** The first line where two texts part, 1-indexed. */
function firstDifference(expected: string, actual: string): number {
	const expectedLines = expected.split('\n')
	const actualLines = actual.split('\n')
	const length = Math.max(expectedLines.length, actualLines.length)

	for (let index = 0; index < length; index += 1) {
		if (expectedLines[index] !== actualLines[index]) {
			return index + 1
		}
	}

	return length
}

/**
 * Everything that keeps the workflows from being what the declaration
 * renders, one line each: a workflow missing, edited or left behind, a
 * workflow the generator did not write (`ARC-TOP-9`: every workflow is
 * generated, none is written by hand), and a project folder the declaration
 * does not name or a name with no folder, a native app missing what its
 * jobs run, and a deployable app `infra/infra.ts` does not deploy
 * (`ARC-TOP-10`).
 * Empty when the repository is in sync.
 */
export async function check(
	root: string,
	declaration: PipelineDeclaration,
	infra?: InfraDeclaration,
): Promise<string[]> {
	const problems: string[] = []
	const rendered = renderWorkflows(declaration, infra)
	const onDiskWorkflows = await workflowsOnDisk(root)
	const existing = await generatedOnDisk(root)

	for (const [name, text] of Object.entries(rendered)) {
		const path = `${WORKFLOWS_DIRECTORY}/${name}`
		const onDisk = await readFile(join(root, path), 'utf8').catch(
			() => undefined,
		)

		if (onDisk === undefined) {
			problems.push(`${path}: missing — run pnpm pipeline:generate`)
			continue
		}

		if (onDisk !== text) {
			problems.push(
				`${path}: differs from what pipeline/pipeline.ts and infra/infra.ts render from line ${firstDifference(text, onDisk)} — never edit it by hand; change a declaration and run pnpm pipeline:generate`,
			)
		}
	}

	for (const name of existing.keys()) {
		const stale = !(name in rendered)

		if (stale) {
			problems.push(
				`${WORKFLOWS_DIRECTORY}/${name}: generated, but the declaration no longer renders it — run pnpm pipeline:generate`,
			)
		}
	}

	for (const [name, text] of onDiskWorkflows) {
		const handWritten = !isGenerated(text) && !(name in rendered)

		if (handWritten) {
			problems.push(
				`${WORKFLOWS_DIRECTORY}/${name}: not generated — every workflow comes from pipeline/pipeline.ts; declare what it runs there and delete this file`,
			)
		}
	}

	const declared = new Set(declaredDirectories(declaration))
	const present = await workspaceDirectories(root)

	for (const directory of present) {
		if (!declared.has(directory)) {
			problems.push(
				`${directory}: has no pipeline — add it to pipeline/pipeline.ts`,
			)
		}
	}

	for (const directory of declared) {
		if (!present.includes(directory)) {
			problems.push(
				`pipeline/pipeline.ts: declares ${directory}, which is not a project folder (no package.json)`,
			)
		}
	}

	// Only a job reads these scripts, and a project that is off has none.
	const enabled = enabledProjects(declaration)

	problems.push(...(await testScriptProblems(root, enabled)))
	problems.push(...(await e2eScriptProblems(root, enabled)))
	problems.push(...(await nativeAppProblems(root, enabled)))
	problems.push(...(await composeProblems(root, enabled)))
	problems.push(...infraCoverageProblems(declaration, infra))

	return problems
}

/** The image each declared service runs, as a compose file names it. */
const SERVICE_IMAGES = {
	dynamodb: 'amazon/dynamodb-local',
	floci: 'floci/floci',
	postgres: 'postgres',
	redis: 'valkey/valkey',
} as const

/**
 * The tag a compose file's `image:` line pins for an image: with or without
 * a registry in front (`docker.io/`), quoted or not, with or without a
 * digest after it (`@sha256:…`).
 */
function composeTag(compose: string, image: string): string | undefined {
	const escaped = image.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')
	const line = new RegExp(
		`^\\s*image:\\s*['"]?(?:[a-z0-9.-]+(?::[0-9]+)?/)?${escaped}:([A-Za-z0-9][A-Za-z0-9._-]*)(?:@sha256:[a-f0-9]+)?['"]?\\s*(?:#.*)?$`,
		'mu',
	)

	return line.exec(compose)?.[1]
}

/**
 * `services.floci` against the repository's compose, which the E2E Tests
 * run (`pnpm docker:up`): the tag it pins and the script that starts it.
 * A compose that runs Floci while the declaration leaves it out is a
 * problem too, when there is an E2E suite on the local target — a running
 * app always publishes to Floci, and the job would boot without it.
 */
async function composeProblems(
	root: string,
	declaration: PipelineDeclaration,
): Promise<string[]> {
	const compose = await readFile(join(root, COMPOSE_FILE), 'utf8').catch(
		() => undefined,
	)
	const pinned =
		compose === undefined
			? undefined
			: composeTag(compose, SERVICE_IMAGES.floci)
	const declared = declaration.services.floci

	if (declared === undefined) {
		const runsFloci =
			pinned !== undefined && localE2eApps(declaration).length > 0

		return runsFloci
			? [
					`pipeline/pipeline.ts: ${COMPOSE_FILE} runs floci/floci:${pinned}, which a running app publishes to, but services.floci is not declared — the E2E Tests would boot without it; declare floci: '${pinned}'`,
				]
			: []
	}

	const problems: string[] = []

	if (compose === undefined) {
		problems.push(
			`pipeline/pipeline.ts: services.floci is declared, but there is no ${COMPOSE_FILE} — the E2E Tests start Postgres and Floci with pnpm ${LOCAL_SERVICES_SCRIPT}`,
		)
	} else if (pinned !== declared) {
		problems.push(
			`pipeline/pipeline.ts: services.floci is '${declared}', but ${COMPOSE_FILE} ${pinned === undefined ? 'runs no floci/floci image' : `pins floci/floci:${pinned}`} — the E2E Tests run that compose; make the two agree`,
		)
	}

	// On the compose, the E2E Tests run the compose's own services, the unit
	// tests the declared containers: the two must be one version.
	for (const name of [
		'dynamodb',
		'postgres',
		'redis',
	] as const) {
		const declaredTag = declaration.services[name]

		if (compose === undefined || declaredTag === undefined) {
			continue
		}

		const composed = composeTag(compose, SERVICE_IMAGES[name])

		if (composed !== declaredTag) {
			problems.push(
				`pipeline/pipeline.ts: services.${name} is '${declaredTag}', but ${COMPOSE_FILE} ${composed === undefined ? `runs no ${SERVICE_IMAGES[name]} image` : `pins ${SERVICE_IMAGES[name]}:${composed}`} — with Floci declared the E2E Tests run the compose's and a domain's tests the declared one; make the two agree`,
			)
		}
	}

	const scripts = await scriptsOf(root, '.')

	if (typeof scripts?.[LOCAL_SERVICES_SCRIPT] !== 'string') {
		problems.push(
			`package.json: no ${LOCAL_SERVICES_SCRIPT} script — the E2E Tests start the compose with it (services.floci)`,
		)
	}

	return problems
}

type Manifest = {
	scripts: Record<string, unknown>
	version?: unknown
}

/** A project's `package.json`, as far as the pipeline reads it; undefined when it has none to read. */
async function manifestOf(
	root: string,
	directory: string,
): Promise<Manifest | undefined> {
	const text = await readFile(
		join(root, directory, 'package.json'),
		'utf8',
	).catch(() => undefined)

	if (text === undefined) {
		return undefined
	}

	try {
		const manifest = JSON.parse(text) as Partial<Manifest>

		return {
			scripts: manifest.scripts ?? {},
			version: manifest.version,
		}
	} catch {
		// A package.json pnpm cannot read fails the install long before this.
		return {
			scripts: {},
		}
	}
}

/** The scripts of a project's `package.json`; undefined when it has none to read. */
async function scriptsOf(
	root: string,
	directory: string,
): Promise<Record<string, unknown> | undefined> {
	return (await manifestOf(root, directory))?.scripts
}

/** The version both stores take: `<major>.<minor>.<patch>`. */
const STORE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/

/**
 * Each native app against what its jobs run (roadmap 29, §3): the `lint`
 * of Static Checks, the `build:release` of Main's App Build and — unless
 * declared `unitTests: false` — the `test` of Unit Tests, all without
 * `--if-present`; the `native-molda.config.ts` Contract Sync regenerates the
 * client from; and a `version` the stores take, which names the build in
 * the mobile artifacts bucket. A `test` script with `unitTests: false` is
 * a suite CI never runs.
 */
async function nativeAppProblems(
	root: string,
	declaration: PipelineDeclaration,
): Promise<string[]> {
	const problems: string[] = []

	for (const app of nativeApps(declaration)) {
		const manifest = await manifestOf(root, app.directory)

		if (manifest === undefined) {
			continue
		}

		const required: [
			string,
			string,
		][] = [
			[
				NATIVE_SCRIPTS.lint,
				projectJobName('staticChecks', app.name),
			],
			...(app.unitTests
				? [
						[
							NATIVE_SCRIPTS.test,
							projectJobName('unitTests', app.name),
						] as [
							string,
							string,
						],
					]
				: []),
			[
				NATIVE_SCRIPTS.release,
				`Main's ${projectJobName('appBuild', app.name)}`,
			],
		]
		const missing = required.filter(
			([script]) => typeof manifest.scripts[script] !== 'string',
		)

		if (missing.length > 0) {
			problems.push(
				`${app.directory}: a native app whose package.json has no ${missing.map(([script, job]) => `${script} script (${job} runs it)`).join(', no ')} — add ${missing.length === 1 ? 'it' : 'them'} (roadmap 29, §3)`,
			)
		}

		const unrun =
			!app.unitTests &&
			typeof manifest.scripts[NATIVE_SCRIPTS.test] === 'string'

		if (unrun) {
			problems.push(
				`${app.directory}: has a test script, but pipeline/pipeline.ts declares unitTests: false, so CI never runs it — remove unitTests: false`,
			)
		}

		if (!existsSync(join(root, app.directory, MOLDA_CONFIG))) {
			problems.push(
				`${app.directory}: a native app without ${MOLDA_CONFIG} — Contract Sync regenerates its client with native-molda generate; add the config native-molda reads`,
			)
		}

		const version = manifest.version
		const storeVersion =
			typeof version === 'string' && STORE_VERSION.test(version)

		if (!storeVersion) {
			problems.push(
				`${app.directory}: package.json version ${JSON.stringify(version)} — a native app needs <major>.<minor>.<patch>, the version both stores show and its builds are stored under`,
			)
		}
	}

	return problems
}

/**
 * Each domain's coverage script. `Unit Tests · <domain>` runs it without
 * `--if-present`, so a domain without it fails its job: say so here first.
 */
async function testScriptProblems(
	root: string,
	declaration: PipelineDeclaration,
): Promise<string[]> {
	const problems: string[] = []

	for (const domain of [
		...declaration.domains,
	].sort((left, right) => left.name.localeCompare(right.name))) {
		const scripts = await scriptsOf(root, `domains/${domain.name}`)

		if (scripts === undefined) {
			continue
		}

		if (typeof scripts[COVERAGE_SCRIPT] !== 'string') {
			problems.push(
				`domains/${domain.name}: its package.json has no ${COVERAGE_SCRIPT} script — ${projectJobName('unitTests', projectLabel(domain.name))} runs it, unit and database cases with the per-file floor; add "${COVERAGE_SCRIPT}": "vitest run --coverage"`,
			)
		}
	}

	return problems
}

/**
 * Each app's `e2eTests` against its `test:smoke` and `test:e2e:full`: E2E
 * Smoke runs the first after every deploy and E2E Full the second every
 * night, without `--if-present`; an API and a site also need
 * `test:e2e:smoke` and `test:e2e`, the same suite on the local target E2E
 * Tests starts in the job. A declared app missing one fails its job;
 * an app with them declared `e2eTests: false` is a suite no stage ever runs.
 */
async function e2eScriptProblems(
	root: string,
	declaration: PipelineDeclaration,
): Promise<string[]> {
	const problems: string[] = []

	for (const app of [
		...declaration.apps,
	]
		.filter(isWebApp)
		.sort((left, right) => left.name.localeCompare(right.name))) {
		const directory = appDirectory(declaration, app)
		const scripts = await scriptsOf(root, directory)

		if (scripts === undefined) {
			continue
		}

		const present = E2E_SCRIPTS.filter(
			(script) => typeof scripts[script] === 'string',
		)
		const declared = appHasE2eTests(app)

		if (declared && present.length < E2E_SCRIPTS.length) {
			const missing = E2E_SCRIPTS.filter((script) => !present.includes(script))

			problems.push(
				`${directory}: declared with E2E tests, but its package.json has no ${missing.join(' and no ')} script — E2E Smoke and E2E Full would fail; add them, or declare { name: '${app.name}', e2eTests: false } while the app has no E2E suite`,
			)
		}

		const local = appHasLocalE2eTests(app)
		const localMissing = [
			LOCAL_SMOKE_SCRIPT,
			LOCAL_E2E_SCRIPT,
		].filter((script) => typeof scripts[script] !== 'string')

		if (local && localMissing.length > 0) {
			problems.push(
				app.kind === 'api'
					? `${directory}: an API with E2E tests, but its package.json has no ${localMissing.join(' and no ')} script — E2E Tests runs the critical cases (${LOCAL_SMOKE_SCRIPT}) before anything deploys and every case (${LOCAL_E2E_SCRIPT}) at night, on the API started in the job; add it`
					: `${directory}: a site with E2E tests, but its package.json has no ${localMissing.join(' and no ')} script — E2E Tests runs the critical cases (${LOCAL_SMOKE_SCRIPT}) before anything deploys and every case (${LOCAL_E2E_SCRIPT}) at night, on the local target (the API started in the job, the sites previewed); add it`,
			)
		}

		// A `next` app cannot declare them, so there is no flag to remove.
		if (!declared && app.kind !== 'next' && present.length > 0) {
			problems.push(
				`${directory}: has ${present.join(' and ')}, but pipeline/pipeline.ts declares e2eTests: false, so no stage runs them — remove e2eTests: false`,
			)
		}
	}

	return problems
}
