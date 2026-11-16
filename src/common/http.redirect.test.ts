import { createServer, type Server } from 'node:http';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	create_error_response,
	public_error_metadata,
} from './errors.js';
import { http_json } from './http.js';
import { provider_json_request } from './provider_request.js';
import { run_with_request_context } from './request_context.js';
import { is_retryable_error } from './retry.js';
import { ErrorType, ProviderError } from './types.js';

// Two loopback listeners are two origins. No external traffic.
const listen = async (server: Server) => {
	await new Promise<void>((resolve) =>
		server.listen(0, '127.0.0.1', resolve),
	);
	const address = server.address();
	if (!address || typeof address === 'string')
		throw new Error('Missing loopback address');
	return `http://127.0.0.1:${address.port}`;
};
const close = async (server: Server) => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
};

describe('http_json redirects', () => {
	let target: Server;
	let origin: Server;
	let target_url: string;
	let origin_url: string;
	let status: number;
	let origin_requests: number;
	let target_headers: Array<Record<string, unknown>>;

	beforeEach(async () => {
		origin_requests = 0;
		target_headers = [];
		target = createServer((request, response) => {
			target_headers.push(request.headers);
			response.setHeader('content-type', 'application/json');
			response.end('{"value":1}');
		});
		target_url = await listen(target);
		origin = createServer((request, response) => {
			origin_requests++;
			request.resume();
			response.writeHead(status, {
				location: `${target_url}/landing?token=PRIVATE`,
			});
			response.end('moved');
		});
		origin_url = await listen(origin);
	});
	afterEach(async () => {
		await Promise.all([close(origin), close(target)]);
	});

	const call = () =>
		http_json('fixture', `${origin_url}/x`, {
			method: 'POST',
			body: '{"q":"secret prompt"}',
			headers: {
				Authorization: 'Bearer SECRET-A',
				'x-api-key': 'SECRET-B',
				'X-Subscription-Token': 'SECRET-C',
				'Content-Type': 'application/json',
			},
		});

	const expect_refused = (error: unknown) => {
		expect(error).toBeInstanceOf(ProviderError);
		expect(error).toMatchObject({
			type: ErrorType.PROVIDER_ERROR,
			provider: 'fixture',
			message:
				'Provider redirected the request; redirects are not followed',
			details: { status, retryable: false, cause: 'redirect' },
		});
		expect(is_retryable_error(error)).toBe(false);
		expect(public_error_metadata(error)).toEqual({
			kind: 'upstream_failure',
			retryable: false,
			provider: 'fixture',
			http_status: status,
		});
		const text = create_error_response(error).error;
		expect(text).toBe(
			`fixture error [PROVIDER_ERROR]: Provider redirected the request; redirects are not followed (endpoint: ${origin_url})`,
		);
		expect(JSON.stringify(error)).not.toMatch(/PRIVATE|landing/);
		expect(target_headers).toEqual([]);
		expect(origin_requests).toBe(1);
	};

	it.each([301, 302, 303, 307, 308])(
		'refuses a %s without contacting the target',
		async (code) => {
			status = code;
			expect_refused(await call().catch((error: unknown) => error));
		},
	);

	it.each([302, 307])(
		'refuses a %s inside a request budget too',
		async (code) => {
			status = code;
			const error = await run_with_request_context(
				undefined,
				() => call(),
				{ http_budget: { limit: 3, used: 0 } },
			).catch((failure: unknown) => failure);
			expect_refused(error);
		},
	);

	it('is not retried by the shared provider request path', async () => {
		status = 307;
		const error = await provider_json_request(
			'fixture',
			{
				url: `${origin_url}/x`,
				headers: { 'x-api-key': 'SECRET-B' },
				timeout_ms: 5000,
				schema: v.object({ value: v.number() }),
				operation: 'fetch items',
				max_retries: 2,
			},
			(data) => data,
		).catch((failure: unknown) => failure);
		expect(error).toMatchObject({
			details: { status: 307, cause: 'redirect' },
		});
		expect(origin_requests).toBe(1);
		expect(target_headers).toEqual([]);
	});
});
