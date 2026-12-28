/**
 * The keys GitHub Actions accepts at each level, from its workflow syntax
 * reference. No JSON schema of it ships with any installed package, so this
 * is the structural check the YAML is held to.
 */
export const WORKFLOW_KEYS = [
	'concurrency',
	'defaults',
	'env',
	'jobs',
	'name',
	'on',
	'permissions',
	'run-name',
]
export const JOB_KEYS = [
	'concurrency',
	'container',
	'continue-on-error',
	'defaults',
	'env',
	'environment',
	'if',
	'name',
	'needs',
	'outputs',
	'permissions',
	'runs-on',
	'secrets',
	'services',
	'steps',
	'strategy',
	'timeout-minutes',
	'uses',
	'with',
]
export const STEP_KEYS = [
	'continue-on-error',
	'env',
	'id',
	'if',
	'name',
	'run',
	'shell',
	'timeout-minutes',
	'uses',
	'with',
	'working-directory',
]
export const SERVICE_KEYS = [
	'credentials',
	'env',
	'image',
	'options',
	'ports',
	'volumes',
]
