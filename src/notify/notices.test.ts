import { describe, expect, it } from 'vitest'

import { discordPayload, listed, type Notice, plain } from './discord.js'
import {
	NOTICE_CHANNELS,
	NOTICE_COLORS,
	NOTICE_LOCALES,
	NOTICE_TEXTS,
	type NoticeKind,
} from './messages.js'
import { type NoticeEvent, noticesOf, type RunFacts } from './notices.js'
import { EVENT_CHANNELS } from './notify.js'

const job = (name: string, result = 'success', failedStep?: string) => ({
	failedStep,
	name,
	result,
})

const FACTS: RunFacts = {
	author: 'ana',
	jobs: [],
	runUrl: 'https://github.com/acme/shop/actions/runs/7',
}

/** The message as a person reads it: title, body, then `label: value`. */
const read = (notice: Notice | undefined) => [
	notice?.title,
	...(notice?.body
		? [
				notice.body,
			]
		: []),
	...(notice?.fields.map(({ name, value }) => `${name}: ${value}`) ?? []),
	...(notice?.links.map(({ label }) => `[${label}]`) ?? []),
]

const say = (event: NoticeEvent, facts: Partial<RunFacts>) =>
	noticesOf(
		event,
		{
			...FACTS,
			...facts,
		},
		'pt-BR',
	)

