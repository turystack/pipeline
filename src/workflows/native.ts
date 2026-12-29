import type { MobilePlatform, Stage } from '@turystack/infra'

import { stageEnvironment } from './deploy.js'
import { AFFECTED, affected, NONE_FAILED } from './pull-request.js'
import {
	ACTIONS,
	assumeRole,
	job,
	MACOS_RUNNER,
	OIDC_PERMISSIONS,
	RUNNER,
	setupSteps,
} from './steps.js'

import {
	isCheckEnabled,
	MOLDA_CONFIG,
	NATIVE_BUILD_VARIABLES,
	NATIVE_RELEASE_DIRECTORY,
	NATIVE_SCRIPTS,
	type NativeTarget,
	nativeApps,
	nativeStageIdentifier,
	type PipelineDeclaration,
} from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { projectJobName } from '../names.js'
import type { YamlMap } from '../yaml.js'

/**
 * How long a native job may run: an iOS job boots a simulator for its UI
 * tests, an archive and its export take minutes.
 */
export const NATIVE_TIMEOUT_MINUTES = 45

/** The JDK an Android app builds with: Android Studio's own. */
export const JAVA_VERSION = '21'

/** The number a run gives its native build, in the bucket and the store alike. */
const RUN_NUMBER = '${{ github.run_number }}'

/** The runner of a platform: macOS for iOS, Linux for Android. */
function runnerOf(app: NativeTarget): string {
	return app.platform === 'ios' ? MACOS_RUNNER : RUNNER
}

/**
 * Whether the app or the contract it reads changed: its own folder, or the
 * API's, where the OpenAPI documents native-molda reads live (roadmap 29, §3).
 */
function nativeAffected(
	declaration: PipelineDeclaration,
	app: NativeTarget,
): string {
	const api = declaration.apps.find((entry) => entry.kind === 'api')

	return [
		app.directory,
		...(api
			? [
					`apps/${api.name}`,
				]
			: []),
	]
		.map((directory) => affected(directory))
		.join(' || ')
}

/**
 * The checkout, pnpm and Node of every job — native-molda and the app's scripts
 * run through pnpm — and the platform's toolchain: on Android the JDK,
 * Gradle's caches kept by its files; on iOS the Swift packages' cache, kept
 * by the app's `Package.resolved`. Xcode is the macOS runner's.
 */
function nativeSetupSteps(
	declaration: PipelineDeclaration,
	app: NativeTarget,
): YamlMap[] {
	return [
		...setupSteps(declaration),
		app.platform === 'android'
			? {
					name: 'Install Java',
					uses: ACTIONS.setupJava,
					with: {
						cache: 'gradle',
						distribution: 'temurin',
						'java-version': JAVA_VERSION,
					},
				}
			: {
					name: 'Cache Swift Packages',
					uses: ACTIONS.cache,
					with: {
						key: `swift-packages-${app.id}-\${{ hashFiles('${app.directory}/**/Package.resolved') }}`,
						path: '~/Library/Caches/org.swift.swiftpm',
						'restore-keys': `swift-packages-${app.id}-`,
					},
				},
	]
}

/**
 * The client native-molda generates, regenerated from the app's `native-molda.config.ts`
 * and compared with the committed one: untracked files count, so a new
 * file nobody committed fails as surely as a changed one.
 */
function nativeContractSync(app: NativeTarget): string {
	return [
		`pnpm --filter ./${app.directory} exec native-molda generate --config ${MOLDA_CONFIG}`,
		`changes="$(git status --porcelain --untracked-files=all -- ${app.directory})"`,
		'if [ -n "$changes" ]; then',
		`  echo "::error::The native client of ${app.directory} is out of date: run native-molda generate there and commit what it writes."`,
		'  echo "$changes"',
		'  exit 1',
		'fi',
	].join('\n')
}

/** A script of the app's `package.json`, run in its folder. */
function nativeScript(app: NativeTarget, script: string): string {
	return `pnpm --filter ./${app.directory} run ${script}`
}

/**
 * `Static Checks · <app>`: steps 1 and 2 of roadmap 29, §3 — the contract
 * in sync (`native-molda generate`, an empty diff), then the app's `lint`.
 */
