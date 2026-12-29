import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ACME, ACME_NATIVE } from './__fixtures__/declaration.js'
import { ACME_INFRA } from './__fixtures__/infra.js'
import { appHasE2eTests } from './declaration.js'
import { renderWorkflows } from './render.js'
import { check, generate, workspaceDirectories } from './sync.js'

const roots: string[] = []

/** A repository holding exactly the project folders ACME declares. */
function repository(): string {
	const root = mkdtempSync(join(tmpdir(), 'pipeline-sync-'))

	roots.push(root)

	for (const app of ACME.apps) {
		appFolder(root, app.name, appHasE2eTests(app))
	}

	for (const directory of ACME.packages.map(
		(entry) => `packages/${entry.name}`,
	)) {
		mkdirSync(join(root, directory), {
			recursive: true,
		})
		writeFileSync(join(root, directory, 'package.json'), '{}')
	}

	for (const domain of ACME.domains) {
		domainFolder(root, domain.name, true)
	}

	// Folders only, like packages/mobile-ui: not a project yet.
	mkdirSync(join(root, 'packages/mobile-ui/ios'), {
		recursive: true,
	})

	return root
}

/** An app folder, with or without the scripts its E2E jobs run. */
function appFolder(root: string, name: string, e2eScripts: boolean): void {
	mkdirSync(join(root, 'apps', name), {
		recursive: true,
	})
	writeFileSync(
		join(root, 'apps', name, 'package.json'),
		JSON.stringify({
			scripts: e2eScripts
				? {
						'test:e2e': 'vitest run --config vitest.e2e.config.ts',
						'test:e2e:full': 'vitest run --config vitest.e2e.full.config.ts',
						'test:e2e:smoke': 'vitest run --config vitest.e2e.smoke.config.ts',
						'test:smoke': 'vitest run --config vitest.smoke.config.ts',
					}
				: {},
		}),
	)
}

/** A domain folder, with or without the script its Unit Tests job runs. */
function domainFolder(
	root: string,
	name: string,
	coverageScript: boolean,
): void {
	mkdirSync(join(root, 'domains', name), {
		recursive: true,
	})
	writeFileSync(
		join(root, 'domains', name, 'package.json'),
		JSON.stringify({
			scripts: {
				test: 'vitest run',
				...(coverageScript
					? {
							'test:coverage': 'vitest run --coverage',
						}
					: {}),
			},
		}),
	)
}

const WORKFLOW = '.github/workflows/pull-request.yml'

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	}
})

