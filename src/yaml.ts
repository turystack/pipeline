/**
 * The YAML the workflows are written in, and only that much of YAML: block
 * mappings in the order given, block sequences, scalars, and literal blocks
 * for multi-line `run:` scripts.
 *
 * It is written here rather than taken from a library for one reason: the
 * output is compared byte for byte by `turystack-pipeline check`, so it has
 * to be the same tomorrow as today — a formatter's new default would read
 * as drift in every repository at once.
 */
export type YamlScalar = boolean | number | string

export type YamlValue = YamlMap | YamlScalar | YamlValue[]

export type YamlMap = {
	[key: string]: YamlMap | YamlScalar | YamlValue[] | undefined
}

const SPACED = new WeakSet<object>()

/**
 * The order a person expects to read a workflow in — `name` first, `steps`
 * last — whatever order the object was built in. A key not listed keeps its
 * place after the listed ones: job ids, `env` names, an action's inputs.
 */
const KEY_ORDER = [
	'name',
	'run-name',
	'on',
	'concurrency',
	'group',
	'cancel-in-progress',
	'permissions',
	'id',
	'if',
	'needs',
	'continue-on-error',
	'environment',
	'runs-on',
	'timeout-minutes',
	'outputs',
	'services',
	'image',
	'env',
	'options',
	'ports',
	'uses',
	'with',
	'run',
	'steps',
	'jobs',
]

function rank(name: string): number {
	const index = KEY_ORDER.indexOf(name)

	return index === -1 ? KEY_ORDER.length : index
}

/** Marks a mapping whose entries are separated by a blank line. */
export function spaced<T extends YamlMap>(map: T): T {
	SPACED.add(map)

	return map
}

const PLAIN_KEY = /^[A-Za-z0-9_-]+$/
const PLAIN_START = /^[A-Za-z0-9$_./(]/
const RESERVED = /^(?:true|false|yes|no|on|off|null|~|y|n)$/i
/**
 * What YAML 1.2 or 1.1 would read as a number or a date instead of a
 * string: decimals and exponents, `0x`, `0o` and `0b` integers, `.inf` and
 * `.nan` in any case, and a date — so each is quoted.
 */
const NUMERIC = [
	/^[-+]?(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9]+)(?:e[-+]?[0-9]+)?$/i,
	/^[-+]?0(?:x[0-9a-f_]+|o[0-7_]+|b[01_]+)$/i,
	/^[-+]?\.(?:inf|nan)$/i,
	/^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}/,
]

/**
 * A character a quoted or literal scalar cannot carry as it is: a line break
 * other than `\n` (YAML reads `\r`, and in 1.1 NEL, LS and PS, as a line
 * break, folded or normalised) and every other control character but tab.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const NEEDS_ESCAPE = /[\u0000-\u0008\u000b-\u001f\u007f\u0085\u2028\u2029]/

function quote(text: string): string {
	return `'${text.replaceAll("'", "''")}'`
}

/**
 * A double-quoted scalar with every special character escaped. JSON's string
 * syntax is valid YAML; the three line breaks only YAML 1.1 knows are
 * escaped on top of it.
 */
function escaped(text: string): string {
	return JSON.stringify(text).replace(
		/[\u0085\u2028\u2029]/g,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
	)
}

/** A scalar on one line: plain when YAML reads it back as the same string. */
export function scalar(value: YamlScalar): string {
	if (typeof value !== 'string') {
		return String(value)
	}

	if (NEEDS_ESCAPE.test(value)) {
		return escaped(value)
	}

	const plain =
		value !== '' &&
		PLAIN_START.test(value) &&
		!RESERVED.test(value) &&
		!NUMERIC.some((pattern) => pattern.test(value)) &&
		!value.includes(': ') &&
		!value.includes(' #') &&
		!value.endsWith(':') &&
		!value.endsWith(' ') &&
		!value.includes(':') &&
		!value.includes('\t')

	return plain ? value : quote(value)
}

function key(name: string): string {
	return PLAIN_KEY.test(name) ? name : quote(name)
}