function nativeStaticChecksJob(
	declaration: PipelineDeclaration,
	app: NativeTarget,
): YamlMap {
	return job({
		if: `\${{ ${nativeAffected(declaration, app)} }}`,
		name: projectJobName('staticChecks', app.name),
		needs: [
			AFFECTED,
		],
		'runs-on': runnerOf(app),
		steps: [
			...nativeSetupSteps(declaration, app),
			{
				name: 'Contract Sync',
				run: nativeContractSync(app),
			},
			{
				name: 'Lint',
				run: nativeScript(app, NATIVE_SCRIPTS.lint),
			},
		],
		'timeout-minutes': NATIVE_TIMEOUT_MINUTES,
	})
}

/**
 * `Unit Tests · <app>`: step 3 of roadmap 29, §3 — the app's `test`.
 * `gated`: only when the app or the API changed — the Nightly runs every
 * app, so it writes them ungated.
 */
function nativeUnitTestsJob(
	declaration: PipelineDeclaration,
	app: NativeTarget,
	gated: boolean,
): YamlMap {
	return job({
		if: gated ? `\${{ ${nativeAffected(declaration, app)} }}` : undefined,
		name: projectJobName('unitTests', app.name),
		needs: [
			gated ? AFFECTED : 'setup',
		],
		'runs-on': runnerOf(app),
		steps: [
			...nativeSetupSteps(declaration, app),
			{
				name: 'Unit Tests',
				run: nativeScript(app, NATIVE_SCRIPTS.test),
			},
		],
		'timeout-minutes': NATIVE_TIMEOUT_MINUTES,
	})
}

/**
 * The checks of every native app a pull request and a push to the base
 * branch share, each run only when the app or the API changed, and their
 * ids. They gate no web job: an iOS runner is the slowest of the run.
 */
export function nativeCheckJobs(declaration: PipelineDeclaration): {
	checks: Map<string, string[]>
	jobs: YamlMap
} {
	const jobs: YamlMap = {}
	const checks = new Map<string, string[]>()

	for (const app of nativeApps(declaration)) {
		const ids = [
			`static-checks-${app.id}`,
		]

		jobs[`static-checks-${app.id}`] = nativeStaticChecksJob(declaration, app)

		if (app.unitTests && isCheckEnabled(declaration, 'unitTests')) {
			jobs[`unit-tests-${app.id}`] = nativeUnitTestsJob(declaration, app, true)
			ids.push(`unit-tests-${app.id}`)
		}

		checks.set(app.id, ids)
	}

	return {
		checks,
		jobs,
	}
}

/** The Ruby fastlane runs on: fastlane 2.241 needs 3.2 or later. */
export const RUBY_VERSION = '3.3'

/**
 * The fastlane every store upload runs: 2.241.2, published on RubyGems on
 * 2026-10-26 — the newest release at least two weeks old on 2026-11-24
 * (2.242.0 came out on 2026-11-16). Installed with `gem install` on the
 * runner: the repository has no Gemfile, and a Gemfile.lock nobody resolved
 * would pin nothing; its own dependencies resolve within fastlane's
 * constraints at install time.
 */
export const FASTLANE_VERSION = '2.241.2'

/** The step that sends a stage's build to the store, by stage and platform. */
const PUBLISH_STEPS: Partial<Record<Stage, Record<MobilePlatform, string>>> = {
	dev: {
		android: 'Upload To Play Internal Track',
		ios: 'Upload To TestFlight',
	},
	prd: {
		android: 'Upload To Play Production Draft',
		ios: 'Submit For App Review',
	},
}

/** How long a build that also goes to a store may run: the upload and the hand-over take minutes more. */
const PUBLISH_TIMEOUT_MINUTES = 60

