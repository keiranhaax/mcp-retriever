#!/usr/bin/env node
// Offline benchmark of one MCP tools/call through the production stack.
//
//   node scripts/bench-tool-call.mjs --json > result.json
//
// The two most used tools, web_search (provider searxng) and
// web_extract (provider firecrawl, scrape), are called through
// dist/guard.js -> mcp-proxy (loopback) -> dist/index.js (stdio). Real
// providers are replaced by loopback fakes that SEARXNG_URL and
// FIRECRAWL_BASE_URL point at, so the numbers cover only code this
// repository owns plus the proxy it ships. Nothing leaves the machine.
//
// Per tool it reports latency (p50/p95/p99) at concurrency 1, latency
// and throughput at the requested concurrency, CPU milliseconds per
// call summed over the process tree (read from /proc), and peak
// resident memory per process. It also times cold starts.
//
// --layer picks how deep into the stack the client talks, so the cost
// of each layer is the difference between two runs:
//   full   guard -> proxy -> stdio server (default)
//   proxy  proxy -> stdio server (no guard)
//   stdio  stdio server over a pipe (no HTTP layers)
//   fake   straight to the fake provider (the loopback floor)
//
// The guard rate limit is raised to one million requests per window;
// everything else keeps its production default. A random API key lives
// only in this process. Temporary files are removed and every child
// process is stopped, also on failure and on SIGINT or SIGTERM.
// Linux only: CPU and memory come from /proc.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from 'node:fs';
import {
	Agent,
	createServer as create_http_server,
	request as http_request,
} from 'node:http';
import { createServer as create_tcp_server } from 'node:net';
import {
	arch,
	cpus,
	loadavg,
	release,
	tmpdir,
	totalmem,
} from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = `Usage: node scripts/bench-tool-call.mjs [options]
  --root <dir>         checkout holding dist/ and node_modules/
                       (default: the checkout this script is in)
  --iterations <n>     measured calls per tool and phase (200)
  --warmup <n>         discarded calls per tool (30)
  --concurrency <n>    concurrency of the throughput phase (8)
  --tools <list>       web_search,web_extract (default both)
  --layer <name>       full | proxy | stdio | fake (full)
  --protocol <name>    legacy (2025-11-25) | modern (2026-07-28)
  --cold-runs <n>      cold starts to time per kind (5, 0 skips)
  --cpu-prof-dir <d>   write V8 CPU profiles of every process there;
                       slows the run, so numbers are not comparable
  --cpu-prof-interval <us>  profile sampling interval (500)
  --json               print the JSON results on stdout
  --help               this text
The human summary always goes to stderr.
`;

const { values: opts } = parseArgs({
	options: {
		root: { type: 'string' },
		iterations: { type: 'string', default: '200' },
		warmup: { type: 'string', default: '30' },
		concurrency: { type: 'string', default: '8' },
		tools: { type: 'string', default: 'web_search,web_extract' },
		layer: { type: 'string', default: 'full' },
		protocol: { type: 'string', default: 'legacy' },
		'cold-runs': { type: 'string', default: '5' },
		'cpu-prof-dir': { type: 'string' },
		'cpu-prof-interval': { type: 'string', default: '500' },
		json: { type: 'boolean', default: false },
		help: { type: 'boolean', short: 'h', default: false },
	},
	strict: true,
});
if (opts.help) {
	process.stderr.write(USAGE);
	process.exit(0);
}

const log = (text) => process.stderr.write(`${text}\n`);
const fail = (message) => {
	log(`bench: ${message}`);
	process.exit(2);
};
const whole = (raw, name, minimum) => {
	const value = Number(raw);
	if (!Number.isInteger(value) || value < minimum)
		fail(`--${name} must be an integer of at least ${minimum}`);
	return value;
};
const iterations = whole(opts.iterations, 'iterations', 1);
const warmup = whole(opts.warmup, 'warmup', 0);
const concurrency = whole(opts.concurrency, 'concurrency', 1);
const cold_runs = whole(opts['cold-runs'], 'cold-runs', 0);
const tools = opts.tools.split(',').map((name) => name.trim());
for (const name of tools)
	if (!['web_search', 'web_extract'].includes(name))
		fail(`unknown tool ${name}`);
if (!['full', 'proxy', 'stdio', 'fake'].includes(opts.layer))
	fail('--layer must be full, proxy, stdio or fake');
if (!['legacy', 'modern'].includes(opts.protocol))
	fail('--protocol must be legacy or modern');
if (process.platform !== 'linux')
	fail('Linux only: CPU and memory come from /proc');

