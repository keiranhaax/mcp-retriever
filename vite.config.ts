import { defineConfig } from 'vite-plus';
import { build_identity } from './src/build_identity.ts';

export default defineConfig({
	pack: {
		entry: ['src/index.ts', 'src/guard.ts'],
		format: ['esm'],
		sourcemap: true,
		dts: false,
		outExtensions: () => ({ js: '.js' }),
		// dist/ reports the version and commit it was built from, not
		// whatever package.json says when it starts.
		define: {
			__RETRIEVER_BUILD__: JSON.stringify(
				build_identity(new URL('./', import.meta.url)),
			),
		},
	},
	test: {
		include: ['src/**/*.test.ts'],
		setupFiles: ['src/test_setup.ts'],
	},
	fmt: {
		// Local agent settings (.claude/settings.local.json) are not
		// project files.
		ignorePatterns: ['.claude/**'],
		useTabs: true,
		singleQuote: true,
		printWidth: 70,
		trailingComma: 'all',
		proseWrap: 'always',
	},
	lint: {
		options: {
			typeAware: true,
			typeCheck: true,
		},
	},
});