/**
 * The release of one native app for one stage — steps 4 to 6 of roadmap
 * 29, §3, built per stage from the run's commit because a native binary
 * carries its stage's config. Under the stage's deploy role: the stage's
 * API address from its SSM, the app's signing for that stage
 * (`turystack-infra mobile signing`), `build:release` with the run's
 * number, the stage and the stage's identifier, the files it wrote in
 * `release/` stored once under `<stage>/<platform>/<version>+<run number>/`
 * (`turystack-infra mobile upload`); then, for `dev` and `prd`, fastlane
 * sends the build to the store (`turystack-infra mobile publish`): `dev`
 * to TestFlight and the Play internal track, `prd` to App Store review and
 * a draft on the Play production track. `stg` is stored, never published.
 */
export function nativeReleaseJob(options: {
	app: NativeTarget
	declaration: PipelineDeclaration
	if?: string
	infra: InfraDeclaration
	needs: string[]
	/** `Staging `, `Production ` in the Release; nothing in Main. */
	prefix: string
	stage: Stage
}): YamlMap {
	const { app, declaration, infra, stage } = options
	const platform = `--app ${app.name} --platform ${app.platform}`
	const identifier = nativeStageIdentifier(app.identifier, stage)
	const publish = PUBLISH_STEPS[stage]?.[app.platform]

	return job({
		environment: stage,
		if: options.if,
		name: `${options.prefix}${projectJobName('appBuild', app.name)}`,
		needs: options.needs.length > 0 ? options.needs : undefined,
		permissions: OIDC_PERMISSIONS,
		'runs-on': runnerOf(app),
		steps: [
			...nativeSetupSteps(declaration, app),
			assumeRole(infra, stage),
			...stageEnvironment(stage, [
				NATIVE_BUILD_VARIABLES.apiUrl,
			]),
			{
				name: 'Install Signing',
				run: `pnpm exec turystack-infra mobile signing --stage ${stage} ${platform}`,
			},
			{
				env: {
					[NATIVE_BUILD_VARIABLES.appIdentifier]: identifier,
					[NATIVE_BUILD_VARIABLES.buildNumber]: RUN_NUMBER,
					[NATIVE_BUILD_VARIABLES.stage]: stage,
				},
				name: 'App Build',
				run: nativeScript(app, NATIVE_SCRIPTS.release),
			},
			{
				name: 'Store Mobile Artifact',
				run: `pnpm exec turystack-infra mobile upload --stage ${stage} ${platform} --build ${RUN_NUMBER} --from ${app.directory}/${NATIVE_RELEASE_DIRECTORY}`,
			},
			...(publish
				? [
						{
							name: 'Install Ruby',
							uses: ACTIONS.setupRuby,
							with: {
								'ruby-version': RUBY_VERSION,
							},
						},
						{
							name: 'Install Fastlane',
							run: `gem install fastlane --version ${FASTLANE_VERSION} --no-document`,
						},
						{
							name: publish,
							run: `pnpm exec turystack-infra mobile publish --stage ${stage} ${platform} --identifier ${identifier} --from ${app.directory}/${NATIVE_RELEASE_DIRECTORY}`,
						},
					]
				: []),
		],
		'timeout-minutes': publish
			? PUBLISH_TIMEOUT_MINUTES
			: NATIVE_TIMEOUT_MINUTES,
	})
}

/**
 * `App Build · <app>` in Main: the `dev` release of an app changed — or of
 * the API whose contract it reads — after its own checks and the
 * repository's, sent to the stores' testers.
 */
export function nativeAppBuildJob(options: {
	app: NativeTarget
	checks: string[]
	declaration: PipelineDeclaration
	infra: InfraDeclaration
}): YamlMap {
	return nativeReleaseJob({
		app: options.app,
		declaration: options.declaration,
		if: `\${{ ${NONE_FAILED} && (${nativeAffected(options.declaration, options.app)}) }}`,
		infra: options.infra,
		needs: options.checks,
		prefix: '',
		stage: 'dev',
	})
}

/** Every native app's `Unit Tests · <app>` of the Nightly: each one, changed or not. */
export function nightlyNativeJobs(declaration: PipelineDeclaration): YamlMap {
	const jobs: YamlMap = {}

	for (const app of nativeApps(declaration).filter(
		(entry) => entry.unitTests,
	)) {
		jobs[`unit-tests-${app.id}`] = nativeUnitTestsJob(declaration, app, false)
	}

	return jobs
}
