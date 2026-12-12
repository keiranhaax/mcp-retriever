import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as create_tcp_server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as Sentry from '@sentry/node';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import type { ErrorEvent, NodeOptions } from '@sentry/node';
import { error_report_options, scrub } from './error_reports.js';

// Error reports must carry an exception type and its stack frames and
// nothing else. The canary stands for a provider key, a tool input or a
// result: it is planted everywhere the SDK could pick it up, and none
// of it may reach a transport.
const CANARY = '424242';
// Fake: the transport below never connects anywhere.
const FAKE_DSN = 'https://public@o0.ingest.example.invalid/1';

class CanaryError extends Error {
	override name = 'CanaryError';
}

// The local variable and the message both hold the canary.
function fail_with_canary(): never {
	const canary_local = CANARY;
	throw new CanaryError(`provider said ${canary_local}`);
}

const canary_error = (): Error => {
	try {
		fail_with_canary();
	} catch (error) {
		return error as Error;
	}
	throw new Error('unreachable');
};

const plant_canary = () => {
	Sentry.setUser({
		id: CANARY,
		email: `${CANARY}@example.com`,
		ip_address: CANARY,
	});
	Sentry.setTag('canary', CANARY);
	Sentry.setExtra('canary', CANARY);
	Sentry.setContext('canary', { value: CANARY });
	Sentry.addBreadcrumb({ category: 'canary', message: CANARY });
	const scope = Sentry.getIsolationScope();
	scope.addAttachment({ filename: 'canary.txt', data: CANARY });
	scope.setSDKProcessingMetadata({
		normalizedRequest: {
			method: 'POST',
			url: `https://example.com/mcp?token=${CANARY}`,
			headers: { 'x-api-key': CANARY },
			cookies: { session: CANARY },
			data: CANARY,
		},
	});
};

const listeners_before = () => ({
	uncaught: process.listeners('uncaughtException'),
	rejected: process.listeners('unhandledRejection'),
});

describe('scrub', () => {
	const frame = {
		filename: '/opt/mcp-retriever/dist/guard.js',
		module: 'guard',
		function: 'start',
		lineno: 12,
		colno: 3,
		in_app: true,
		abs_path: `/home/${CANARY}/guard.js`,
		context_line: `const key = '${CANARY}';`,
		pre_context: [CANARY],
		post_context: [CANARY],
		vars: { key: CANARY },
	};

	const loaded_event = () =>
		({
			event_id: 'a'.repeat(32),
			timestamp: 1_800_000_000.5,
			platform: 'node',
			level: 'fatal',
			release: 'mcp-retriever@0.0.25',
			environment: 'production',
			sdk: { name: 'sentry.javascript.node', version: '11.26.0' },
			message: CANARY,
			logentry: { message: CANARY },
			server_name: CANARY,
			user: { id: CANARY },
			tags: { canary: CANARY },
			extra: { canary: CANARY },
			contexts: { canary: { value: CANARY } },
			breadcrumbs: [{ message: CANARY }],
			request: {
				url: `https://example.com/?x=${CANARY}`,
				data: CANARY,
			},
			modules: { [CANARY]: '1.0.0' },
			fingerprint: [CANARY],
			transaction: CANARY,
			exception: {
				values: [
					{
						type: 'CanaryError',
						value: `provider said ${CANARY}`,
						module: 'provider',
						mechanism: { type: 'generic', data: { canary: CANARY } },
						stacktrace: { frames: [frame, 'not a frame', null] },
					},
					'not an exception',
				],
			},
		}) as unknown as ErrorEvent;

	it('rebuilds the event from an allowlist', () => {
		const hint = {
			attachments: [{ filename: 'canary.txt', data: CANARY }],
		};
		const result = scrub(loaded_event(), hint);
		expect(result).toEqual({
			event_id: 'a'.repeat(32),
			timestamp: 1_800_000_000.5,
			platform: 'node',
			level: 'fatal',
			release: 'mcp-retriever@0.0.25',
			environment: 'production',
			sdk: { name: 'sentry.javascript.node', version: '11.26.0' },
			exception: {
				values: [
					{
						type: 'CanaryError',
						module: 'provider',
						stacktrace: {
							frames: [
								{
									filename: '/opt/mcp-retriever/dist/guard.js',
									module: 'guard',
									function: 'start',
									lineno: 12,
									in_app: true,
								},
							],
						},
					},
				],
			},
		});
		expect(JSON.stringify(result)).not.toContain(CANARY);
		expect(hint.attachments).toEqual([]);
	});

	it('drops an event without an exception', () => {
		const event = loaded_event();
		delete event.exception;
		expect(scrub(event)).toBeNull();
		event.exception = { values: [] };
		expect(scrub(event)).toBeNull();
	});

	it('keeps only plain frame values', () => {
		const event = loaded_event();
		event.exception!.values = [
			{
				type: 'Error',
				stacktrace: {
					frames: [
						{
							filename: { canary: CANARY },
							function: [CANARY],
							lineno: 1.5,
							in_app: false,
						},
					],
				},
			},
		] as never;
		expect(scrub(event)!.exception!.values![0]!.stacktrace).toEqual({
			frames: [{ in_app: false }],
		});
	});

	it('names an exception without a type Error', () => {
		const event = loaded_event();
		event.exception = { values: [{ stacktrace: { frames: [] } }] };
		expect(scrub(event)!.exception!.values![0]).toEqual({
			type: 'Error',
			stacktrace: { frames: [] },
		});
	});
});

