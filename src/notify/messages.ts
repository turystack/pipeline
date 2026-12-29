/**
 * Every text the pipeline posts to Discord, in one place: one entry per kind
 * of message, in each language a project may choose
 * (`notifications.locale` of `pipeline/pipeline.ts`).
 */

/** The languages a notice is written in. */
export const NOTICE_LOCALES = [
	'en',
	'pt-BR',
] as const

export type NoticeLocale = (typeof NOTICE_LOCALES)[number]

/** The bar beside a message: what a person reads before the title. */
export const NOTICE_COLORS = {
	bad: 0xd92d20,
	good: 0x12b76a,
	waiting: 0xf79009,
} as const

export type NoticeTone = keyof typeof NOTICE_COLORS

/** What each kind of message fills its texts with. */
export type NoticeValues = {
	mainFailed: object
	mainReady: object
	mainRecovered: object
	nightlyFailed: object
	productionUnhealthy: {
		place: string
		version: string
	}
	pullRequestFailed: {
		number: string
	}
	releaseFailed: {
		version: string
	}
	releasePartial: {
		place: string
		version: string
	}
	released: {
		place: string
		version: string
	}
	rollbackFailed: {
		place: string
	}
	rolledBack: {
		place: string
		version: string
	}
	sweepIncomplete: {
		place: string
	}
}

export type NoticeKind = keyof NoticeValues

/** The Discord channels the notices are divided into. */
export type NoticeChannel = 'deploys' | 'pipeline' | 'production'

/** Where each kind of message goes: `production` only has what is wrong there. */
export const NOTICE_CHANNELS: Record<NoticeKind, NoticeChannel> = {
	mainFailed: 'pipeline',
	mainReady: 'deploys',
	mainRecovered: 'pipeline',
	nightlyFailed: 'pipeline',
	productionUnhealthy: 'production',
	pullRequestFailed: 'pipeline',
	released: 'deploys',
	releaseFailed: 'production',
	releasePartial: 'production',
	rollbackFailed: 'production',
	rolledBack: 'deploys',
	sweepIncomplete: 'pipeline',
}

export const NOTICE_TONES: Record<NoticeKind, NoticeTone> = {
	mainFailed: 'bad',
	mainReady: 'waiting',
	mainRecovered: 'good',
	nightlyFailed: 'bad',
	productionUnhealthy: 'bad',
	pullRequestFailed: 'bad',
	released: 'good',
	releaseFailed: 'bad',
	releasePartial: 'bad',
	rollbackFailed: 'bad',
	rolledBack: 'waiting',
	sweepIncomplete: 'bad',
}

/** What a Test Sweeper counts. */
export type LeftoverKind = 'organizations' | 'runs' | 'users'

type Text<TValues> = (values: TValues) => string

export type NoticeTexts = {
	/** What a person does next, or must not forget, under the title. */
	bodies: {
		[TKind in NoticeKind]?: Text<NoticeValues[TKind]>
	}
	labels: {
		author: string
		commit: string
		commits: string
		entered: string
		failedJobs: string
		from: string
		missing: string
		latest: string
		left: string
		nothing: string
		providers: string
		published: string
		pullRequest: string
		release: string
		requestedBy: string
		run: string
		scenarios: string
		to: string
		undo: string
	}
	/** What a sweep left, one line each: `2 test runs`. */
	left: (kind: LeftoverKind, count: number) => string
	/** `and 4 more`, at the end of a list cut short. */
	more: (count: number) => string
	/** How a stage is said: `production`, or its own name. */
	place: (stage: string) => string
	titles: {
		[TKind in NoticeKind]: Text<NoticeValues[TKind]>
	}
}

const capitalized = (text: string) =>
	`${text.charAt(0).toUpperCase()}${text.slice(1)}`

