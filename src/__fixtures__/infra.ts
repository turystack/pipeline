import {
	amplify,
	defineInfra,
	type InfraDeclaration,
	network,
	postgres,
	redis,
	service,
	site,
} from '@turystack/infra'

/** The `infra/infra.ts` `turystack create acme` writes. */
export const ACME_INFRA: InfraDeclaration = defineInfra({
	api: service({
		app: 'api',
		migrate: 'pnpm database:migrate',
	}),
	blueprint: amplify({
		app: 'blueprint',
	}),
	cache: redis(),
	database: postgres(),
	network: network(),
	project: 'acme',
	region: 'us-east-1',
	secrets: [
		'ACCESS_SECRET',
		'TEST_API_KEY',
		'TEST_EMAIL_DOMAIN',
	],
	sites: {
		auth: site({
			app: 'auth',
			signIn: true,
		}),
		backoffice: site({
			app: 'backoffice',
		}),
		console: site({
			app: 'console',
		}),
		customer: site({
			app: 'customer',
		}),
	},
})
