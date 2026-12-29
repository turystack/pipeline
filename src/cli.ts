#!/usr/bin/env node
import process from 'node:process'
import { parseArgs } from 'node:util'

import {
	affectedProjects,
	enabledAffected,
	writeAffectedOutput,
} from './affected.js'
import { resolveBlueprintFolder } from './blueprint.js'
import { declarationProblems, type PipelineDeclaration } from './declaration.js'
import { loadInfraDeclaration } from './infra.js'
import { loadDeclaration } from './load.js'
import { NOTICE_LOCALES } from './notify/messages.js'
import { NOTICE_EVENTS, notify } from './notify/notify.js'
import { check, generate } from './sync.js'

const USAGE = `Usage: turystack-pipeline <command> [--root <dir>]

  generate               write .github/workflows from pipeline/pipeline.ts
                         and infra/infra.ts
  check                  fail when the workflows differ from what they render,
                         a project folder has no pipeline, or a deployable
                         app has no infra
  affected --base <ref>  list the project folders changed since <ref>, and
                         hand them to the next jobs through GITHUB_OUTPUT
  notify --event <event> --locale <locale>
                         post what a run has to say to its Discord channel,
                         by the address in DISCORD_WEBHOOK_PRODUCTION,
                         _DEPLOYS or _PIPELINE; never fails the run`

async function declaration(root: string): Promise<PipelineDeclaration> {
	const loaded = await loadDeclaration(root)
	const problems = declarationProblems(loaded)

	if (problems.length > 0) {
		throw new Error(
			[
				'pipeline/pipeline.ts is not a valid declaration:',
				...problems.map((problem) => `  ${problem}`),
			].join('\n'),
		)
	}

	return {
		...(loaded as PipelineDeclaration),
		blueprint: resolveBlueprintFolder(root),
	}
}

async function main(): Promise<number> {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			base: {
				type: 'string',
			},
			event: {
				type: 'string',
			},
			help: {
				type: 'boolean',
			},
			locale: {
				type: 'string',
			},
			root: {
				type: 'string',
			},
		},
	})
	const [command] = positionals
	const root = values.root ?? process.cwd()

	if (values.help || !command) {
		process.stdout.write(`${USAGE}\n`)

		return values.help ? 0 : 1
	}

	if (command === 'generate') {
		const result = await generate(
			root,
			await declaration(root),
			await loadInfraDeclaration(root),
		)

		for (const file of result.written) {
			process.stdout.write(`wrote   .github/workflows/${file}\n`)
		}

		for (const file of result.removed) {
			process.stdout.write(`removed .github/workflows/${file}\n`)
		}

		return 0
	}

	if (command === 'check') {
		const infra = await loadInfraDeclaration(root)
		const problems = await check(root, await declaration(root), infra)

		if (problems.length === 0) {
			process.stdout.write(
				infra
					? 'pipeline in sync with pipeline/pipeline.ts and infra/infra.ts\n'
					: 'pipeline in sync with pipeline/pipeline.ts\n',
			)

			return 0
		}

		for (const problem of problems) {
			process.stdout.write(`${problem}\n`)
		}

		return 1
	}

	if (command === 'affected') {
		if (!values.base) {
			throw new Error('affected needs --base <ref>, e.g. --base origin/main')
		}

		const projects = enabledAffected(
			await affectedProjects(root, values.base),
			await declaration(root),
		)

		process.stdout.write(
			projects.length > 0
				? `${projects.join('\n')}\n`
				: `no project changed since ${values.base}\n`,
		)
		await writeAffectedOutput(projects, process.env.GITHUB_OUTPUT)

		return 0
	}

	if (command === 'notify') {
		const event = NOTICE_EVENTS.find((entry) => entry === values.event)
		const locale = NOTICE_LOCALES.find((entry) => entry === values.locale)

		if (!event || !locale) {
			throw new Error(
				`notify needs --event (${NOTICE_EVENTS.join(', ')}) and --locale (${NOTICE_LOCALES.join(', ')})`,
			)
		}

		await notify({
			environment: process.env,
			event,
			locale,
			log: (line) => process.stdout.write(`${line}\n`),
			root,
		})

		return 0
	}

	process.stderr.write(`Unknown command: ${command}\n${USAGE}\n`)

	return 1
}

main().then(
	(code) => {
		process.exitCode = code
	},
	(error: unknown) => {
		process.stderr.write(
			`${error instanceof Error ? error.message : String(error)}\n`,
		)
		process.exitCode = 1
	},
)