const layer = opts.layer;
const modern = opts.protocol === 'modern';
const root = resolve(
	opts.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'),
);
const guard_entry = join(root, 'dist', 'guard.js');
const server_entry = join(root, 'dist', 'index.js');
const proxy_package = join(
	root,
	'node_modules',
	'mcp-proxy',
	'package.json',
);
for (const path of [guard_entry, server_entry, proxy_package])
	if (!statSync(path, { throwIfNoEntry: false }))
		fail(`missing ${path}; build the checkout first`);
const proxy_entry = (() => {
	const pkg = JSON.parse(readFileSync(proxy_package, 'utf8'));
	return join(dirname(proxy_package), pkg.bin['mcp-proxy']);
})();

const round = (value, places = 3) => {
	const scale = 10 ** places;
	return Math.round(value * scale) / scale;
};

// ---------------------------------------------------------------
// Fake providers: deterministic bodies from a fixed seed.

const make_random = (seed) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const WORDS = (
	'index query provider latency schema search result ranking ' +
	'retrieval token budget cache stream request response server ' +
	'client protocol header payload timeout retry backoff cursor ' +
	'document section summary markdown parser engine crawler ' +
	'snippet source domain metadata pipeline throughput benchmark'
).split(' ');
const ODD_WORDS = [
	'café',
	'naïve',
	'Zürich',
	'São Paulo',
	'résumé',
	'Привет',
	'мир',
	'Ελληνικά',
	'日本語のテキスト',
	'中文内容',
	'—',
	'“quoted”',
	'🚀',
	'😀',
];
const TICK = '`';
const pick = (random, list) =>
	list[Math.floor(random() * list.length)];
const sentence = (random, host) => {
	const words = [];
	const count = 8 + Math.floor(random() * 11);
	for (let i = 0; i < count; i++) {
		const roll = random();
		if (roll < 0.1) words.push(pick(random, ODD_WORDS));
		else if (roll < 0.15) {
			const label = pick(random, WORDS) + ' ' + pick(random, WORDS);
			const path =
				pick(random, WORDS) + '/' + Math.floor(random() * 900);
			words.push(
				'[' + label + '](https://' + host + '/' + path + ')',
			);
		} else if (roll < 0.2)
			words.push(TICK + pick(random, WORDS) + '()' + TICK);
		else words.push(pick(random, WORDS));
	}
	const text = words.join(' ');
	return text[0].toUpperCase() + text.slice(1) + '.';
};

/** About target_bytes of markdown: headings, links, code, tables. */
const make_markdown = (target_bytes) => {
	const random = make_random(20261207);
	const host = 'docs.example.com';
	const parts = [];
	let bytes = 0;
	let section = 0;
	const add = (text) => {
		parts.push(text);
		bytes += Buffer.byteLength(text);
	};
	add('# Retriever benchmark page\n\n');
	while (bytes < target_bytes) {
		section++;
		add(
			'## Section ' +
				section +
				': ' +
				pick(random, WORDS) +
				' ' +
				pick(random, WORDS) +
				'\n\n',
		);
		for (let p = 0; p < 4; p++) {
			const lines = [];
			for (let s = 0; s < 3 + Math.floor(random() * 4); s++)
				lines.push(sentence(random, host));
			add(lines.join(' ') + '\n\n');
		}
		add('### Notes ' + section + '\n\n');
		for (let i = 0; i < 5; i++)
			add('- ' + sentence(random, host) + '\n');
		const fence = TICK.repeat(3);
		add(
			'\n' +
				fence +
				'ts\nexport const ' +
				pick(random, WORDS) +
				'_' +
				section +
				' = async (input: string) => {\n\tconst result = ' +
				'await fetch("https://' +
				host +
				'/api/' +
				section +
				'", { method: "POST", body: input });\n\treturn result.json(); // ' +
				pick(random, ODD_WORDS) +
				'\n};\n' +
				fence +
				'\n\n',
		);
		add('| name | value | note |\n| --- | --- | --- |\n');
		for (let i = 0; i < 4; i++)
			add(
				'| ' +
					pick(random, WORDS) +
					' | ' +
					Math.floor(random() * 10000) +
					' | ' +
					pick(random, ODD_WORDS) +
					' |\n',
			);
		add('\n');
	}
	return parts.join('');
};

