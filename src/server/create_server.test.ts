import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../config/env.js';
import { create_server } from './create_server.js';
import { server_instructions } from './instructions.js';

const original_key = config.search.brave.api_key;
let result_dir: string;
beforeEach(() => {
	result_dir = mkdtempSync(join(tmpdir(), 'retriever-server-test-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', result_dir);
});
afterEach(() => {
	config.search.brave.api_key = original_key;
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(result_dir, { recursive: true, force: true });
});

describe('Retriever request context', () => {
	it('propagates a request cancellation to the provider fetch', async () => {
		config.search.brave.api_key = 'offline-test-key';
		const server = create_server({ name: 'audit', version: '1' });
		const controller = new AbortController();
		let resolve_started!: () => void;
		const started = new Promise<void>((resolve) => {
			resolve_started = resolve;
		});
		let provider_signal: AbortSignal | undefined;
		vi.stubGlobal('fetch', (_url: string, options: RequestInit) => {
			provider_signal = options.signal ?? undefined;
			resolve_started();
			return new Promise((_resolve, reject) => {
				provider_signal?.addEventListener(
					'abort',
					() => reject(provider_signal?.reason),
					{ once: true },
				);
			});
		});
		const pending = server.receive(
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: {
					name: 'web_search',
					arguments: { provider: 'brave', query: 'offline probe' },
				},
			},
			{ signal: controller.signal },
		);
		await started;
		controller.abort();
		expect(provider_signal?.aborted).toBe(true);
		await expect(pending).resolves.toMatchObject({
			id: 1,
			result: { isError: true },
		});
	});
});

describe('advertised capabilities', () => {
	it('does not advertise list-changed notifications it never sends', async () => {
		const server = create_server({ name: 'audit', version: '1' });
		const response = (await server.receive({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'capability-audit', version: '1' },
			},
		})) as {
			result: { capabilities: Record<string, object> };
		};
		const { capabilities } = response.result;
		expect(capabilities.tools).toBeDefined();
		expect(capabilities.resources).toBeDefined();
		expect(capabilities.tools).not.toHaveProperty('listChanged');
		expect(capabilities.resources).not.toHaveProperty('listChanged');
	});

	it('sends the server instructions on initialize', async () => {
		const server = create_server({ name: 'audit', version: '1' });
		const response = (await server.receive({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'instructions-audit', version: '1' },
			},
		})) as { result: { instructions?: string } };
		expect(response.result.instructions).toBe(server_instructions);
	});
});
