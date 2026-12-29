import { describe, expect, it } from 'vitest'

import {
	discordPayload,
	type Fetch,
	listed,
	type Notice,
	plain,
	sendNotice,
} from './discord.js'

const notice: Notice = {
	channel: 'pipeline',
	fields: [],
	links: [],
	title: 'main is broken',
	tone: 'bad',
}

/** Discord answering in this order, and how many calls it took. */
function answering(...responses: Response[]) {
	let calls = 0
	const fetch: Fetch = async () => responses[calls++] ?? new Response()

	return {
		calls: () => calls,
		fetch,
	}
}

const slowDown = (retryAfter?: string) =>
	new Response(null, {
		headers:
			retryAfter === undefined
				? {}
				: {
						'retry-after': retryAfter,
					},
		status: 429,
	})

describe('the notice Discord takes', () => {
	it('is cut to what Discord accepts, since it refuses a longer message whole', () => {
		const [embed] = discordPayload({
			...notice,
			body: 'b'.repeat(5000),
			fields: [
				{
					name: 'Failed',
					value: 'f'.repeat(5000),
				},
			],
			title: 't'.repeat(5000),
		}).embeds

		expect(embed?.title.length).toBeLessThanOrEqual(256)
		expect(embed?.fields[0]?.value.length).toBeLessThanOrEqual(1024)
		expect(embed?.description.length).toBeLessThanOrEqual(4096)
	})

	it('lists what fits and says how many were left out', () => {
		const more = (count: number) => `and ${count} more`

		expect(
			listed(
				[
					'a',
					'b',
					'c',
				],
				more,
				2,
			),
		).toBe('• a\n• b\nand 1 more')
		expect(
			listed(
				[
					'a'.repeat(900),
					'b'.repeat(900),
				],
				more,
			),
		).toContain('and 1 more')
	})

	it('writes what somebody else wrote as one plain line that mentions nobody', () => {
		expect(plain('fix:\n[here](https://x) @everyone')).toBe(
			'fix: \\[here\\]\\(https://x\\) \\@everyone',
		)
	})
})

describe('a notice sent', () => {
	it('waits by itself when Discord asks, and sends it again', async () => {
		const discord = answering(slowDown('0.01'), new Response())

		expect(
			await sendNotice('https://discord.test/hook', notice, {
				fetch: discord.fetch,
			}),
		).toBeUndefined()
		expect(discord.calls()).toBe(2)
	})

	it.each([
		[
			'does not say for how long',
			undefined,
		],
		[
			'says a date',
			'Wed, 21 Oct 2026 07:28:00 GMT',
		],
	])('waits one second when Discord %s', async (_, retryAfter) => {
		const waited: number[] = []

		await sendNotice('https://discord.test/hook', notice, {
			fetch: answering(slowDown(retryAfter)).fetch,
			wait: async (milliseconds) => {
				waited.push(milliseconds)
			},
		})

		expect(waited).toEqual([
			1000,
		])
	})

	it('answers what went wrong, whatever a client throws, without the address', async () => {
		const throwing = (thrown: unknown): Fetch => {
			return () => Promise.reject(thrown)
		}

		expect(
			await sendNotice('https://discord.test/very-secret', notice, {
				fetch: throwing(new TypeError('https://discord.test/very-secret')),
			}),
		).toBe('Discord could not be reached (TypeError)')
		expect(
			await sendNotice('https://discord.test/very-secret', notice, {
				fetch: throwing('https://discord.test/very-secret'),
			}),
		).toBe('Discord could not be reached (unknown error)')
	})
})