const make_search_body = () => {
	const random = make_random(1207);
	const engines = ['duckduckgo', 'brave', 'google', 'bing', 'mojeek'];
	const results = Array.from({ length: 18 }, (_, i) => {
		const host =
			'www.' +
			pick(random, WORDS) +
			'-' +
			pick(random, WORDS) +
			'.example.org';
		const path =
			'/' + pick(random, WORDS) + '/' + pick(random, WORDS) + '-' + i;
		return {
			url: 'https://' + host + path,
			title: sentence(random, host).slice(0, 70),
			content: [1, 2, 3].map(() => sentence(random, host)).join(' '),
			engine: pick(random, engines),
			engines: [pick(random, engines), pick(random, engines)],
			parsed_url: ['https', host, path, '', '', ''],
			template: 'default.html',
			positions: [i + 1, i + 3],
			score: round(10 - i * 0.4 + random(), 4),
			category: 'general',
			priority: '',
			publishedDate: random() < 0.4 ? '2026-11-02T08:30:00' : null,
			thumbnail: '',
			img_src: '',
		};
	});
	return Buffer.from(
		JSON.stringify({
			query: 'benchmark',
			number_of_results: 0,
			results,
			answers: [],
			corrections: [],
			infoboxes: [],
			suggestions: ['retrieval benchmark', 'search latency'],
			unresponsive_engines: [],
		}),
	);
};

const make_scrape_body = () =>
	Buffer.from(
		JSON.stringify({
			success: true,
			data: {
				markdown: make_markdown(150_000),
				metadata: {
					title: 'Retriever benchmark page',
					description: 'A deterministic page for benchmarking.',
					language: 'en',
					sourceURL: 'https://docs.example.com/guide',
					url: 'https://docs.example.com/guide',
					statusCode: 200,
					contentType: 'text/html; charset=utf-8',
					creditsUsed: 1,
				},
			},
		}),
	);

const start_fakes = async () => {
	const bodies = {
		search: make_search_body(),
		scrape: make_scrape_body(),
	};
	const hits = { search: 0, scrape: 0, other: 0 };
	const reply = (res, body) => {
		res.writeHead(200, {
			'Content-Type': 'application/json',
			'Content-Length': body.length,
		});
		res.end(body);
	};
	const server = create_http_server((req, res) => {
		const path = req.url?.split('?')[0];
		req.resume();
		if (req.method === 'GET' && path === '/search') {
			hits.search++;
			reply(res, bodies.search);
		} else if (req.method === 'POST' && path === '/v2/scrape') {
			hits.scrape++;
			req.once('end', () => reply(res, bodies.scrape));
		} else {
			hits.other++;
			res.writeHead(404).end();
		}
	});
	await new Promise((done) => server.listen(0, '127.0.0.1', done));
	return {
		port: server.address().port,
		hits,
		bodies,
		close: () => server.close(),
	};
};

// ---------------------------------------------------------------
// Processes: spawn, find, measure, stop.

const clock_ticks =
	Number(
		execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }),
	) || 100;

const proc_stat = (pid) => {
	const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
	const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
	return {
		ppid: Number(rest[1]),
		pgrp: Number(rest[2]),
		cpu_ms:
			((Number(rest[11]) + Number(rest[12])) * 1000) / clock_ticks,
	};
};
const all_pids = () =>
	readdirSync('/proc')
		.filter((name) => /^\d+$/.test(name))
		.map(Number);
const safely = (read, fallback) => {
	try {
		return read();
	} catch {
		return fallback;
	}
};
const children_of = (parent) =>
	all_pids().filter(
		(pid) => safely(() => proc_stat(pid).ppid, -1) === parent,
	);
const group_members = (pgid) =>
	all_pids().filter(
		(pid) => safely(() => proc_stat(pid).pgrp, -1) === pgid,
	);
const memory_mb = (pid) => {
	const text = readFileSync(`/proc/${pid}/status`, 'utf8');
	const kib = (name) =>
		Number(
			text.match(new RegExp('^' + name + ':\\s+(\\d+) kB', 'm'))?.[1],
		);
	return {
		peak_mb: round(kib('VmHWM') / 1024, 1),
		now_mb: round(kib('VmRSS') / 1024, 1),
	};
};

const groups = new Set();
const kill_groups = (signal) => {
	for (const pgid of groups)
		safely(() => process.kill(-pgid, signal));
};

// Fences fetch to the loopback fakes, and makes SIGTERM write the CPU
// profile instead of killing the process outright.
const NET_GUARD =
	'const f=globalThis.fetch;globalThis.fetch=(u,o)=>{' +
	"const h=new URL(typeof u==='object'&&'url' in u?u.url:String(u)).hostname;" +
	"if(h!=='127.0.0.1'){console.error('BENCH_NETWORK_ATTEMPT');" +
	"throw new Error('blocked')}return f(u,o)};";