describe('noticesOf', () => {
	it('tells a failed pull request: the jobs, the step each one stopped at, and who opened it', () => {
		const notices = say('pull-request', {
			jobs: [
				job('Setup'),
				job('Static Checks', 'failure', 'Biome'),
				job('Unit Tests · api', 'failure', 'Unit Tests'),
				job('App Build · api', 'skipped'),
			],
			pullRequest: {
				number: '42',
				title: 'Cupom no checkout',
			},
		})

		expect(notices).toHaveLength(1)
		expect(notices[0]?.tone).toBe('bad')
		expect(read(notices[0])).toEqual([
			'PR #42 falhou',
			'Pull request: Cupom no checkout',
			'Falhou: • Static Checks → Biome\n• Unit Tests · api → Unit Tests',
			'Autor: ana',
			'[Abrir a rodada]',
		])
	})

	it('says nothing of a run that passed', () => {
		const jobs = [
			job('Setup'),
			job('Unit Tests · api', 'skipped'),
		]

		for (const event of [
			'pull-request',
			'main',
			'nightly',
		] as const) {
			expect(
				say(event, {
					jobs,
				}),
			).toEqual([])
		}
	})

	it('tells a broken main, and that it is well again only when it was broken', () => {
		const commit = 'abc1234 Corrige o frete'

		expect(
			read(
				say('main', {
					commit,
					jobs: [
						job('Deploy · api', 'cancelled'),
					],
					wasBroken: true,
				})[0],
			),
		).toEqual([
			'A main está quebrada',
			'Commit: abc1234 Corrige o frete',
			'Falhou: • Deploy · api',
			'Autor: ana',
			'[Abrir a rodada]',
		])
		expect(
			read(
				say('main', {
					commit,
					jobs: [
						job('Deploy · api'),
					],
					wasBroken: true,
				})[0],
			),
		).toEqual([
			'A main voltou ao normal',
			'Commit: abc1234 Corrige o frete',
			'Autor: ana',
			'[Abrir a rodada]',
		])
	})

	const production = (result = 'success') => [
		job('Staging Deploy · api'),
		job('Production Deploy · Database Migration'),
		job('Production Deploy · api'),
		job('Production Deploy · console', result, 'Deploy Site'),
		job(
			'Production Record Deployment',
			result === 'success' ? 'success' : 'skipped',
		),
		job(
			'Production E2E Smoke · api',
			result === 'success' ? result : 'skipped',
		),
	]
	const release: Partial<RunFacts> = {
		rollbackUrl: 'https://github.com/acme/shop/actions/workflows/rollback.yml',
		stage: 'prd',
		version: 'v1.2.0',
	}

	it('tells that main can be released, with what a version would bring and where the button is', () => {
		const [notice] = say('main', {
			commit: 'abc1234 Corrige o frete',
			commits: [
				'feat: cupom',
			],
			jobs: [
				job('Deploy · api'),
			],
			latest: 'v1.2.0',
			releaseUrl: 'https://github.com/acme/shop/actions/workflows/release.yml',
		})

		expect(notice?.tone).toBe('waiting')
		expect(read(notice)).toEqual([
			'A main está pronta para produção',
			'Passou em tudo. Para publicar, abra Run workflow e digite a próxima versão.',
			'Commit: abc1234 Corrige o frete',
			'Última versão: v1.2.0',
			'Desde a versão anterior: • feat: cupom',
			'Autor: ana',
			'[Abrir a rodada]',
			'[Publicar em produção]',
		])
	})

	it('tells a published version: what went in and the commits since the one before', () => {
		const [notice] = say('release', {
			...release,
			commits: [
				'feat: cupom',
				'fix: frete',
			],
			jobs: production(),
		})

		expect(notice?.tone).toBe('good')
		expect(read(notice)).toEqual([
			'v1.2.0 está em produção',
			'Publicado: • Deploy · Database Migration\n• Deploy · api\n• Deploy · console',
			'Desde a versão anterior: • feat: cupom\n• fix: frete',
			'Pedido por: ana',
			'[Abrir a rodada]',
		])
	})

	it('tells a version that is half in production: what is in, what is not, and the way back', () => {
		expect(
			read(
				say('release', {
					...release,
					jobs: production('failure'),
				})[0],
			),
		).toEqual([
			'v1.2.0 entrou só em parte em produção',
			'Falhou: • Production Deploy · console → Deploy Site',
			'Já entrou: • Deploy · Database Migration\n• Deploy · api',
			'Não entrou: • Deploy · console',
			'Pedido por: ana',
			'[Abrir a rodada]',
			'[Voltar para a versão anterior]',
		])
	})

	it('tells a version that never reached production, and says nothing is in', () => {
		expect(
			read(
				say('release', {
					...release,
					jobs: [
						job('Staging E2E Smoke · api', 'failure', 'E2E Smoke'),
						job('Production Deploy · api', 'skipped'),
					],
				})[0],
			),
		).toEqual([
			'v1.2.0 não foi publicada',
			'Falhou: • Staging E2E Smoke · api → E2E Smoke',
			'Já entrou: Nada',
			'Não entrou: • Deploy · api',
			'Pedido por: ana',
			'[Abrir a rodada]',
		])
	})

	it('tells production has a problem when only its smoke failed, with the scenarios', () => {
		const jobs = [
			...production().slice(0, -1),
			job('Production E2E Smoke · api', 'failure', 'E2E Smoke'),
		]

		expect(
			read(
				say('release', {
					...release,
					jobs,
					scenarios: [
						'signs the owner in',
					],
				})[0],
			),
		).toEqual([
			'Produção com problema depois da v1.2.0',
			'Cenários que falharam: • signs the owner in',
			'Falhou: • Production E2E Smoke · api → E2E Smoke',
			'Pedido por: ana',
			'[Abrir a rodada]',
			'[Voltar para a versão anterior]',
		])
	})

	it('names the stage a release ends in when the project has no production', () => {
		expect(
			say('release', {
				jobs: [
					job('Staging Deploy · api'),
				],
				stage: 'stg',
				version: 'v1.2.0',
			})[0]?.title,
		).toBe('v1.2.0 está em stg')
	})

	it('tells a rollback, from which version to which, and that the database stays', () => {
		expect(
			read(
				say('rollback', {
					from: 'v1.2.0',
					jobs: [
						job('Resolve Artifact'),
						job('Rollback · api'),
						job('Record Deployment'),
					],
					stage: 'prd',
					version: 'v1.1.0',
				})[0],
			),
		).toEqual([
			'Produção voltou para a v1.1.0',
			'O banco não volta: as migrações continuam aplicadas.',
			'De: v1.2.0',
			'Para: v1.1.0',
			'Pedido por: ana',
			'[Abrir a rodada]',
		])
		expect(
			read(
				say('rollback', {
					jobs: [
						job('Resolve Artifact', 'success'),
						job('Rollback · api', 'success'),
						job('Rollback · console', 'failure', 'Deploy Site'),
						job('Record Deployment', 'skipped'),
					],
					stage: 'prd',
				})[0],
			),
		).toEqual([
			'A volta de versão em produção falhou',
			'Falhou: • Rollback · console → Deploy Site',
			'Já entrou: • api',
			'Não entrou: • console',
			'Pedido por: ana',
			'[Abrir a rodada]',
		])
	})

	it('tells what the night found and, apart, the test data a sweep left', () => {
		const jobs = [
			job('Dependency Audit', 'failure', 'Dependency Audit'),
			job('Test Sweeper · prd', 'failure', 'Sweep Test Runs'),
			job('Test Sweeper · stg', 'failure', 'Assume Test Role'),
		]
		const notices = say('nightly', {
			jobs,
			sweeps: [
				{
					organizations: 0,
					providers: [
						'stripe',
					],
					runs: 2,
					stage: 'prd',
					users: 1,
				},
			],
		})

		expect(notices.map(read)).toEqual([
			[
				'A rodada da noite falhou',
				// The staging sweeper never reached the API: a job that failed.
				'Falhou: • Dependency Audit\n• Test Sweeper · stg → Assume Test Role',
				'[Abrir a rodada]',
			],
			[
				'Sobraram dados de teste em produção',
				'A faxina da noite não conseguiu remover tudo. A próxima tenta de novo.',
				'O que sobrou: • 2 execuções de teste\n• 1 pessoa',
				'Serviços que ficaram com dados: • stripe',
				'[Abrir a rodada]',
			],
		])
	})
})

