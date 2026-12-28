import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { renderYaml, scalar, spaced, type YamlMap } from './yaml.js'

describe('scalar', () => {
	it.each([
		'main',
		'pnpm install --frozen-lockfile',
		`\${{ github.sha }}`,
		`\${{ contains(needs.*.result, 'failure') }}`,
		'actions/checkout@v5',
		'apps/*/dist',
		"it's",
	])('writes %s plain, and YAML reads it back unchanged', (text) => {
		expect(scalar(text)).toBe(text)
		expect(parse(`value: ${scalar(text)}`)).toEqual({
			value: text,
		})
	})

	it.each([
		'24',
		'10',
		'1.5',
		'true',
		'no',
		'on',
		'~',
		'',
		'*star',
		'!cancelled()',
		'postgres:16-alpine',
		'8000:8000',
		'a # comment',
		'trailing ',
		'-dash',
		'{brace}',
		'[bracket]',
		'"quoted"',
		'tab\there',
		'0x1F',
		'0X1f',
		'0o17',
		'0b101',
		'017',
		'1_000',
		'.inf',
		'.Inf',
		'.NaN',
		'.nan',
		'2026-11-23',
		'1e3',
	])('quotes %j, and YAML 1.2 and 1.1 both read it back unchanged', (text) => {
		expect(scalar(text).startsWith("'")).toBe(true)
		expect(parse(`value: ${scalar(text)}`)).toEqual({
			value: text,
		})
		expect(
			parse(`value: ${scalar(text)}`, {
				version: '1.1',
			}),
		).toEqual({
			value: text,
		})
	})

	it.each([
		'carriage\rreturn',
		'next\u0085line',
		'line\u2028separator',
		'bell\u0007',
	])(
		'escapes %j in double quotes, since a line break inside quotes would be folded',
		(text) => {
			expect(scalar(text).startsWith('"')).toBe(true)
			expect(parse(`value: ${scalar(text)}`)).toEqual({
				value: text,
			})
			expect(
				parse(`value: ${scalar(text)}`, {
					version: '1.1',
				}),
			).toEqual({
				value: text,
			})
		},
	)

	it('writes numbers and booleans as themselves', () => {
		expect(scalar(15)).toBe('15')
		expect(scalar(true)).toBe('true')
	})
})

describe('renderYaml', () => {
	it('orders a workflow the way it is read, whatever order it was built in', () => {
		// Built in insertion order on purpose: the source formatter sorts
		// object literal keys, and job ids must keep the order they were added.
		const jobs: YamlMap = {}

		jobs.zeta = {
			steps: [
				{
					name: 'Say',
					run: 'echo hi',
				},
			],
		}
		jobs.alpha = {
			name: 'Alpha',
		}

		const text = renderYaml({
			jobs,
			name: 'Workflow',
			on: {
				pull_request: {},
			},
		})

		expect(text).toBe(
			[
				'name: Workflow',
				'on:',
				'  pull_request: {}',
				'jobs:',
				'  zeta:',
				'    steps:',
				'      - name: Say',
				'        run: echo hi',
				'  alpha:',
				'    name: Alpha',
				'',
			].join('\n'),
		)
	})

	it('writes multi-line strings as literal blocks that read back exactly', () => {
		const document = {
			steps: [
				{
					run: 'one\ntwo\n\nthree',
				},
				'line\nnext\n',
			],
		}
		const text = renderYaml(document)

		expect(text).toContain('run: |-')
		expect(text).toContain('- |')
		expect(parse(text)).toEqual(document)
	})

	it.each([
		'a\n',
		'a\n\n',
		'a\n\n\n',
		'a\nb',
		'a\n\nb\n\n',
		'one\r\ntwo\r\n',
		'one\rtwo',
	])(
		'reads %j back exactly, in a spaced mapping and as the last value',
		(text) => {
			const document = spaced({
				first: {
					steps: [
						{
							run: text,
						},
					],
				},
				last: text,
				second: 'after',
			})

			expect(parse(renderYaml(document))).toEqual({
				first: {
					steps: [
						{
							run: text,
						},
					],
				},
				last: text,
				second: 'after',
			})
		},
	)

	it('keeps trailing blank lines with |+, and writes no blank line the block would swallow', () => {
		const text = renderYaml(
			spaced({
				first: 'a\n\n',
				second: 1,
			}),
		)

		expect(text).toBe('first: |+\n  a\n\nsecond: 1\n')
	})

	it('separates the entries of a spaced mapping with a blank line, and opens with the comments', () => {
		const text = renderYaml(
			spaced({
				first: 1,
				second: [],
			}),
			[
				'header',
			],
		)

		expect(text).toBe('# header\n\nfirst: 1\n\nsecond: []\n')
	})

	it('skips undefined values and writes empty maps inline', () => {
		expect(
			renderYaml({
				absent: undefined,
				items: [
					{},
				],
			}),
		).toBe('items:\n  - {}\n')
	})

	it('refuses what it does not write', () => {
		expect(() =>
			renderYaml({
				nested: [
					[
						'a',
					],
				],
			}),
		).toThrow('sequence inside a sequence')
		expect(() =>
			renderYaml({
				run: ' indented\nnext',
			}),
		).toThrow('cannot start with whitespace')
	})
})