const EXIT_ON_TERM =
	"process.on('SIGTERM',()=>process.exit(0));" +
	"process.on('SIGINT',()=>process.exit(0));";
const preload = (source) =>
	'--import=data:text/javascript,' + encodeURIComponent(source);

const spawn_group = (command, args, env, piped) => {
	const child = spawn(process.execPath, [command, ...args], {
		env,
		stdio: [
			piped ? 'pipe' : 'ignore',
			piped ? 'pipe' : 'ignore',
			'pipe',
		],
		detached: true,
	});
	groups.add(child.pid);
	let tail = '';
	child.stderr.on('data', (chunk) => {
		tail = (tail + chunk).slice(-4000);
	});
	const exited = new Promise((done) => child.once('exit', done));
	return { child, exited, tail: () => tail };
};

// SIGTERM first, then wait for the whole process group; whatever is
// left after the deadline is killed and counted as an orphan.
const stop_group = async (proc, problems) => {
	const { child } = proc;
	if (child.exitCode === null && child.signalCode === null)
		child.kill('SIGTERM');
	await Promise.race([proc.exited, delay(8000)]);
	const deadline = Date.now() + 8000;
	while (group_members(child.pid).length && Date.now() < deadline)
		await delay(20);
	const left = group_members(child.pid);
	if (left.length) {
		safely(() => process.kill(-child.pid, 'SIGKILL'));
		problems.push(
			`${left.length} process(es) outlived their parent and were killed`,
		);
	}
	groups.delete(child.pid);
};

const unused_port = async () => {
	const socket = create_tcp_server();
	await new Promise((done) => socket.listen(0, '127.0.0.1', done));
	const { port } = socket.address();
	await new Promise((done) => socket.close(done));
	return port;
};

// ---------------------------------------------------------------
// Calls: one tools/call, timed from request write to last byte.

const CALL_META = {
	'io.modelcontextprotocol/protocolVersion': '2026-07-28',
	'io.modelcontextprotocol/clientInfo': {
		name: 'bench',
		version: '1',
	},
	'io.modelcontextprotocol/clientCapabilities': {},
};

const make_args = (tool, n) =>
	tool === 'web_search'
		? { provider: 'searxng', query: `benchmark query ${n}` }
		: {
				provider: 'firecrawl',
				url: `https://docs.example.com/guide/${n}`,
			};

const check_result = (tool, message) => {
	const result = message?.result;
	if (
		!result ||
		result.isError ||
		result.structuredContent?.ok !== true
	)
		throw new Error(
			`${tool} did not return ok: ${JSON.stringify(message).slice(0, 300)}`,
		);
};

const parse_body = (type, text) => {
	if (!type.includes('text/event-stream')) return JSON.parse(text);
	return text
		.split('\n')
		.filter((line) => line.startsWith('data:'))
		.map((line) => JSON.parse(line.slice(5)))
		.at(-1);
};

const http_exchange = (agent, port, method, path, headers, body) =>
	new Promise((done, reject) => {
		const started = performance.now();
		const req = http_request(
			{
				host: '127.0.0.1',
				port,
				path,
				method,
				agent,
				headers: body
					? { ...headers, 'Content-Length': body.length }
					: headers,
			},
			(res) => {
				const chunks = [];
				res.on('data', (chunk) => chunks.push(chunk));
				res.on('error', reject);
				res.on('end', () =>
					done({
						ms: performance.now() - started,
						status: res.statusCode,
						type: res.headers['content-type'] ?? '',
						body: Buffer.concat(chunks),
					}),
				);
			},
		);
		req.setTimeout(30_000, () =>
			req.destroy(new Error('request timed out')),
		);
		req.on('error', reject);
		req.end(body);
	});

const make_http_caller = (port, key) => {
	const agent = new Agent({ keepAlive: true });
	let id = 0;
	const headers = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
		'X-API-Key': key,
		'MCP-Protocol-Version': modern ? '2026-07-28' : '2025-11-25',
	};
	return {
		agent,
		ready: () => http_exchange(agent, port, 'GET', '/ready', headers),
		call: async (tool, args) => {
			const body = Buffer.from(
				JSON.stringify({
					jsonrpc: '2.0',
					id: ++id,
					method: 'tools/call',
					params: {
						name: tool,
						arguments: args,
						...(modern ? { _meta: CALL_META } : {}),
					},
				}),
			);
			const reply = await http_exchange(
				agent,
				port,
				'POST',
				'/mcp',
				{
					...headers,
					...(modern
						? { 'Mcp-Method': 'tools/call', 'Mcp-Name': tool }
						: {}),
				},
				body,
			);
			if (reply.status !== 200)
				throw new Error(`${tool}: HTTP ${reply.status}`);
			check_result(
				tool,
				parse_body(reply.type, reply.body.toString()),
			);
			return { ms: reply.ms, bytes: reply.body.length };
		},
	};
};