export const NOTICE_TEXTS: Record<NoticeLocale, NoticeTexts> = {
	en: {
		bodies: {
			mainReady: () =>
				'Every check passed. To publish it, open Run workflow and type the next version.',
			rolledBack: () =>
				'The database does not roll back: its migrations stay applied.',
			sweepIncomplete: () =>
				'The nightly cleanup could not remove all of it. The next one tries again.',
		},
		labels: {
			author: 'Author',
			commit: 'Commit',
			commits: 'Since the previous version',
			entered: 'Already deployed',
			failedJobs: 'Failed',
			from: 'From',
			latest: 'Latest version',
			left: 'What is left',
			missing: 'Not deployed',
			nothing: 'Nothing',
			providers: 'Services that kept data',
			published: 'Deployed',
			pullRequest: 'Pull request',
			release: 'Publish to production',
			requestedBy: 'Requested by',
			run: 'Open the run',
			scenarios: 'Failed scenarios',
			to: 'To',
			undo: 'Roll back to the previous version',
		},
		left: (kind, count) =>
			({
				organizations: `${count} ${count === 1 ? 'organization' : 'organizations'}`,
				runs: `${count} ${count === 1 ? 'test run' : 'test runs'}`,
				users: `${count} ${count === 1 ? 'person' : 'people'}`,
			})[kind],
		more: (count) => `and ${count} more`,
		place: (stage) => (stage === 'prd' ? 'production' : stage),
		titles: {
			mainFailed: () => 'main is broken',
			mainReady: () => 'main is ready for production',
			mainRecovered: () => 'main is back to normal',
			nightlyFailed: () => 'The nightly run failed',
			productionUnhealthy: ({ place, version }) =>
				`${capitalized(place)} has a problem after ${version}`,
			pullRequestFailed: ({ number }) => `PR #${number} failed`,
			released: ({ place, version }) => `${version} is in ${place}`,
			releaseFailed: ({ version }) => `${version} was not published`,
			releasePartial: ({ place, version }) =>
				`${version} is only partly in ${place}`,
			rollbackFailed: ({ place }) => `The rollback of ${place} failed`,
			rolledBack: ({ place, version }) =>
				`${capitalized(place)} is back on ${version}`,
			sweepIncomplete: ({ place }) => `Test data was left in ${place}`,
		},
	},
	'pt-BR': {
		bodies: {
			mainReady: () =>
				'Passou em tudo. Para publicar, abra Run workflow e digite a próxima versão.',
			rolledBack: () => 'O banco não volta: as migrações continuam aplicadas.',
			sweepIncomplete: () =>
				'A faxina da noite não conseguiu remover tudo. A próxima tenta de novo.',
		},
		labels: {
			author: 'Autor',
			commit: 'Commit',
			commits: 'Desde a versão anterior',
			entered: 'Já entrou',
			failedJobs: 'Falhou',
			from: 'De',
			latest: 'Última versão',
			left: 'O que sobrou',
			missing: 'Não entrou',
			nothing: 'Nada',
			providers: 'Serviços que ficaram com dados',
			published: 'Publicado',
			pullRequest: 'Pull request',
			release: 'Publicar em produção',
			requestedBy: 'Pedido por',
			run: 'Abrir a rodada',
			scenarios: 'Cenários que falharam',
			to: 'Para',
			undo: 'Voltar para a versão anterior',
		},
		left: (kind, count) =>
			({
				organizations: `${count} ${count === 1 ? 'organização' : 'organizações'}`,
				runs: `${count} ${count === 1 ? 'execução de teste' : 'execuções de teste'}`,
				users: `${count} ${count === 1 ? 'pessoa' : 'pessoas'}`,
			})[kind],
		more: (count) => `e mais ${count}`,
		place: (stage) => (stage === 'prd' ? 'produção' : stage),
		titles: {
			mainFailed: () => 'A main está quebrada',
			mainReady: () => 'A main está pronta para produção',
			mainRecovered: () => 'A main voltou ao normal',
			nightlyFailed: () => 'A rodada da noite falhou',
			productionUnhealthy: ({ place, version }) =>
				`${capitalized(place)} com problema depois da ${version}`,
			pullRequestFailed: ({ number }) => `PR #${number} falhou`,
			released: ({ place, version }) => `${version} está em ${place}`,
			releaseFailed: ({ version }) => `${version} não foi publicada`,
			releasePartial: ({ place, version }) =>
				`${version} entrou só em parte em ${place}`,
			rollbackFailed: ({ place }) => `A volta de versão em ${place} falhou`,
			rolledBack: ({ place, version }) =>
				`${capitalized(place)} voltou para a ${version}`,
			sweepIncomplete: ({ place }) => `Sobraram dados de teste em ${place}`,
		},
	},
}
