import path from 'node:path'

import { defineConfig } from 'vitest/config'

export default defineConfig({
	// Vitest's root is `src`, and Vite writes its cache to `<root>/node_modules`:
	// left alone, that puts a `node_modules` inside the source tree.
	cacheDir: path.resolve(__dirname, 'node_modules/.vite'),
	test: {
		coverage: {
			exclude: ['**/*.test.ts', '**/index.ts', '__fixtures__/**', 'cli.ts'],
			include: ['**/*.ts'],
			reportsDirectory: '../coverage',
			thresholds: {
				branches: 85,
				functions: 85,
				lines: 85,
				perFile: true,
				statements: 85,
			},
		},
		include: ['**/*.test.ts'],
		root: './src',
	},
})
