// A `pipeline/pipeline.ts` as a repository writes it, minus the import of
// this package, which a fixture folder cannot resolve.
export default {
	apps: [
		{
			kind: 'api',
			name: 'api',
		},
	],
	baseBranch: 'main',
	domains: [],
	node: '24',
	packages: [],
	pnpm: '10',
	project: 'fixture',
	services: {},
}
