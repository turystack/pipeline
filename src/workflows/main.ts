import { apiArchitecture, buildStage, isDeclaredStage } from '@turystack/infra'

import { deployJobs, storeArtifactSteps } from './deploy.js'
import { nativeAppBuildJob, nativeCheckJobs } from './native.js'
import { NOTIFY_JOB, notifyJob } from './notify.js'
import {
	AFFECTED,
	checkJobs,
	NEEDS_SUCCEEDED,
	NONE_FAILED,
	stoppingAsDeclared,
} from './pull-request.js'
import {
	assumeRole,
	downloadPackageBuild,
	job,
	OIDC_PERMISSIONS,
	setupSteps,
} from './steps.js'

import {
	appBuildProjects,
	isWorkflowEnabled,
	nativeApps,
	type PipelineDeclaration,
} from '../declaration.js'
import type { InfraDeclaration } from '../infra.js'
import { projectJobName } from '../names.js'
import { spaced, type YamlMap } from '../yaml.js'

/** The commit a run of Main builds and deploys. */
export const COMMIT_SHA = '${{ github.sha }}'

/**
 * The runner of the API's App Build when its image is arm64 (the host is
 * Graviton): GitHub's hosted arm64 Linux runner builds it natively.
 */
export const ARM64_RUNNER = 'ubuntu-24.04-arm'

/** The API's App Build: it installs and builds the project again, inside the image. */
const IMAGE_TIMEOUT_MINUTES = 30

/** The commit the branch was at before the push; all zeros when it had none. */
const PUSHED_FROM = '${{ github.event.before }}'

/**
 * `.github/workflows/main.yml`: a push to the base branch, stages 1 to 8 and
 * then the deploy to `dev` (roadmap 29, phase D) — when `dev` is declared.
 * Without it, Main builds and stores every artifact with the build stage's
 * role (the first declared, `buildStage`) and deploys nothing: a Release
 * promotes them.
 *
 * The checks run for the affected projects, as in a pull request. `App Build`
 * runs for every deployable app whatever changed, and keeps what it built
 * under the commit's sha — the API's image, each other app's tarball; the
 * blueprint's and a page's build only proves it builds, Amplify building them
 * per stage — so
 * every commit of the branch has its whole set of artifacts, and the
 * Release and the Rollback promote them as they are. The deploy then moves
 * those artifacts; no deploy job builds.
 *
 * A native app changed — or the API whose contract it reads — is checked
 * on its runner, then `App Build · <app>` builds its `dev` release, signs
 * it, stores it in the mobile artifacts bucket under `dev/` and sends it
 * to TestFlight or the Play internal track (roadmap 29, §3, steps 1–6).
 * The deploy does not wait for it.
 */
export function renderMain(
	declaration: PipelineDeclaration,
	infra: InfraDeclaration,
): YamlMap {
	const { checks, jobs } = checkJobs(declaration, infra, PUSHED_FROM)
	const builds = appBuildProjects(declaration)
	const builder = buildStage(infra)
	const deploysDev = isDeclaredStage(infra, 'dev')

	for (const app of builds) {
		const store = storeArtifactSteps(infra, app.name, COMMIT_SHA)
		// A build that keeps nothing (the blueprint's, a page's) reaches no account.
		const keeps = store.length > 0
		const arm64 =
			infra.api?.app === app.name && apiArchitecture(infra) === 'arm64'

		jobs[`app-build-${app.id}`] = stoppingAsDeclared(
			declaration,
			job({
				environment: keeps ? builder : undefined,
				if: `\${{ ${NONE_FAILED} }}`,
				name: projectJobName('appBuild', app.name),
				needs: checks,
				permissions: keeps ? OIDC_PERMISSIONS : undefined,
				'runs-on': arm64 ? ARM64_RUNNER : undefined,
				steps: [
					...setupSteps(declaration),
					downloadPackageBuild(),
					{
						name: 'App Build',
						run: `pnpm --filter ./${app.directory} run build`,
					},
					...(keeps
						? [
								assumeRole(infra, builder),
								...store,
							]
						: []),
				],
				'timeout-minutes':
					infra.api?.app === app.name ? IMAGE_TIMEOUT_MINUTES : undefined,
			}),
		)
	}

	const native = nativeCheckJobs(declaration)

	Object.assign(jobs, native.jobs)

	// A native app's Main build is its `dev` release, for the stores' testers.
	for (const app of deploysDev ? nativeApps(declaration) : []) {
		jobs[`app-build-${app.id}`] = nativeAppBuildJob({
			app,
			checks: [
				AFFECTED,
				'static-checks',
				'pattern-gates',
				...(native.checks.get(app.id) ?? []),
			],
			declaration,
			infra,
		})
	}

	if (deploysDev) {
		// With every app off there is no build to wait for, only the checks.
		const gate =
			builds.length > 0
				? {
						if: `\${{ ${NEEDS_SUCCEEDED} }}`,
						needs: builds.map((app) => `app-build-${app.id}`),
					}
				: {
						if: `\${{ ${NONE_FAILED} }}`,
						needs: checks,
					}
		const deploy = deployJobs({
			...gate,
			declaration,
			idPrefix: '',
			infra,
			next: `\${{ ${NEEDS_SUCCEEDED} }}`,
			prefix: '',
			sha: COMMIT_SHA,
			stage: 'dev',
		})

		Object.assign(jobs, deploy.jobs)
	}

	const hasRelease =
		isDeclaredStage(infra, 'prd') && isWorkflowEnabled(declaration, 'release')

	jobs[NOTIFY_JOB] = notifyJob({
		declaration,
		env: {
			NOTICE_AUTHOR: '${{ github.actor }}',
			NOTICE_COMMIT_MESSAGE: '${{ github.event.head_commit.message }}',
			NOTICE_HAS_RELEASE: String(hasRelease),
		},
		event: 'main',
		// The commits since the last version, when one can be released.
		history: hasRelease,
		// When it passed too: only then can the branch be back to normal, or
		// released. And when it was cancelled: the first failure does that.
		if: 'always()',
		jobs,
	})

	return spaced({
		// One deploy of dev at a time, and never cancelled halfway; without
		// dev, one Main at a time.
		concurrency: {
			'cancel-in-progress': false,
			group: deploysDev ? 'deploy-dev' : 'main',
		},
		jobs,
		name: 'Main',
		on: {
			push: {
				branches: [
					declaration.baseBranch,
				],
			},
		},
		permissions: {
			contents: 'read',
		},
	})
}
