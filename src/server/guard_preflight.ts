import { createServer as create_tcp_server } from 'node:net';

/**
 * What the guard needs before it spawns the proxy. Kept apart from
 * http_guard.ts so that start-up does not load node:http (about 35 ms)
 * ahead of the spawn: the proxy then loads while the guard does.
 */

/** Positive, finite integer settings; unlike ports, byte counts may exceed 65535. */
export const parse_guard_integer = (
	raw: string | undefined,
	fallback: number,
	name: string,
	maximum = Number.MAX_SAFE_INTEGER,
): number => {
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (
		!/^\d+$/.test(raw) ||
		!Number.isSafeInteger(value) ||
		value < 1 ||
		value > maximum
	) {
		throw new Error(
			`guard: ${name} must be a positive integer no greater than ${maximum}`,
		);
	}
	return value;
};

/**
 * Default size of the guard's work lane: the number of requests the
 * stdio server admits (RETRIEVER_MAX_INFLIGHT, default 16, at most
 * 256). Above it, extra requests would pass the guard only to be
 * refused downstream with a JSON-RPC "Server busy" error instead of a
 * 429 with Retry-After.
 */
export const default_work_limit = (
	env: Record<string, string | undefined>,
): number =>
	parse_guard_integer(
		env.RETRIEVER_MAX_INFLIGHT,
		16,
		'RETRIEVER_MAX_INFLIGHT',
		256,
	);

/** Fails when something already listens on host:port. */
export const ensure_port_free = (
	host: string,
	port: number,
): Promise<void> =>
	new Promise((resolve, reject) => {
		const probe = create_tcp_server();
		probe.once('error', (error: NodeJS.ErrnoException) =>
			reject(
				error.code === 'EADDRINUSE'
					? new Error(
							`upstream port ${host}:${port} is already in use; stop the process holding it (an orphaned mcp-proxy?) or set GUARD_UPSTREAM_PORT`,
						)
					: error,
			),
		);
		probe.listen({ host, port, exclusive: true }, () =>
			probe.close(() => resolve()),
		);
	});
