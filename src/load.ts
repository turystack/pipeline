import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { PipelineDeclaration } from './declaration.js'

/** Where a repository declares its pipeline, from its root. */
export const DECLARATION_FILE = 'pipeline/pipeline.ts'

/**
 * Reads `pipeline/pipeline.ts` by importing it: Node strips its types
 * (22.18 and later), and its `@turystack/pipeline` import resolves from the
 * repository's own `node_modules`. What it exports is checked by
 * `declarationProblems` before anything is rendered from it.
 */
export async function loadDeclaration(root: string): Promise<unknown> {
	const file = join(root, DECLARATION_FILE)
	const found = existsSync(file)

	if (!found) {
		throw new Error(
			`${DECLARATION_FILE} not found in ${root} — every Turystack repository declares its pipeline there`,
		)
	}

	const loaded = (await import(pathToFileURL(file).href)) as {
		default?: PipelineDeclaration
	}

	return loaded.default
}