function isMap(value: unknown): value is YamlMap {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A string spanning lines, as a literal block under `head`. The chomping
 * indicator says what happens to the line breaks at its end: `|-` strips
 * them (none), `|` clips them to one, `|+` keeps every one.
 */
function literal(head: string, text: string, indent: number): string[] {
	const trailing = /\n*$/.exec(text)?.[0].length ?? 0
	const body = trailing > 0 ? text.slice(0, -1) : text
	const lines = body.split('\n')

	if (/^\s/.test(lines[0] ?? '')) {
		throw new Error(
			`yaml: a literal block cannot start with whitespace: ${JSON.stringify(text)}`,
		)
	}

	const pad = ' '.repeat(indent)
	const chomping = trailing === 0 ? '|-' : trailing === 1 ? '|' : '|+'

	return [
		`${head} ${chomping}`,
		...lines.map((line) => (line === '' ? '' : `${pad}${line}`)),
	]
}

/**
 * Whether a value is written as a literal block that keeps its trailing
 * line breaks: `|+` takes every blank line after it as its own, so no
 * separating blank line may follow it.
 */
function endsKeepingBlankLines(value: YamlValue): boolean {
	if (typeof value === 'string') {
		return !NEEDS_ESCAPE.test(value) && /\n\n$/.test(value)
	}

	if (Array.isArray(value)) {
		const last = value.at(-1)

		return last !== undefined && endsKeepingBlankLines(last)
	}

	if (isMap(value)) {
		const last = orderedEntries(value).at(-1)

		return last !== undefined && endsKeepingBlankLines(last[1])
	}

	return false
}

function entryLines(head: string, value: YamlValue, indent: number): string[] {
	if (isMap(value)) {
		const inner = mapLines(value, indent + 2)

		return inner.length === 0
			? [
					`${head} {}`,
				]
			: [
					head,
					...inner,
				]
	}

	if (Array.isArray(value)) {
		return value.length === 0
			? [
					`${head} []`,
				]
			: [
					head,
					...sequenceLines(value, indent + 2),
				]
	}

	const multiline =
		typeof value === 'string' &&
		value.includes('\n') &&
		!NEEDS_ESCAPE.test(value)

	if (multiline) {
		return literal(head, value, indent + 2)
	}

	return [
		`${head} ${scalar(value)}`,
	]
}

/** A mapping's defined entries, in the order they are written. */
function orderedEntries(map: YamlMap): [
	string,
	YamlValue,
][] {
	return Object.entries(map)
		.filter(
			(
				entry,
			): entry is [
				string,
				YamlValue,
			] => entry[1] !== undefined,
		)
		.map((entry, index) => ({
			entry,
			index,
		}))
		.sort(
			(left, right) =>
				rank(left.entry[0]) - rank(right.entry[0]) || left.index - right.index,
		)
		.map(({ entry }) => entry)
}

function mapLines(map: YamlMap, indent: number): string[] {
	const pad = ' '.repeat(indent)
	const entries = orderedEntries(map)
	const blocks = entries.map(([name, value]) =>
		entryLines(`${pad}${key(name)}:`, value, indent),
	)

	if (!SPACED.has(map)) {
		return blocks.flat()
	}

	return blocks.flatMap((block, index) => {
		const previous = entries[index - 1]
		const separated =
			previous !== undefined && !endsKeepingBlankLines(previous[1])

		return separated
			? [
					'',
					...block,
				]
			: block
	})
}

function sequenceLines(items: YamlValue[], indent: number): string[] {
	const pad = ' '.repeat(indent)

	return items.flatMap((item) => {
		if (Array.isArray(item)) {
			throw new Error('yaml: a sequence inside a sequence is not written')
		}

		if (isMap(item)) {
			const inner = mapLines(item, indent + 2)

			if (inner.length === 0) {
				return [
					`${pad}- {}`,
				]
			}

			const [first = '', ...rest] = inner

			return [
				`${pad}- ${first.slice(indent + 2)}`,
				...rest,
			]
		}

		return entryLines(`${pad}-`, item, indent)
	})
}

/** A document: comment lines first, then the mapping, ending in a newline. */
export function renderYaml(map: YamlMap, comments: string[] = []): string {
	return `${[
		...comments.map((comment) => `# ${comment}`.trimEnd()),
		...(comments.length > 0
			? [
					'',
				]
			: []),
		...mapLines(map, 0),
	].join('\n')}\n`
}
