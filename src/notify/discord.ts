import {
	NOTICE_COLORS,
	type NoticeChannel,
	type NoticeTone,
} from './messages.js'

/** One message, before Discord's shape: texts already in the project's language. */
export type Notice = {
	body?: string
	channel: NoticeChannel
	fields: {
		name: string
		value: string
	}[]
	links: {
		label: string
		url: string
	}[]
	title: string
	tone: NoticeTone
}

/**
 * Discord's limits of an embed, with room to spare: it refuses the whole
 * message when one is passed (256 a title, 1024 a field, 6000 in all).
 */
const TITLE_LIMIT = 250
const FIELD_LIMIT = 1000
const BODY_LIMIT = 1000

/** How long one call to Discord may take. */
const TIMEOUT_MILLISECONDS = 10_000

/** The longest wait Discord may ask for before the one second try. */
const MAX_WAIT_SECONDS = 10

function cut(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * Text somebody else wrote — a pull request's title, a commit's message, a
 * scenario's name — as plain words: one line, cut, and with no character
 * Discord would read as a link, a mention or formatting.
 */
export function plain(text: string, limit = 150): string {
	const line = text.replace(/\s+/g, ' ').trim()

	return cut(line, limit).replace(/[\\*_~`|<>[\]()#@]/g, '\\$&')
}

/**
 * A list, one item a line, as many as fit a field, and how many were left
 * out.
 */
export function listed(
	items: readonly string[],
	more: (count: number) => string,
	limit = 10,
): string {
	const lines: string[] = []

	for (const item of items) {
		const length = lines.join('\n').length + item.length

		if (lines.length === limit || length > FIELD_LIMIT - 60) {
			break
		}

		lines.push(`• ${item}`)
	}

	const left = items.length - lines.length

	return [
		...lines,
		...(left > 0
			? [
					more(left),
				]
			: []),
	].join('\n')
}

/** The body Discord's webhook takes: one embed, which mentions nobody. */
export function discordPayload(notice: Notice) {
	const links = notice.links.map(({ label, url }) => `[${label}](${url})`)

	return {
		allowed_mentions: {
			parse: [],
		},
		embeds: [
			{
				color: NOTICE_COLORS[notice.tone],
				description: [
					...(notice.body
						? [
								cut(notice.body, BODY_LIMIT),
							]
						: []),
					links.join(' · '),
				].join('\n\n'),
				fields: notice.fields.map(({ name, value }) => ({
					name,
					value: cut(value, FIELD_LIMIT),
				})),
				title: cut(notice.title, TITLE_LIMIT),
			},
		],
	}
}

export type Fetch = typeof globalThis.fetch

export type Send = {
	fetch?: Fetch
	wait?: (milliseconds: number) => Promise<void>
}

const sleep = (milliseconds: number) =>
	new Promise<void>((done) => setTimeout(done, milliseconds))

/**
 * Posts one notice and answers what went wrong, if anything: never an
 * exception, and never the address, which is the secret — a client's own
 * error message may quote it, so only its kind is told. Discord asking to
 * slow down (429) is waited for, once.
 */
export async function sendNotice(
	webhook: string,
	notice: Notice,
	{ fetch = globalThis.fetch, wait = sleep }: Send = {},
): Promise<string | undefined> {
	const post = () =>
		fetch(webhook, {
			body: JSON.stringify(discordPayload(notice)),
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.timeout(TIMEOUT_MILLISECONDS),
		})

	try {
		let response = await post()

		if (response.status === 429) {
			const asked = Number(response.headers.get('retry-after') ?? 1)
			const seconds = Number.isFinite(asked) ? asked : 1

			if (seconds <= MAX_WAIT_SECONDS) {
				await wait(seconds * 1000)
				response = await post()
			}
		}

		return response.ok ? undefined : `Discord answered ${response.status}`
	} catch (error) {
		return `Discord could not be reached (${error instanceof Error ? error.name : 'unknown error'})`
	}
}