describe('the SDK pipeline', () => {
	let sent: unknown[];
	let baseline: ReturnType<typeof listeners_before>;

	const transport: NonNullable<NodeOptions['transport']> = () => ({
		send: async (envelope) => {
			sent.push(envelope);
			return {};
		},
		flush: async () => true,
	});

	// A fresh copy of the module per test, so its remembered SDK is not
	// a previous test's.
	const load = async () => {
		vi.resetModules();
		return import('./error_reports.js');
	};

	beforeEach(() => {
		sent = [];
		baseline = listeners_before();
	});

	afterEach(async () => {
		await Sentry.close(100);
		for (const [event, kept] of [
			['uncaughtException', baseline.uncaught],
			['unhandledRejection', baseline.rejected],
		] as const)
			for (const listener of process.listeners(event))
				if (!kept.includes(listener)) process.off(event, listener);
	});

	const send_canary = async (
		overrides: Partial<NodeOptions> = {},
	) => {
		const reports = await load();
		expect(
			await reports.start_error_reports(
				{ SENTRY_DSN: FAKE_DSN },
				{ transport, ...overrides },
			),
		).toBe(true);
		// Own isolation scope, so the planted data goes with the test.
		await Sentry.withIsolationScope(async () => {
			plant_canary();
			Sentry.captureException(canary_error(), {
				extra: { canary: CANARY },
				tags: { canary: CANARY },
				user: { id: CANARY },
				contexts: { canary: { value: CANARY } },
				fingerprint: [CANARY],
			});
			await Sentry.flush(1000);
		});
		return JSON.stringify(sent);
	};

	it('sends no canary, only the type and the frames', async () => {
		const wire = await send_canary();
		expect(sent).toHaveLength(1);
		expect(wire).not.toContain(CANARY);
		const [, items] = sent[0] as [
			unknown,
			[{ type: string }, ErrorEvent][],
		];
		expect(items.map(([header]) => header.type)).toEqual(['event']);
		const event = items[0]![1];
		expect(Object.keys(event).sort()).toEqual(
			[
				'environment',
				'event_id',
				'exception',
				'level',
				'platform',
				'release',
				'sdk',
				'timestamp',
			].sort(),
		);
		const exception = event.exception!.values![0]!;
		expect(exception.type).toBe('CanaryError');
		const frames = exception.stacktrace!.frames!;
		expect(frames.length).toBeGreaterThan(0);
		for (const frame of frames)
			expect(
				Object.keys(frame).every((key) =>
					[
						'filename',
						'module',
						'function',
						'lineno',
						'in_app',
					].includes(key),
				),
			).toBe(true);
		expect(frames.map((frame) => frame.function)).toContain(
			'fail_with_canary',
		);
		expect(event.environment).toBe('production');
		expect(event.release).toMatch(/^mcp-retriever@/);
	});

	// The control: the same scenario with the scrub switched off must
	// carry the canary, or the test above proves nothing.
	it('sends the canary when the scrub is off', async () => {
		const wire = await send_canary({
			beforeSend: (event) => event,
		});
		expect(sent).toHaveLength(1);
		expect(wire).toContain(CANARY);
		for (const place of [
			'provider said',
			'"extra"',
			'"tags"',
			'"user"',
			'"contexts"',
		])
			expect(wire, place).toContain(place);
	});

	it('installs only the two fatal-error handlers', async () => {
		const reports = await load();
		await reports.start_error_reports(
			{ SENTRY_DSN: FAKE_DSN },
			{ transport },
		);
		const options = Sentry.getClient()!.getOptions();
		expect(
			options.integrations
				.map((integration) => integration.name)
				.sort(),
		).toEqual(['OnUncaughtException', 'OnUnhandledRejection']);
		expect(options.maxBreadcrumbs).toBe(0);
		expect(options.sendClientReports).toBe(false);
		expect(options.tracesSampleRate).toBeUndefined();
		expect(options.dataCollection).toEqual(
			error_report_options(FAKE_DSN).dataCollection,
		);
		expect(Object.values(options.dataCollection!)).not.toContain(
			true,
		);
	});

	it('drops transactions, logs, metrics and breadcrumbs', () => {
		const options = error_report_options(FAKE_DSN);
		expect(
			options.beforeSendTransaction!({} as never, {}),
		).toBeNull();
		expect(options.beforeSendLog!({} as never)).toBeNull();
		expect(options.beforeSendMetric!({} as never)).toBeNull();
		expect(options.beforeBreadcrumb!({})).toBeNull();
	});

	it('stays off without SENTRY_DSN', async () => {
		const reports = await load();
		for (const env of [{}, { SENTRY_DSN: '' }, { SENTRY_DSN: '  ' }])
			expect(await reports.start_error_reports(env)).toBe(false);
		expect(Sentry.getClient()).toBeUndefined();
		reports.report_error(new Error('nobody listens'));
		await expect(
			reports.flush_error_reports(),
		).resolves.toBeUndefined();
		expect(sent).toEqual([]);
	});

	it('survives an unusable setup without printing the DSN', async () => {
		const reports = await load();
		const printed = vi
			.spyOn(console, 'error')
			.mockImplementation(() => {});
		try {
			expect(
				await reports.start_error_reports(
					{ SENTRY_DSN: FAKE_DSN },
					{
						integrations: () => {
							throw new Error(`broken ${FAKE_DSN}`);
						},
					},
				),
			).toBe(false);
			expect(
				await reports.start_error_reports({
					SENTRY_DSN: 'not a dsn',
				}),
			).toBe(false);
			const text = printed.mock.calls.flat().join(' ');
			expect(text).toContain('Error reports off');
			expect(text).not.toContain('ingest.example.invalid');
			expect(text).not.toContain('not a dsn');
		} finally {
			printed.mockRestore();
		}
	});

	it('reports a caught fatal error through report_error', async () => {
		const reports = await load();
		await reports.start_error_reports(
			{ SENTRY_DSN: FAKE_DSN },
			{ transport },
		);
		reports.report_error(canary_error());
		await reports.flush_error_reports();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent)).not.toContain(CANARY);
		expect(JSON.stringify(sent)).toContain('CanaryError');
	});
});