const make_fake_caller = (fakes) => {
	const agent = new Agent({ keepAlive: true });
	const json = { 'Content-Type': 'application/json' };
	return async (tool, args) => {
		if (tool === 'web_search') {
			const query = new URLSearchParams({
				q: args.query,
				format: 'json',
				pageno: '1',
			});
			const reply = await http_exchange(
				agent,
				fakes.port,
				'GET',
				`/search?${query}`,
				json,
			);
			if (!JSON.parse(reply.body).results?.length)
				throw new Error('fake search returned no results');
			return { ms: reply.ms, bytes: reply.body.length };
		}
		const reply = await http_exchange(
			agent,
			fakes.port,
			'POST',
			'/v2/scrape',
			json,
			Buffer.from(
				JSON.stringify({ url: args.url, formats: ['markdown'] }),
			),
		);
		if (JSON.parse(reply.body).success !== true)
			throw new Error('fake scrape failed');
		return { ms: reply.ms, bytes: reply.body.length };
	};
};

// ---------------------------------------------------------------
// Stacks: what the client talks to.

const find_only_child = async (parent, what) => {
	for (let attempt = 0; attempt < 100; attempt++) {
		const found = children_of(parent);
		if (found.length === 1) return found[0];
		if (found.length > 1)
			throw new Error(
				`${what}: expected one child, found ${found.length}`,
			);
		await delay(20);
	}
	throw new Error(`${what}: no child process appeared`);
};

const clear_results = (dir) => {
	for (const name of safely(() => readdirSync(dir), []))
		rmSync(join(dir, name), { force: true });
};

const stack_api = (pids, call, results_dir, extra) => ({
	pids,
	call,
	// The result store rescans its directory on every write, so each
	// phase starts from an empty one to see the same growth.
	reset_results: () => clear_results(results_dir),
	cpu: () =>
		Object.fromEntries(
			Object.entries(pids).map(([role, pid]) => [
				role,
				proc_stat(pid).cpu_ms,
			]),
		),
	memory: () =>
		Object.fromEntries(
			Object.entries(pids).map(([role, pid]) => [
				role,
				memory_mb(pid),
			]),
		),
	...extra,
});

// guard -> proxy -> server, or proxy -> server.
const start_http_stack = async (ctx, kind, node_options) => {
	const key = randomUUID();
	const port = await unused_port();
	const upstream = kind === 'full' ? await unused_port() : port;
	const started = performance.now();
	const env = ctx.env(node_options);
	const proc =
		kind === 'full'
			? spawn_group(
					guard_entry,
					[],
					{
						...env,
						MCP_API_KEY: key,
						GUARD_LISTEN_HOST: '127.0.0.1',
						GUARD_LISTEN_PORT: String(port),
						GUARD_UPSTREAM_PORT: String(upstream),
						GUARD_ALLOWED_HOSTS: `127.0.0.1:${port}`,
						GUARD_RATE_LIMIT_REQUESTS: '1000000',
					},
					false,
				)
			: spawn_group(
					proxy_entry,
					[
						'--host',
						'127.0.0.1',
						'--port',
						String(port),
						'--stateless',
						'--server',
						'stream',
						'--no-eventStore',
						'--maxBodySize',
						String(4 * 1024 * 1024),
						'--',
						process.execPath,
						server_entry,
					],
					{ ...env, MCP_PROXY_API_KEY: key },
					false,
				);
	const caller = make_http_caller(port, key);
	try {
		while (true) {
			if (proc.child.exitCode !== null)
				throw new Error('exited during startup');
			if (performance.now() - started > 30_000)
				throw new Error('not ready within 30 s');
			const ready = await caller.ready().catch(() => undefined);
			if (ready?.status === 200) break;
			await delay(5);
		}
		const startup_ms = performance.now() - started;
		const pids = {};
		if (kind === 'full') {
			pids.guard = proc.child.pid;
			pids.proxy = await find_only_child(pids.guard, 'guard');
		} else pids.proxy = proc.child.pid;
		pids.server = await find_only_child(pids.proxy, 'proxy');
		return stack_api(pids, caller.call, env.RETRIEVER_RESULT_DIR, {
			startup_ms,
			stop: async () => {
				caller.agent.destroy();
				await stop_group(proc, ctx.problems);
			},
		});
	} catch (error) {
		const tail = proc.tail().replaceAll(key, '[redacted]');
		await stop_group(proc, ctx.problems);
		throw new Error(`${kind} stack: ${error.message}\n${tail}`);
	}
};

