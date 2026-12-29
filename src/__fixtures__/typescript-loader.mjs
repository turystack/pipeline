// Runs `src/cli.ts` as Node runs the built one: `./x.js` is `./x.ts` here.
import { registerHooks } from 'node:module'

registerHooks({
	resolve(specifier, context, next) {
		try {
			return next(specifier, context)
		} catch (error) {
			if (specifier.startsWith('.') && specifier.endsWith('.js')) {
				return next(`${specifier.slice(0, -3)}.ts`, context)
			}

			throw error
		}
	},
})