describe('generate and check', () => {
	it('writes the workflows, and a fresh generate is in sync', async () => {
		const root = repository()

		expect(await generate(root, ACME, ACME_INFRA)).toEqual({
			removed: [],
			written: [
				'main.yml',
				'nightly.yml',
				'pull-request.yml',
				'release.yml',
				'rollback.yml',
			],
		})
		expect(await readFile(join(root, WORKFLOW), 'utf8')).toBe(
			renderWorkflows(ACME, ACME_INFRA)['pull-request.yml'],
		)
		expect(await check(root, ACME, ACME_INFRA)).toEqual([])
	})

	it('fails on a hand edit, naming the file and the first line that differs', async () => {
		const root = repository()

		await generate(root, ACME, ACME_INFRA)

		const path = join(root, WORKFLOW)
		const text = await readFile(path, 'utf8')
		const edited = text.replace('timeout-minutes: 15', 'timeout-minutes: 60')

		expect(edited).not.toBe(text)
		await writeFile(path, edited)

		const problems = await check(root, ACME, ACME_INFRA)

		expect(problems).toHaveLength(1)
		expect(problems[0]).toMatch(
			/^\.github\/workflows\/pull-request\.yml: differs from what pipeline\/pipeline\.ts and infra\/infra\.ts render from line \d+/,
		)

		await generate(root, ACME, ACME_INFRA)
		expect(await check(root, ACME, ACME_INFRA)).toEqual([])
	})

	it('fails when the declaration changed and nobody regenerated', async () => {
		const root = repository()

		await generate(root, ACME, ACME_INFRA)

		const problems = await check(
			root,
			{
				...ACME,
				node: '26',
			},
			ACME_INFRA,
		)

		expect(problems).toEqual([
			expect.stringContaining('pull-request.yml: differs'),
			expect.stringContaining('main.yml: differs'),
			expect.stringContaining('release.yml: differs'),
			expect.stringContaining('nightly.yml: differs'),
			expect.stringContaining('rollback.yml: differs'),
		])
	})

	it('fails when a workflow is missing', async () => {
		expect(await check(repository(), ACME, ACME_INFRA)).toEqual(
			[
				'pull-request.yml',
				'main.yml',
				'release.yml',
				'nightly.yml',
				'rollback.yml',
			].map(
				(file) =>
					`.github/workflows/${file}: missing — run pnpm pipeline:generate`,
			),
		)
	})

	it('names a project folder without a pipeline, and a declared folder that is not there', async () => {
		const root = repository()

		mkdirSync(join(root, 'apps/partner'))
		writeFileSync(join(root, 'apps/partner/package.json'), '{}')
		await generate(root, ACME, ACME_INFRA)

		expect(
			await check(
				root,
				{
					...ACME,
					domains: [
						{
							name: 'iam',
						},
						{
							name: 'order',
						},
					],
				},
				ACME_INFRA,
			),
		).toEqual([
			expect.stringContaining('pull-request.yml: differs'),
			expect.stringContaining('main.yml: differs'),
			expect.stringContaining('nightly.yml: differs'),
			'apps/partner: has no pipeline — add it to pipeline/pipeline.ts',
			'pipeline/pipeline.ts: declares domains/order, which is not a project folder (no package.json)',
		])
	})

	it('removes a generated workflow the declaration no longer renders, and leaves a hand-written one on disk', async () => {
		const root = repository()
		const workflows = join(root, '.github/workflows')

		mkdirSync(workflows, {
			recursive: true,
		})
		writeFileSync(
			join(workflows, 'old.yml'),
			'# generated — do not edit\nname: Old\n',
		)
		writeFileSync(join(workflows, 'mine.yml'), 'name: Mine\n')
		writeFileSync(join(workflows, 'notes.txt'), 'not a workflow\n')

		expect(await check(root, ACME, ACME_INFRA)).toContain(
			'.github/workflows/old.yml: generated, but the declaration no longer renders it — run pnpm pipeline:generate',
		)
		expect((await generate(root, ACME, ACME_INFRA)).removed).toEqual([
			'old.yml',
		])
		expect(await readFile(join(workflows, 'mine.yml'), 'utf8')).toBe(
			'name: Mine\n',
		)
	})

	it('fails on a workflow without the generated header, and passes once it is gone', async () => {
		const root = repository()
		const workflows = join(root, '.github/workflows')

		await generate(root, ACME, ACME_INFRA)
		writeFileSync(join(workflows, 'mine.yml'), 'name: Mine\n')
		writeFileSync(join(workflows, 'other.yaml'), 'name: Other\n')
		writeFileSync(join(workflows, 'notes.txt'), 'not a workflow\n')

		expect(await check(root, ACME, ACME_INFRA)).toEqual([
			'.github/workflows/mine.yml: not generated — every workflow comes from pipeline/pipeline.ts; declare what it runs there and delete this file',
			'.github/workflows/other.yaml: not generated — every workflow comes from pipeline/pipeline.ts; declare what it runs there and delete this file',
		])

		rmSync(join(workflows, 'mine.yml'))
		rmSync(join(workflows, 'other.yaml'))
		expect(await check(root, ACME, ACME_INFRA)).toEqual([])
	})

	it('holds each app to its declared E2E tests: the jobs need both scripts, and scripts are never left unrun', async () => {
		const root = repository()

		const declaration = {
			...ACME,
			apps: ACME.apps.map((app) =>
				app.name === 'customer'
					? {
							...app,
							e2eTests: false,
						}
					: app,
			),
		}

		appFolder(root, 'api', false)
		appFolder(root, 'console', false)
		appFolder(root, 'customer', true)

		await generate(root, declaration, ACME_INFRA)

		expect(await check(root, declaration, ACME_INFRA)).toEqual([
			"apps/api: declared with E2E tests, but its package.json has no test:smoke and no test:e2e:full script — E2E Smoke and E2E Full would fail; add them, or declare { name: 'api', e2eTests: false } while the app has no E2E suite",
			'apps/api: an API with E2E tests, but its package.json has no test:e2e:smoke and no test:e2e script — E2E Tests runs the critical cases (test:e2e:smoke) before anything deploys and every case (test:e2e) at night, on the API started in the job; add it',
			"apps/console: declared with E2E tests, but its package.json has no test:smoke and no test:e2e:full script — E2E Smoke and E2E Full would fail; add them, or declare { name: 'console', e2eTests: false } while the app has no E2E suite",
			'apps/console: a site with E2E tests, but its package.json has no test:e2e:smoke and no test:e2e script — E2E Tests runs the critical cases (test:e2e:smoke) before anything deploys and every case (test:e2e) at night, on the local target (the API started in the job, the sites previewed); add it',
			'apps/customer: has test:smoke and test:e2e:full, but pipeline/pipeline.ts declares e2eTests: false, so no stage runs them — remove e2eTests: false',
		])
	})

	it("holds each native app to what its jobs run: lint, test, build:release, native-molda's config and a store version", async () => {
		const root = repository()
		const nativeApp = (
			name: string,
			manifest: Record<string, unknown>,
			moldaConfig: boolean,
		) => {
			mkdirSync(join(root, 'apps', name), {
				recursive: true,
			})
			writeFileSync(
				join(root, 'apps', name, 'package.json'),
				JSON.stringify(manifest),
			)

			if (moldaConfig) {
				writeFileSync(
					join(root, 'apps', name, 'native-molda.config.ts'),
					'export default {}\n',
				)
			} else {
				rmSync(join(root, 'apps', name, 'native-molda.config.ts'), {
					force: true,
				})
			}
		}
		const scripts = {
			'build:release': 'xcodebuild archive …',
			lint: 'xcodebuild build …',
			test: 'swift test …',
		}

		nativeApp(
			'customer-ios',
			{
				scripts,
				version: '1.4.0',
			},
			true,
		)
		nativeApp(
			'customer-android',
			{
				scripts,
				version: '1.4.0',
			},
			true,
		)
		await generate(root, ACME_NATIVE, ACME_INFRA)

		// The whole set: nothing asked of an app that has it all.
		expect(await check(root, ACME_NATIVE, ACME_INFRA)).toEqual([])

		nativeApp(
			'customer-ios',
			{
				scripts: {
					test: 'swift test …',
				},
				version: '1.4',
			},
			false,
		)
		nativeApp(
			'customer-android',
			{
				scripts,
				version: '1.4.0',
			},
			true,
		)

		const declaration = {
			...ACME_NATIVE,
			apps: ACME_NATIVE.apps.map((app) =>
				app.name === 'customer-android'
					? {
							...app,
							unitTests: false,
						}
					: app,
			),
		}

		await generate(root, declaration, ACME_INFRA)

		expect(await check(root, declaration, ACME_INFRA)).toEqual([
			'apps/customer-android: has a test script, but pipeline/pipeline.ts declares unitTests: false, so CI never runs it — remove unitTests: false',
			"apps/customer-ios: a native app whose package.json has no lint script (Static Checks · customer-ios runs it), no build:release script (Main's App Build · customer-ios runs it) — add them (roadmap 29, §3)",
			'apps/customer-ios: a native app without native-molda.config.ts — Contract Sync regenerates its client with native-molda generate; add the config native-molda reads',
			'apps/customer-ios: package.json version "1.4" — a native app needs <major>.<minor>.<patch>, the version both stores show and its builds are stored under',
		])
	})

	it('asks a native app for no E2E script and no infra entry', async () => {
		const root = repository()

		mkdirSync(join(root, 'apps/customer-ios'), {
			recursive: true,
		})
		writeFileSync(
			join(root, 'apps/customer-ios/package.json'),
			JSON.stringify({
				scripts: {
					'build:release': 'xcodebuild archive …',
					lint: 'xcodebuild build …',
					test: 'swift test …',
				},
				version: '1.0.0',
			}),
		)
		writeFileSync(
			join(root, 'apps/customer-ios/native-molda.config.ts'),
			'export default {}\n',
		)

		const declaration = {
			...ACME,
			apps: [
				...ACME.apps,
				{
					identifier: 'com.acme.customer',
					kind: 'ios' as const,
					name: 'customer-ios',
				},
			],
		}

		await generate(root, declaration, ACME_INFRA)

		expect(await check(root, declaration, ACME_INFRA)).toEqual([])
	})

	it('holds an API to the local target too: E2E Tests needs test:e2e:smoke and test:e2e beside the stage scripts', async () => {
		const root = repository()

		mkdirSync(join(root, 'apps', 'api'), {
			recursive: true,
		})
		writeFileSync(
			join(root, 'apps', 'api', 'package.json'),
			JSON.stringify({
				scripts: {
					'test:e2e:full': 'vitest run --config vitest.e2e.full.config.ts',
					'test:smoke': 'vitest run --config vitest.smoke.config.ts',
				},
			}),
		)

		await generate(root, ACME, ACME_INFRA)

		expect(await check(root, ACME, ACME_INFRA)).toContain(
			'apps/api: an API with E2E tests, but its package.json has no test:e2e:smoke and no test:e2e script — E2E Tests runs the critical cases (test:e2e:smoke) before anything deploys and every case (test:e2e) at night, on the API started in the job; add it',
		)
	})

	it('holds services.redis to the Valkey the compose runs', async () => {
		const root = repository()
		const declaration = {
			...ACME,
			services: {
				floci: '2.5.0-compat',
				postgres: '16-alpine',
				redis: '9.1.4-alpine',
			},
		}
		const writeCompose = (redis: string) =>
			writeFileSync(
				join(root, 'docker-compose.yml'),
				`services:\n  postgres:\n    image: postgres:16-alpine\n  floci:\n    image: floci/floci:2.5.0-compat\n  valkey:\n    image: ${redis}\n`,
			)

		writeFileSync(
			join(root, 'package.json'),
			JSON.stringify({
				scripts: {
					'docker:up': 'docker compose up -d --wait',
				},
			}),
		)
		await generate(root, declaration, ACME_INFRA)
		writeCompose('valkey/valkey:9.1.4-alpine')

		expect(await check(root, declaration, ACME_INFRA)).toEqual([])

		writeCompose('redis:9.1.4-alpine')

		expect(await check(root, declaration, ACME_INFRA)).toEqual([
			"pipeline/pipeline.ts: services.redis is '9.1.4-alpine', but docker-compose.yml runs no valkey/valkey image — with Floci declared the E2E Tests run the compose's and a domain's tests the declared one; make the two agree",
		])
	})

	it('holds services.floci to the compose the E2E Tests run: the tag it pins and the script that starts it', async () => {
		const ON_FLOCI = {
			...ACME,
			services: {
				...ACME.services,
				floci: '2.5.0-compat',
			},
		}
		const compose = (tag: string, postgres = '16-alpine') =>
			[
				'services:',
				'  postgres:',
				`    image: postgres:${postgres}`,
				'  floci:',
				`    image: floci/floci:${tag}`,
				'',
			].join('\n')
		const root = repository()

		await generate(root, ON_FLOCI, ACME_INFRA)

		expect(await check(root, ON_FLOCI, ACME_INFRA)).toEqual([
			'pipeline/pipeline.ts: services.floci is declared, but there is no docker-compose.yml — the E2E Tests start Postgres and Floci with pnpm docker:up',
			'package.json: no docker:up script — the E2E Tests start the compose with it (services.floci)',
		])

		writeFileSync(join(root, 'docker-compose.yml'), compose('2.4.0-compat'))
		writeFileSync(
			join(root, 'package.json'),
			JSON.stringify({
				scripts: {
					'docker:up': 'docker compose up -d --wait',
				},
			}),
		)

		expect(await check(root, ON_FLOCI, ACME_INFRA)).toEqual([
			"pipeline/pipeline.ts: services.floci is '2.5.0-compat', but docker-compose.yml pins floci/floci:2.4.0-compat — the E2E Tests run that compose; make the two agree",
		])

		writeFileSync(join(root, 'docker-compose.yml'), compose('2.5.0-compat'))

		expect(await check(root, ON_FLOCI, ACME_INFRA)).toEqual([])

		// A registry in front and a digest after the tag are the same pin.
		writeFileSync(
			join(root, 'docker-compose.yml'),
			"services:\n  postgres:\n    image: docker.io/postgres:16-alpine\n  floci:\n    image: 'docker.io/floci/floci:2.5.0-compat@sha256:0123abcd'\n",
		)

		expect(await check(root, ON_FLOCI, ACME_INFRA)).toEqual([])

		// The E2E Tests run the compose's Postgres, a domain's tests the declared one.
		writeFileSync(
			join(root, 'docker-compose.yml'),
			compose('2.5.0-compat', '17-alpine'),
		)

		expect(await check(root, ON_FLOCI, ACME_INFRA)).toEqual([
			"pipeline/pipeline.ts: services.postgres is '16-alpine', but docker-compose.yml pins postgres:17-alpine — with Floci declared the E2E Tests run the compose's and a domain's tests the declared one; make the two agree",
		])
	})

	it('asks for services.floci when the compose runs Floci and an E2E suite runs on the local target', async () => {
		const root = repository()

		writeFileSync(
			join(root, 'docker-compose.yml'),
			"services:\n  floci:\n    image: 'floci/floci:2.5.0-compat'\n",
		)
		await generate(root, ACME, ACME_INFRA)

		expect(await check(root, ACME, ACME_INFRA)).toEqual([
			"pipeline/pipeline.ts: docker-compose.yml runs floci/floci:2.5.0-compat, which a running app publishes to, but services.floci is not declared — the E2E Tests would boot without it; declare floci: '2.5.0-compat'",
		])
	})

	it('holds a site to the local target too: its E2E Tests needs test:e2e:smoke and test:e2e beside the stage scripts', async () => {
		const root = repository()

		mkdirSync(join(root, 'apps', 'console'), {
			recursive: true,
		})
		writeFileSync(
			join(root, 'apps', 'console', 'package.json'),
			JSON.stringify({
				scripts: {
					'test:e2e:full': 'playwright test --project=stage-full',
					'test:smoke': 'playwright test --project=stage-smoke',
				},
			}),
		)

		await generate(root, ACME, ACME_INFRA)

		expect(await check(root, ACME, ACME_INFRA)).toContain(
			'apps/console: a site with E2E tests, but its package.json has no test:e2e:smoke and no test:e2e script — E2E Tests runs the critical cases (test:e2e:smoke) before anything deploys and every case (test:e2e) at night, on the local target (the API started in the job, the sites previewed); add it',
		)
	})

	it('holds each domain to the coverage script its Unit Tests job runs', async () => {
		const root = repository()

		domainFolder(root, 'order', false)
		domainFolder(root, 'billing', true)

		const declaration = {
			...ACME,
			domains: [
				...ACME.domains,
				{
					name: 'order',
				},
				{
					name: 'billing',
				},
			],
		}

		await generate(root, declaration, ACME_INFRA)

		expect(await check(root, declaration, ACME_INFRA)).toEqual([
			'domains/order: its package.json has no test:coverage script — Unit Tests · order runs it, unit and database cases with the per-file floor; add "test:coverage": "vitest run --coverage"',
		])

		domainFolder(root, 'order', true)
		expect(await check(root, declaration, ACME_INFRA)).toEqual([])
	})

	it('renders only the Pull Request without infra/infra.ts, and asks for it while an app is deployable', async () => {
		const root = repository()

		expect(await generate(root, ACME)).toEqual({
			removed: [],
			written: [
				'pull-request.yml',
			],
		})
		expect(await check(root, ACME)).toEqual([
			'infra/infra.ts: missing — apps/api, apps/auth, apps/backoffice, apps/blueprint, apps/console, apps/customer are deployable and nothing deploys them; declare them with defineInfra',
		])
		expect(
			await check(root, {
				...ACME,
				apps: [],
			}),
		).toEqual([
			expect.stringContaining('pull-request.yml: differs'),
			'apps/api: has no pipeline — add it to pipeline/pipeline.ts',
			'apps/auth: has no pipeline — add it to pipeline/pipeline.ts',
			'apps/backoffice: has no pipeline — add it to pipeline/pipeline.ts',
			'apps/blueprint: has no pipeline — add it to pipeline/pipeline.ts',
			'apps/console: has no pipeline — add it to pipeline/pipeline.ts',
			'apps/customer: has no pipeline — add it to pipeline/pipeline.ts',
		])
	})

	it('holds every deployable app to its infra entry, and every entry to a declared app of the same kind (ARC-TOP-10)', async () => {
		const root = repository()
		const { console: _console, ...sites } = ACME_INFRA.sites
		const infra = {
			...ACME_INFRA,
			project: 'other',
			sites: {
				...sites,
				partner: {
					...sites.auth,
					app: 'partner',
					signIn: false,
					subdomain: 'partner',
				},
			},
		}

		expect(
			(
				await check(
					root,
					{
						...ACME,
						apps: ACME.apps.map((app) =>
							app.name === 'customer'
								? {
										...app,
										kind: 'workers' as const,
									}
								: app,
						),
					},
					infra,
				)
			).filter((problem) => problem.startsWith('infra/infra.ts')),
		).toEqual([
			'infra/infra.ts: project other differs from pipeline/pipeline.ts (acme) — one project, one name',
			'infra/infra.ts: apps/console (spa) is not deployed — add it as sites: { <name>: site({ … }) }',
			'infra/infra.ts: deploys apps/customer as spa, but pipeline/pipeline.ts declares it workers',
			'infra/infra.ts: deploys apps/partner, which pipeline/pipeline.ts does not declare',
		])
	})

	it('lists only folders that hold a package.json', async () => {
		const root = repository()

		expect(await workspaceDirectories(root)).not.toContain('packages/mobile-ui')
		expect(await workspaceDirectories(join(root, 'nowhere'))).toEqual([])
	})

	it('reads the docs app from the blueprint at the root, and lists that folder as a project', async () => {
		const root = repository()
		const docs = ACME.apps.find((app) => app.kind === 'docs')

		expect(docs).toBeDefined()

		rmSync(join(root, 'apps', docs?.name ?? ''), {
			force: true,
			recursive: true,
		})
		mkdirSync(join(root, 'blueprint'))
		writeFileSync(join(root, 'blueprint', 'package.json'), '{}')

		const atRoot = {
			...ACME,
			blueprint: 'blueprint',
		}

		expect(await workspaceDirectories(root)).toContain('blueprint')
		expect(await workspaceDirectories(root)).not.toContain(`apps/${docs?.name}`)

		await generate(root, atRoot, ACME_INFRA)

		expect(await check(root, atRoot, ACME_INFRA)).toEqual([])
		expect(await readFile(join(root, WORKFLOW), 'utf8')).toContain(
			'pnpm --filter ./blueprint run build',
		)
		expect(await check(root, ACME, ACME_INFRA)).toContain(
			`pipeline/pipeline.ts: declares apps/${docs?.name}, which is not a project folder (no package.json)`,
		)
	})
})
