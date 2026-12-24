import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { get_job_failure } from '../../../common/job_state.js';
import { get_response_metadata } from '../../../common/response_metadata.js';
import { FirecrawlAgentProvider } from './index.js';

const fetch_mock = vi.fn();
const previous_api_key = config.processing.firecrawl_agent.api_key;
const previous_override_url =
	config.processing.firecrawl_agent.override_url;

const json_response = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});

describe('FirecrawlAgentProvider', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		vi.useFakeTimers();
		config.processing.firecrawl_agent.api_key = 'fc-test-key';
		config.processing.firecrawl_agent.override_url =
			'https://api.firecrawl.dev/v1/agent';
	});

	afterEach(() => {
		config.processing.firecrawl_agent.api_key = previous_api_key;
		config.processing.firecrawl_agent.override_url =
			previous_override_url;
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('sets a conservative explicit budget and current model on every default create', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				success: true,
				id: '12345678-1234-4123-8123-123456789ab3',
			}),
		);
		fetch_mock.mockImplementation(async () =>
			json_response({ status: 'completed', data: 'done' }),
		);
		const promise = new FirecrawlAgentProvider().run_agent(
			'gather docs',
		);
		await vi.advanceTimersByTimeAsync(3000);
		await promise;
		expect(
			JSON.parse(fetch_mock.mock.calls[0][1].body),
		).toMatchObject({ maxCredits: 100, model: 'spark-2' });
	});

	it.each([0, -1, 1.5, NaN, Infinity])(
		'rejects invalid credit cap %s before creating a paid job',
		async (max_credits) => {
			await expect(
				new FirecrawlAgentProvider().run_agent('gather docs', {
					max_credits,
				}),
			).rejects.toMatchObject({ type: 'INVALID_INPUT' });
			expect(fetch_mock).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ success: false, error: 'PRIVATE_START_CANARY' },
		{ success: true, error: 'PRIVATE_START_CANARY' },
	])(
		'reports a refused start with fixed text only: %j',
		async (body) => {
			fetch_mock.mockImplementation(async () => json_response(body));
			const error = await new FirecrawlAgentProvider()
				.run_agent('docs')
				.catch((failure: unknown) => failure);
			expect(error).toMatchObject({
				type: 'PROVIDER_ERROR',
				message: 'Failed to start agent: no job ID returned',
			});
			expect(JSON.stringify(error)).not.toContain(
				'PRIVATE_START_CANARY',
			);
			expect(String((error as Error).message)).not.toContain(
				'PRIVATE_START_CANARY',
			);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('rejects a malformed provider job ID rather than interpolating it into a URL', async () => {
		fetch_mock.mockImplementation(async () =>
			json_response({ success: true, id: '../private' }),
		);
		const promise = new FirecrawlAgentProvider()
			.run_agent('docs')
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(1);
		expect(await promise).toMatchObject({
			type: 'PROVIDER_ERROR',
			details: { retryable: false },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it('defaults to the official v2 endpoint', () => {
		expect(config.processing.firecrawl_agent.base_url).toBe(
			'https://api.firecrawl.dev/v2/agent',
		);
	});

	it('never falls back from a private override after an endpoint failure', async () => {
		config.processing.firecrawl_agent.override_url =
			'https://private.test/agent';
		fetch_mock.mockImplementation(
			async () => new Response('Cannot POST /agent', { status: 404 }),
		);
		await expect(
			new FirecrawlAgentProvider().run_agent('private task'),
		).rejects.toBeInstanceOf(Error);
		expect(fetch_mock.mock.calls.map(([url]) => url)).toEqual([
			'https://private.test/agent',
		]);
	});

	it.each([null, false, 0])(
		'preserves completed falsy JSON %j',
		async (data) => {
			fetch_mock.mockImplementationOnce(async () =>
				json_response({
					success: true,
					id: '12345678-1234-4123-8123-123456789ab4',
				}),
			);
			fetch_mock.mockImplementation(async () =>
				json_response({ status: 'completed', data }),
			);
			const promise = new FirecrawlAgentProvider()
				.run_agent('gather docs')
				.catch((error) => error);
			await vi.advanceTimersByTimeAsync(3000);
			const result = await promise;
			expect(result.content).toBe(JSON.stringify(data));
			expect(result.metadata?.structured_data).toEqual(data);
		},
	);

	it('returns the completed agent data', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				success: true,
				id: '12345678-1234-4123-8123-123456789ab1',
			}),
		);
		fetch_mock.mockImplementation(async () =>
			json_response({
				success: true,
				status: 'completed',
				data: 'Gathered findings',
			}),
		);

		const promise = new FirecrawlAgentProvider().run_agent(
			'find the docs',
		);
		await vi.advanceTimersByTimeAsync(3000);
		const result = await promise;

		expect(result).toMatchObject({
			content: 'Gathered findings',
			source_provider: 'firecrawl_agent',
		});
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});

	it.each([
		{
			label: 'unknown status',
			body: { status: 'invalid' },
			type: 'PROVIDER_ERROR',
		},
		{
			label: 'malformed body',
			body: { status: 7 },
			type: 'PROVIDER_ERROR',
			transient: true,
		},
		{
			label: 'invalid JSON',
			raw: 'private-provider-echo',
			type: 'PROVIDER_ERROR',
			transient: true,
		},
		{
			label: 'upstream error',
			status: 500,
			type: 'PROVIDER_ERROR',
			transient: true,
		},
		{ label: 'authentication', status: 401, type: 'API_ERROR' },
		{
			label: 'entitlement',
			status: 403,
			type: 'ENTITLEMENT_REQUIRED',
		},
		{ label: 'missing job', status: 404, type: 'API_ERROR' },
		{
			label: 'failed job',
			body: { status: 'failed' },
			type: 'PROVIDER_ERROR',
		},
		{
			label: 'error job',
			body: { status: 'error' },
			type: 'PROVIDER_ERROR',
		},
		{
			label: 'cancelled job',
			body: { status: 'cancelled' },
			type: 'PROVIDER_ERROR',
		},
		{
			label: 'missing data',
			body: { status: 'completed' },
			type: 'PROVIDER_ERROR',
		},
	])(
		'retains the accepted ID and error on $label',
		async (fixture) => {
			const job_id = '12345678-1234-4123-8123-123456789abc';
			fetch_mock
				.mockResolvedValueOnce(
					json_response({ success: true, id: job_id }),
				)
				.mockImplementation(
					async () =>
						new Response(
							fixture.raw ??
								JSON.stringify({
									...fixture.body,
									private: 'private-provider-echo',
								}),
							{ status: fixture.status ?? 200 },
						),
				);
			const promise = new FirecrawlAgentProvider()
				.run_agent('private-prompt')
				.catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(3 * 3000);
			const error = await promise;
			// A transient failure is polled through up to three times in
			// a row, like crawl and extract; anything else ends the wait.
			const polls = Array.from(
				{ length: fixture.transient ? 3 : 1 },
				() => 'GET',
			);
			if (fixture.body?.status === 'cancelled') {
				expect(error).toMatchObject({
					metadata: { job_id, status: 'cancelled' },
				});
				expect(
					fetch_mock.mock.calls.map(([, options]) => options.method),
				).toEqual(['POST', ...polls]);
				return;
			}
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({
				type: fixture.type,
				details: {
					job_id,
					recovery: expect.stringContaining('action="status"'),
				},
			});
			expect(JSON.stringify(error)).toContain('action=\\"cancel\\"');
			expect(error).toMatchObject({
				details: { job_id, retryable: false },
			});
			expect(JSON.stringify(error)).not.toContain('private-');
			expect(
				fetch_mock.mock.calls.map(([, options]) => options.method),
			).toEqual(['POST', ...polls]);
		},
	);

	it('polls through transient status failures to the result', async () => {
		const job_id = '12345678-1234-4123-8123-123456789abd';
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: job_id }),
			)
			.mockResolvedValueOnce(new Response('{}', { status: 500 }))
			.mockResolvedValueOnce(new Response('not json'))
			.mockResolvedValueOnce(
				json_response({ status: 'completed', data: 'Found it' }),
			);
		const promise = new FirecrawlAgentProvider()
			.run_agent('find something')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(3 * 3000);
		expect(await promise).toMatchObject({
			content: 'Found it',
			metadata: { job_id },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	});

	it.each(['status', 'cancel'] as const)(
		'gives a %s read a short timer of its own, not the job budget',
		async (action) => {
			const job_id = '12345678-1234-4123-8123-123456789abe';
			fetch_mock.mockImplementation(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) =>
						init.signal?.addEventListener('abort', () =>
							reject(init.signal?.reason),
						),
					),
			);
			let settled = false;
			const promise = new FirecrawlAgentProvider()
				.manage_job(action, job_id)
				.catch((error: unknown) => error)
				.finally(() => {
					settled = true;
				});
			await vi.advanceTimersByTimeAsync(30_000);
			expect(settled).toBe(true);
			expect(await promise).toMatchObject({
				details: { cause: 'timeout', job_id },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	const JOB = '12345678-1234-4123-8123-123456789abf';
	const credit_stop = {
		success: true,
		status: 'failed',
		stopReason: 'credit_limit_reached',
		error: 'PRIVATE_STOP_CANARY',
		partial: { name: 'partial-proof' },
		partialSchemaValid: false,
		creditsUsed: 0,
	};
	const read_status = (body: unknown) => {
		fetch_mock.mockImplementation(async () => json_response(body));
		return new FirecrawlAgentProvider()
			.manage_job('status', JOB)
			.catch((error: unknown) => error) as Promise<any>;
	};

	it.each(['status', 'wait'])(
		'keeps what a credit stop gathered, in %s mode',
		async (mode) => {
			let error: any;
			if (mode === 'status') error = await read_status(credit_stop);
			else {
				fetch_mock
					.mockResolvedValueOnce(
						json_response({ success: true, id: JOB }),
					)
					.mockResolvedValueOnce(json_response(credit_stop));
				const pending = new FirecrawlAgentProvider()
					.run_agent('docs')
					.catch((failure: unknown) => failure);
				await vi.advanceTimersByTimeAsync(3000);
				error = await pending;
			}
			expect(error).toMatchObject({
				type: 'PROVIDER_ERROR',
				message: 'Agent job did not complete successfully',
				details: { job_id: JOB },
			});
			const failure = get_job_failure(error);
			expect(failure?.job).toMatchObject({
				state: 'failed',
				partial: true,
			});
			expect(failure?.result).toMatchObject({
				metadata: {
					structured_data: { name: 'partial-proof' },
					stop_reason: 'credit_limit_reached',
					partial_schema_valid: false,
				},
			});
			expect(get_response_metadata(error)?.usage).toEqual({
				credits: 0,
			});
			expect(JSON.stringify([error, failure])).not.toContain(
				'PRIVATE_STOP_CANARY',
			);
		},
	);

	it.each([
		['another stop reason', { stopReason: 'PRIVATE_REASON_CANARY' }],
		['no stop reason', { stopReason: undefined }],
		['no partial', { partial: null }],
	])(
		'reports a failed job with %s without evidence',
		async (_, body) => {
			const failure = get_job_failure(
				await read_status({ ...credit_stop, ...body }),
			);
			expect(failure?.job).toMatchObject({
				state: 'failed',
				partial: false,
			});
			expect(failure?.result).toBeUndefined();
		},
	);

	it('keeps earlier evidence when a credit stop delivers no partial', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: JOB }),
			)
			.mockResolvedValueOnce(
				json_response({ status: 'processing', data: { found: 1 } }),
			)
			.mockResolvedValueOnce(
				json_response({ ...credit_stop, partial: null }),
			);
		const pending = new FirecrawlAgentProvider()
			.run_agent('docs')
			.catch((failure: unknown) => failure);
		await vi.advanceTimersByTimeAsync(6000);
		const failure = get_job_failure(await pending);
		expect(failure?.job).toMatchObject({
			state: 'failed',
			partial: true,
		});
		expect(failure?.result).toMatchObject({
			metadata: { structured_data: { found: 1 } },
		});
	});

	it('passes on the schema verdict only when Firecrawl gave one', async () => {
		const verdict = async (partialSchemaValid: unknown) =>
			(
				get_job_failure(
					await read_status({ ...credit_stop, partialSchemaValid }),
				)!.result as any
			).metadata.partial_schema_valid;
		expect(await verdict(true)).toBe(true);
		expect(await verdict(undefined)).toBeUndefined();
		expect(await verdict('PRIVATE')).toBeUndefined();
	});

	it('reports a cancel as requested until a status read confirms it', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ success: true }),
		);
		const provider = new FirecrawlAgentProvider();
		const cancelled = await provider.manage_job('cancel', JOB);
		expect(get_response_metadata(cancelled)).toEqual({
			job: {
				id: JOB,
				state: 'unknown',
				partial: false,
				resumable: true,
				cancellation: 'unconfirmed',
			},
		});
		expect(cancelled.metadata).toMatchObject({
			job_id: JOB,
			status: 'unknown',
		});
		expect(JSON.parse(cancelled.content).message).toBe(
			'Cancellation requested, not yet confirmed. Call firecrawl_agent with action="status" and this job_id for the final state and credits; a cancelled job can end as failed.',
		);

		const error = await read_status({
			status: 'failed',
			error: 'PRIVATE_CANCEL_CANARY',
			creditsUsed: 3,
		});
		expect(get_response_metadata(error)).toMatchObject({
			job: { state: 'failed', resumable: false },
			usage: { credits: 3 },
		});
		expect(JSON.stringify(error)).not.toContain('CANARY');
	});

	it('returns a resumable job payload when polling exhausts while still processing', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				success: true,
				id: '12345678-1234-4123-8123-123456789ab2',
			}),
		);
		fetch_mock.mockImplementation(async () =>
			json_response({
				success: true,
				status: 'processing',
				model: 'spark-1-mini',
				creditsUsed: 12,
			}),
		);

		const promise = new FirecrawlAgentProvider().run_agent(
			'find the docs',
		);
		await vi.advanceTimersByTimeAsync(60 * 3000);
		const result = await promise;

		expect(JSON.parse(result.content)).toMatchObject({
			message:
				'Local wait stopped; the remote job may still be running. Use firecrawl_agent action="status" or action="cancel" with this job_id, not a new start.',
			job_id: '12345678-1234-4123-8123-123456789ab2',
			status: 'unknown',
			wait_interrupted: 'timeout',
		});
		// One start plus 59 polls; the deadline prevents a GET at expiry.
		expect(fetch_mock).toHaveBeenCalledTimes(60);
	});
});
