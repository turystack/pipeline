import { WORKFLOW_FILES } from '@turystack/infra'

import { ACTIONS, job } from './steps.js'

import type { PipelineDeclaration } from '../declaration.js'
import { STAGE_NAMES } from '../names.js'
import type { YamlMap } from '../yaml.js'

/** The id of the job that opens a Release. */
export const RESOLVE_VERSION_JOB = 'resolve-version'

/** The commit Resolve Version found: what every job of a Release deploys. */
export const RELEASE_SHA = `\${{ needs.${RESOLVE_VERSION_JOB}.outputs.sha }}`

/** The version it accepted. */
export const RELEASE_VERSION = `\${{ needs.${RESOLVE_VERSION_JOB}.outputs.version }}`

/**
 * The version typed in Run workflow, turned into a commit or refused. The
 * text is read from the environment alone, matched whole before anything
 * uses it, and never printed while it is not a version: a line break in it
 * would write a command of the workflow's log.
 */
const RESOLVE_VERSION = [
	`refuse() { echo "::error::$1"; exit 1; }`,
	`if [ "$GITHUB_REF" != "refs/heads/$BASE_BRANCH" ]; then`,
	`  refuse "A Release runs from $BASE_BRANCH only: choose $BASE_BRANCH in Run workflow."`,
	'fi',
	`number='(0|[1-9][0-9]*)'`,
	`word='(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)'`,
	`semver="^v$number\\.$number\\.$number(-$word(\\.$word)*)?$"`,
	`if [[ ! "$VERSION" =~ $semver ]]; then`,
	`  refuse "That is not a version: write it like v1.4.0, with nothing before or after."`,
	'fi',
	`if git rev-parse --quiet --verify "refs/tags/$VERSION" > /dev/null; then`,
	'  exists=true',
	`  sha="$(git rev-parse "refs/tags/$VERSION^{commit}")"`,
	`  if ! git merge-base --is-ancestor "$sha" "$GITHUB_SHA"; then`,
	`    refuse "$VERSION is a commit outside $BASE_BRANCH: merge it, then release a new version."`,
	'  fi',
	'else',
	'  exists=false',
	'  sha="$GITHUB_SHA"',
	'fi',
	`passed="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow ${WORKFLOW_FILES.main} --branch "$BASE_BRANCH" --commit "$sha" --status success --json databaseId --jq length)"`,
	`if [ "$passed" = "0" ]; then`,
	`  refuse "Main has not passed on \${sha:0:7}: wait for it, or fix it, then run the Release again."`,
	'fi',
	'if [ "$exists" = "false" ]; then',
	`  gh api --silent --method POST "repos/$GITHUB_REPOSITORY/git/refs" --raw-field "ref=refs/tags/$VERSION" --raw-field "sha=$sha"`,
	'fi',
	`echo "$VERSION is $sha"`,
	`echo "sha=$sha" >> "$GITHUB_OUTPUT"`,
	`echo "version=$VERSION" >> "$GITHUB_OUTPUT"`,
].join('\n')

/**
 * `Resolve Version`: the first job of a Release, before any credential. A
 * version that exists is its tag's commit; a new one is the commit of the
 * base branch the button was pressed on, and gets its tag here. Either way
 * the commit is on the base branch and Main passed on it, so its artifacts
 * are the ones Main built. The only job that may write to the repository.
 */
export function resolveVersionJob(declaration: PipelineDeclaration): YamlMap {
	return job({
		name: STAGE_NAMES.resolveVersion,
		outputs: {
			sha: '${{ steps.version.outputs.sha }}',
			version: '${{ steps.version.outputs.version }}',
		},
		permissions: {
			actions: 'read',
			contents: 'write',
		},
		steps: [
			{
				name: 'Checkout',
				uses: ACTIONS.checkout,
				with: {
					'fetch-depth': 0,
					'persist-credentials': false,
				},
			},
			{
				env: {
					BASE_BRANCH: declaration.baseBranch,
					GH_TOKEN: '${{ github.token }}',
					VERSION: '${{ inputs.version }}',
				},
				id: 'version',
				name: STAGE_NAMES.resolveVersion,
				run: RESOLVE_VERSION,
				shell: 'bash',
			},
		],
	})
}