describe('the real entry points', () => {
	const listen = async (
		server: Server | ReturnType<typeof create_tcp_server>,
	) => {
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		return (server.address() as AddressInfo).port;
	};

	// A loopback ingest endpoint that keeps what the SDK posts.
	const ingest = async () => {
		const bodies: string[] = [];
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', (chunk: Buffer) => chunks.push(chunk));
			req.on('end', () => {
				const raw = Buffer.concat(chunks);
				bodies.push(
					(req.headers['content-encoding'] === 'gzip'
						? gunzipSync(raw)
						: raw
					).toString('utf8'),
				);
				res
					.writeHead(200, { 'content-type': 'application/json' })
					.end('{}');
			});
		});
		const port = await listen(server);
		return {
			bodies,
			dsn: `http://public@127.0.0.1:${port}/1`,
			stop: () =>
				new Promise<void>((resolve) => server.close(() => resolve())),
		};
	};

	const event_of = (body: string) => {
		const lines = body.split('\n').filter(Boolean);
		const at = lines.findIndex((line) =>
			line.includes('"type":"event"'),
		);
		return JSON.parse(lines[at + 1]!) as ErrorEvent;
	};

	// Resolves the sources' .js imports to their .ts files; the optional
	// probe replaces a module the way index.test.ts does.
	const hooks = (replaced?: { suffix: string; source: string }) => `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw error;
      return next(specifier.slice(0, -3) + '.ts', context);
    }
  },
  load(url, context, next) {
    ${
			replaced
				? `if (url.endsWith(${JSON.stringify(replaced.suffix)})) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(replaced.source)} };`
				: ''
		}
    return next(url, context);
  },
});`;

	const run = async (
		entry: string,
		env: Record<string, string>,
		replaced?: { suffix: string; source: string },
	) => {
		const child = spawn(
			process.execPath,
			[
				'--disable-warning=ExperimentalWarning',
				'--import',
				`data:text/javascript,${encodeURIComponent(hooks(replaced))}`,
				fileURLToPath(new URL(entry, import.meta.url)),
			],
			{
				env: { PATH: process.env.PATH, HOME: '/nonexistent', ...env },
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		);
		let stderr = '';
		child.stderr.on('data', (data) => (stderr += data));
		const [code] = (await once(child, 'exit')) as [number | null];
		return { code, stderr };
	};

	it('reports a crash of the stdio server and still exits 1', async () => {
		const sink = await ingest();
		try {
			const { code, stderr } = await run(
				'./index.ts',
				{ RETRIEVER_CREDENTIALS_FILE: 'none', SENTRY_DSN: sink.dsn },
				{
					suffix: '/server/create_server.ts',
					source: `export const create_server = () => {
						const canary_local = '${CANARY}';
						const error = new Error('provider said ' + canary_local);
						error.name = 'CanaryError';
						throw error;
					};`,
				},
			);
			expect(code, stderr).toBe(1);
			expect(sink.bodies).toHaveLength(1);
			expect(sink.bodies[0]).not.toContain(CANARY);
			const event = event_of(sink.bodies[0]!);
			expect(event.exception!.values![0]!.type).toBe('CanaryError');
			expect(
				event.exception!.values![0]!.stacktrace!.frames!.length,
			).toBeGreaterThan(0);
		} finally {
			await sink.stop();
		}
	}, 30_000);

	it('reports the guard failing to start and still exits 1', async () => {
		const sink = await ingest();
		const taken = create_tcp_server();
		const taken_port = await listen(taken);
		try {
			const { code, stderr } = await run('./guard.ts', {
				GUARD_LISTEN_HOST: '127.0.0.1',
				GUARD_LISTEN_PORT: '65000',
				GUARD_ALLOWED_HOSTS: '127.0.0.1',
				GUARD_UPSTREAM_PORT: String(taken_port),
				MCP_API_KEY: 'fixture-edge-key',
				SENTRY_DSN: sink.dsn,
			});
			expect(code, stderr).toBe(1);
			expect(stderr).toContain('already in use');
			expect(sink.bodies).toHaveLength(1);
			// The message names the host and port; it must not travel.
			expect(sink.bodies[0]).not.toContain('already in use');
			expect(sink.bodies[0]).not.toContain('orphaned');
			const event = event_of(sink.bodies[0]!);
			const frames = event.exception!.values![0]!.stacktrace!.frames!;
			expect(
				frames.some((frame) =>
					frame.filename?.endsWith('guard_preflight.ts'),
				),
			).toBe(true);
		} finally {
			await new Promise<void>((resolve) =>
				taken.close(() => resolve()),
			);
			await sink.stop();
		}
	}, 30_000);

	it('sends nothing and loads no SDK without SENTRY_DSN', async () => {
		const sink = await ingest();
		try {
			const { code } = await run(
				'./index.ts',
				{ RETRIEVER_CREDENTIALS_FILE: 'none' },
				{
					suffix: '/server/create_server.ts',
					source:
						"export const create_server = () => { throw new Error('boom'); };",
				},
			);
			expect(code).toBe(1);
			expect(sink.bodies).toEqual([]);
		} finally {
			await sink.stop();
		}
	}, 30_000);
});
