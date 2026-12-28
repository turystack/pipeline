import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Where the blueprint is when the root `package.json` does not say. */
export const DEFAULT_BLUEPRINT = 'blueprint'

/** Where projects made before the blueprint moved to the root keep it. */
export const LEGACY_BLUEPRINT = 'apps/blueprint'

/**
 * The blueprint's folder, repository-relative: the root `package.json`'s
 * `turystack.blueprint` (a relative path inside the repository); without it
 * `blueprint`, unless the repository has no `blueprint/` and still has
 * `apps/blueprint/`. The same rule the gates (`@turystack/proof-mode-gates`)
 * and the infrastructure (`@turystack/infra`) read. The `docs` app of the
 * declaration lives there.
 */
export function resolveBlueprintFolder(root: string): string {
	let configured: unknown

	try {
		const manifest = JSON.parse(
			readFileSync(join(root, 'package.json'), 'utf8'),
		) as {
			turystack?: {
				blueprint?: unknown
			}
		}

		configured = manifest.turystack?.blueprint
	} catch {
		configured = undefined
	}

	if (typeof configured === 'string') {
		const folder = configured.trim().replace(/^\.\//, '').replace(/\/+$/, '')
		const inside =
			folder !== '' &&
			!folder.startsWith('/') &&
			!folder.split('/').some((segment) => segment === '..' || segment === '')

		if (inside) {
			return folder
		}
	}

	const atDefault = existsSync(join(root, DEFAULT_BLUEPRINT))

	if (atDefault) {
		return DEFAULT_BLUEPRINT
	}

	return existsSync(join(root, LEGACY_BLUEPRINT))
		? LEGACY_BLUEPRINT
		: DEFAULT_BLUEPRINT
}