describe('the channels', () => {
	it('get only what the job of the event has the address of', () => {
		const kinds: Record<NoticeEvent, readonly NoticeKind[]> = {
			main: [
				'mainFailed',
				'mainReady',
				'mainRecovered',
			],
			nightly: [
				'nightlyFailed',
				'sweepIncomplete',
			],
			'pull-request': [
				'pullRequestFailed',
			],
			release: [
				'released',
				'releaseFailed',
				'releasePartial',
				'productionUnhealthy',
			],
			rollback: [
				'rolledBack',
				'rollbackFailed',
			],
		}

		expect(Object.values(kinds).flat().sort()).toEqual(
			Object.keys(NOTICE_CHANNELS).sort(),
		)

		for (const [event, list] of Object.entries(kinds)) {
			expect(
				[
					...new Set(list.map((kind) => NOTICE_CHANNELS[kind])),
				].sort(),
			).toEqual(EVENT_CHANNELS[event as NoticeEvent])
		}
	})
})

describe('the texts', () => {
	it('exist in every language, for every kind, and differ from one language to the other', () => {
		const values = {
			number: '1',
			place: 'x',
			version: 'v1',
		}
		const titles = NOTICE_LOCALES.map((locale) =>
			Object.values(NOTICE_TEXTS[locale].titles).map((title) => title(values)),
		)
		const bodies = NOTICE_LOCALES.flatMap((locale) =>
			Object.values(NOTICE_TEXTS[locale].bodies).map((body) => body(values)),
		)

		expect(titles[0]).toHaveLength(titles[1]?.length ?? 0)
		expect(titles[0]?.filter((title) => titles[1]?.includes(title))).toEqual([])
		expect(new Set(bodies).size).toBe(6)

		for (const locale of NOTICE_LOCALES) {
			const { left, more, place } = NOTICE_TEXTS[locale]

			expect(more(3)).toContain('3')
			expect(place('qa')).toBe('qa')
			expect(place('prd')).not.toBe('prd')

			for (const kind of [
				'organizations',
				'runs',
				'users',
			] as const) {
				expect(left(kind, 1)).not.toBe(left(kind, 2).replace('2', '1'))
			}
		}
	})
})

describe('plain', () => {
	it('leaves no link, mention or formatting in what somebody else wrote', () => {
		expect(plain('fix: [clique](https://x.y) @everyone **já**\n<@1>')).toBe(
			'fix: \\[clique\\]\\(https://x.y\\) \\@everyone \\*\\*já\\*\\* \\<\\@1\\>',
		)
		expect(plain('a'.repeat(500))).toHaveLength(150)
	})
})

describe('discordPayload', () => {
	it('mentions nobody and stays inside what Discord takes, however long the run', () => {
		const items = Array.from(
			{
				length: 80,
			},
			(_, index) => plain(`${'*'.repeat(120)} ${index}`),
		)
		const payload = discordPayload({
			body: 'x'.repeat(5000),
			channel: 'pipeline',
			fields: Array.from(
				{
					length: 4,
				},
				() => ({
					name: 'Failed',
					value: listed(items, (count) => `and ${count} more`),
				}),
			),
			links: [
				{
					label: 'Open',
					url: 'https://github.com',
				},
			],
			title: 'y'.repeat(400),
			tone: 'bad',
		})
		const [embed] = payload.embeds

		expect(payload.allowed_mentions).toEqual({
			parse: [],
		})
		expect(embed?.color).toBe(NOTICE_COLORS.bad)
		expect(embed?.title.length).toBeLessThanOrEqual(256)
		expect(embed?.fields.every(({ value }) => value.length <= 1024)).toBe(true)
		expect(embed?.fields[0]?.value).toMatch(/and \d+ more$/)
		expect(
			(embed?.title.length ?? 0) +
				(embed?.description.length ?? 0) +
				(embed?.fields.reduce(
					(total, { name, value }) => total + name.length + value.length,
					0,
				) ?? 0),
		).toBeLessThanOrEqual(6000)
	})
})