// The stdio server over a pipe, newline-delimited JSON-RPC.
const start_stdio_stack = async (ctx, node_options) => {
	const started = performance.now();
	const env = ctx.env(node_options);
	const proc = spawn_group(server_entry, [], env, true);
	const { child } = proc;
	const pending = new Map();
	let buffer = '';
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (chunk) => {
		const arrived = performance.now();
		buffer += chunk;
		let end;
		while ((end = buffer.indexOf('\n')) >= 0) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			if (!line.trim()) continue;
			const message = safely(() => JSON.parse(line));
			const waiter = pending.get(message?.id);
			if (!waiter) continue;
			pending.delete(message.id);
			waiter.done({ arrived, message, bytes: line.length });
		}
	});
	child.stdin.on('error', () => {});
	void proc.exited.then(() => {
		for (const waiter of pending.values())
			waiter.reject(new Error('stdio server exited'));
		pending.clear();
	});
	let id = 0;
	const request = (method, params) =>
		new Promise((done, reject) => {
			const mine = ++id;
			const timer = setTimeout(
				() => reject(new Error(`stdio ${method} timed out`)),
				30_000,
			);
			pending.set(mine, {
				done: (reply) => {
					clearTimeout(timer);
					done(reply);
				},
				reject,
			});
			child.stdin.write(
				JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) +
					'\n',
			);
		});
	try {
		await request('initialize', {
			protocolVersion: '2025-11-25',
			capabilities: {},
			clientInfo: { name: 'bench', version: '1' },
		});
		child.stdin.write(
			'{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
		);
		const listed = await request('tools/list', {});
		const startup_ms = listed.arrived - started;
		const call = async (tool, args) => {
			const sent = performance.now();
			const reply = await request('tools/call', {
				name: tool,
				arguments: args,
			});
			const ms = reply.arrived - sent;
			check_result(tool, reply.message);
			return { ms, bytes: reply.bytes };
		};
		return stack_api(
			{ server: child.pid },
			call,
			env.RETRIEVER_RESULT_DIR,
			{
				startup_ms,
				tools_listed: listed.message.result.tools.length,
				stderr: () => proc.tail(),
				stop: async () => {
					child.stdin.end();
					await stop_group(proc, ctx.problems);
				},
			},
		);
	} catch (error) {
		const tail = proc.tail();
		await stop_group(proc, ctx.problems);
		throw new Error(`stdio stack: ${error.message}\n${tail}`);
	}
};

// ---------------------------------------------------------------
// Statistics and phases.

const percentile = (sorted, p) =>
	sorted[
		Math.min(
			sorted.length - 1,
			Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
		)
	];
const summarize = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const sum = sorted.reduce((total, value) => total + value, 0);
	return {
		n: sorted.length,
		min: round(sorted[0]),
		p50: round(percentile(sorted, 50)),
		p95: round(percentile(sorted, 95)),
		p99: round(percentile(sorted, 99)),
		max: round(sorted.at(-1)),
		mean: round(sum / sorted.length),
	};
};

// The clock V8 stamps CPU profile samples with, in microseconds.
const monotonic_us = () => Number(process.hrtime.bigint() / 1000n);

let call_number = 0;
const run_phase = async (stack, tool, count, workers) => {
	const before = stack.cpu();
	const latencies = [];
	let bytes = 0;
	let next = 0;
	const started = performance.now();
	const window_start = monotonic_us();
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (next < count) {
				next++;
				const reply = await stack.call(
					tool,
					make_args(tool, ++call_number),
				);
				latencies.push(reply.ms);
				bytes = reply.bytes;
			}
		}),
	);
	const wall_ms = performance.now() - started;
	const window_end = monotonic_us();
	const after = stack.cpu();
	const cpu = Object.fromEntries(
		Object.keys(before).map((role) => [
			role,
			round((after[role] - before[role]) / count),
		]),
	);
	return {
		calls: count,
		concurrency: workers,
		window_us: [window_start, window_end],
		wall_ms: round(wall_ms, 1),
		calls_per_s: round((count / wall_ms) * 1000, 1),
		latency_ms: summarize(latencies),
		cpu_ms_per_call: {
			...cpu,
			total: round(
				Object.values(cpu).reduce((total, value) => total + value, 0),
			),
		},
		response_bytes: bytes,
	};
};

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted.length ? round(percentile(sorted, 50), 1) : undefined;
};

