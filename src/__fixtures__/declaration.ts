import type { PipelineDeclaration } from '../declaration.js'

/** The declaration `turystack create acme` writes. */
export const ACME: PipelineDeclaration = {
	apps: [
		{
			kind: 'api',
			name: 'api',
		},
		{
			kind: 'spa',
			name: 'auth',
		},
		{
			kind: 'spa',
			name: 'backoffice',
		},
		{
			kind: 'docs',
			name: 'blueprint',
		},
		{
			kind: 'spa',
			name: 'console',
		},
		{
			kind: 'spa',
			name: 'customer',
		},
	],
	baseBranch: 'main',
	domains: [
		{
			name: 'iam',
		},
	],
	node: '24',
	packages: [
		{
			name: 'database',
			unitTests: false,
		},
		{
			name: 'oauth-clients',
		},
		{
			name: 'theme',
			unitTests: false,
		},
		{
			name: 'web-ui',
		},
	],
	pnpm: '10',
	project: 'acme',
	// Postgres alone: Redis and DynamoDB left the default (roadmap 31, D.5
	// and item 21).
	services: {
		postgres: '16-alpine',
	},
}

/**
 * ACME after `turystack add dynamodb`, with Redis declared by hand: every
 * service the jobs know, so each container and variable has a case.
 */
export const ACME_ALL_SERVICES: PipelineDeclaration = {
	...ACME,
	services: {
		dynamodb: '2.5.2',
		postgres: '16-alpine',
		redis: '9.1.4-alpine',
	},
}

/**
 * ACME with the two native apps of roadmap 29, §3 — what a project
 * declares once it has a native `customer` (the CLI generates none yet).
 */
export const ACME_NATIVE: PipelineDeclaration = {
	...ACME,
	apps: [
		...ACME.apps,
		{
			identifier: 'com.acme.customer',
			kind: 'android',
			name: 'customer-android',
		},
		{
			identifier: 'com.acme.customer',
			kind: 'ios',
			name: 'customer-ios',
		},
	],
}