// ---------------------------------------------------------------
// Main.

const tmp = mkdtempSync(join(tmpdir(), 'retriever-bench-'));
const remove_tmp = () =>
	rmSync(tmp, { recursive: true, force: true });
process.on('exit', () => {
	kill_groups('SIGKILL');
	remove_tmp();
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
	process.on(signal, () => process.exit(130));

const problems = [];
const fakes = await start_fakes();

const fixture_key = 'bench-fixture-key';
let stack_number = 0;
const ctx = {
	problems,
	env: (node_options) => {
		const home = join(tmp, `home-${++stack_number}`);
		mkdirSync(home, { recursive: true });
		return {
			PATH: process.env.PATH ?? '',
			HOME: home,
			RETRIEVER_CREDENTIALS_FILE: 'none',
			RETRIEVER_RESULT_DIR: join(home, 'results'),
			SEARXNG_URL: `http://127.0.0.1:${fakes.port}`,
			FIRECRAWL_BASE_URL: `http://127.0.0.1:${fakes.port}`,
			...Object.fromEntries(
				[
					'TAVILY_API_KEY',
					'BRAVE_API_KEY',
					'BRAVE_ANSWERS_API_KEY',
					'EXA_API_KEY',
					'GITHUB_API_KEY',
					'YOU_API_KEY',
					'LINKUP_API_KEY',
					'FIRECRAWL_API_KEY',
					'CONTEXT_DEV_API_KEY',
				].map((name) => [name, fixture_key]),
			),
			...(node_options ? { NODE_OPTIONS: node_options } : {}),
		};
	},
};

const profile_dir = opts['cpu-prof-dir']
	? resolve(opts['cpu-prof-dir'])
	: undefined;
if (profile_dir) mkdirSync(profile_dir, { recursive: true });
const profile_options = profile_dir
	? [
			'--cpu-prof',
			`--cpu-prof-dir=${profile_dir}`,
			`--cpu-prof-interval=${whole(opts['cpu-prof-interval'], 'cpu-prof-interval', 50)}`,
			preload(EXIT_ON_TERM),
		].join(' ')
	: undefined;

const start_layer = (node_options) =>
	layer === 'stdio'
		? start_stdio_stack(ctx, node_options)
		: start_http_stack(ctx, layer, node_options);

const git = (...args) =>
	safely(
		() =>
			execFileSync('git', ['-C', root, ...args], {
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
			}).trim(),
		undefined,
	);

const results = {
	meta: {
		date: new Date().toISOString(),
		root,
		git_head: git('rev-parse', '--short', 'HEAD'),
		layer,
		protocol: modern ? '2026-07-28' : '2025-11-25',
		node: process.version,
		platform: `${process.platform} ${arch()} ${release()}`,
		cpu_model: cpus()[0]?.model,
		cpu_count: cpus().length,
		total_memory_mb: Math.round(totalmem() / 1024 / 1024),
		load_average_before: loadavg().map((value) => round(value, 2)),
		iterations,
		warmup,
		concurrency,
		profiling: Boolean(profile_dir),
		fake_search_bytes: fakes.bodies.search.length,
		fake_scrape_bytes: fakes.bodies.scrape.length,
	},
};

const run = async () => {
	if (layer !== 'fake') {
		// The fakes must receive the calls and nothing else may leave:
		// one call per tool through a server whose fetch is fenced in.
		const probe = await start_stdio_stack(ctx, preload(NET_GUARD));
		let fenced = true;
		try {
			for (const tool of tools)
				await probe.call(tool, make_args(tool, 0));
			fenced = probe.stderr().includes('BENCH_NETWORK_ATTEMPT');
		} finally {
			await probe.stop();
		}
		if (fenced)
			throw new Error(
				'the server tried to reach a non-loopback host',
			);
		const expected = {
			search: tools.includes('web_search') ? 1 : 0,
			scrape: tools.includes('web_extract') ? 1 : 0,
			other: 0,
		};
		if (JSON.stringify(fakes.hits) !== JSON.stringify(expected))
			throw new Error(
				`fake providers saw ${JSON.stringify(fakes.hits)}, expected ${JSON.stringify(expected)}`,
			);
		results.meta.tools_registered = probe.tools_listed;
	}
	log(
		`bench: layer=${layer} protocol=${results.meta.protocol} node=${process.version} root=${root}`,
	);

	if (cold_runs > 0 && layer !== 'fake') {
		results.cold = {};
		if (layer === 'full' || layer === 'proxy') {
			const times = [];
			for (let i = 0; i < cold_runs; i++) {
				const stack = await start_layer();
				times.push(round(stack.startup_ms, 1));
				await stack.stop();
			}
			const name =
				layer === 'full'
					? 'guard_spawn_to_ready_ms'
					: 'proxy_spawn_to_ready_ms';
			results.cold[name] = times;
		}
		const times = [];
		for (let i = 0; i < cold_runs; i++) {
			const stack = await start_stdio_stack(ctx);
			times.push(round(stack.startup_ms, 1));
			await stack.stop();
		}
		results.cold.stdio_spawn_to_first_tools_list_ms = times;
	}

	const stack =
		layer === 'fake'
			? {
					pids: {},
					call: make_fake_caller(fakes),
					cpu: () => ({}),
					memory: () => ({}),
					reset_results: () => {},
					stop: async () => {},
				}
			: await start_layer(profile_options);
	results.meta.pids = stack.pids;
	if (stack.startup_ms !== undefined)
		results.meta.main_startup_ms = round(stack.startup_ms, 1);
	results.tools = {};
	try {
		for (const tool of tools) {
			log(
				`bench: ${tool}: warmup ${warmup}, then ${iterations} calls at c=1 and c=${concurrency}`,
			);
			stack.reset_results();
			await run_phase(stack, tool, warmup, 1);
			const single = await run_phase(stack, tool, iterations, 1);
			stack.reset_results();
			const many =
				concurrency === 1
					? undefined
					: await run_phase(stack, tool, iterations, concurrency);
			results.tools[tool] = {
				c1: single,
				...(many ? { cN: many } : {}),
			};
		}
		results.memory_mb = stack.memory();
	} finally {
		await stack.stop();
	}

	const p50s = tools.map(
		(tool) => results.tools[tool].c1.latency_ms.p50,
	);
	const cpu_totals = tools.map(
		(tool) => results.tools[tool].c1.cpu_ms_per_call.total,
	);
	results.headline = {
		tools,
		geomean_p50_ms_c1: round(
			Math.exp(
				p50s.reduce((total, value) => total + Math.log(value), 0) /
					p50s.length,
			),
		),
		cpu_ms_per_call_c1_mean: round(
			cpu_totals.reduce((total, value) => total + value, 0) /
				cpu_totals.length,
		),
	};
	results.meta.fake_hits = { ...fakes.hits };
	results.meta.load_average_after = loadavg().map((value) =>
		round(value, 2),
	);
	if (fakes.hits.other !== 0)
		problems.push('a fake provider got an unexpected request');
};

const summary = () => {
	const lines = [];
	const row = (label, value) =>
		lines.push(`  ${label.padEnd(36)}${value}`);
	const cpu_text = (cpu) =>
		Object.entries(cpu)
			.map(([role, ms]) => `${role} ${ms}`)
			.join('  ');
	for (const [name, runs] of Object.entries(results.cold ?? {}))
		row(name, `median ${median(runs)}  runs ${runs.join(' ')}`);
	for (const [tool, phases] of Object.entries(results.tools ?? {})) {
		lines.push(tool);
		for (const phase of [phases.c1, phases.cN]) {
			if (!phase) continue;
			const l = phase.latency_ms;
			row(
				`c=${phase.concurrency} latency ms`,
				`p50 ${l.p50}  p95 ${l.p95}  p99 ${l.p99}  max ${l.max}`,
			);
			row(
				'  throughput',
				`${phase.calls_per_s} calls/s (${phase.calls} calls, ${phase.wall_ms} ms)`,
			);
			row(
				'  cpu ms per call',
				`${cpu_text(phase.cpu_ms_per_call)}  [bytes out ${phase.response_bytes}]`,
			);
		}
	}
	for (const [role, mem] of Object.entries(results.memory_mb ?? {}))
		row(`${role} rss mb`, `peak ${mem.peak_mb}  now ${mem.now_mb}`);
	if (results.headline)
		row(
			'headline',
			`geomean p50 c=1 ${results.headline.geomean_p50_ms_c1} ms; cpu ${results.headline.cpu_ms_per_call_c1_mean} ms per call`,
		);
	return lines.join('\n');
};

let exit_code = 0;
try {
	await run();
	log(summary());
	if (opts.json)
		process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
} catch (error) {
	log(`bench: failed: ${error.message}`);
	exit_code = 1;
} finally {
	fakes.close();
	kill_groups('SIGKILL');
	remove_tmp();
	if (problems.length) {
		log(`bench: problems: ${problems.join('; ')}`);
		exit_code ||= 1;
	}
}
process.exit(exit_code);
