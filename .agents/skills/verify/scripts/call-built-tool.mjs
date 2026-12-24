#!/usr/bin/env node
// Calls one tool on the built server of the current directory, through
// guard, proxy and stdio server, once in each protocol version. fetch
// is replaced by made-up provider answers and every key is a
// placeholder, so nothing leaves the machine.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = `Usage: node call-built-tool.mjs --tool NAME --args JSON [options]

Run it in the checkout to test, after ./node_modules/.bin/vp pack.

  --tool NAME          tool to call
  --args JSON          its arguments
  --fixtures FILE      made-up provider answers; leave it out when the
                       call must fail before any provider request
  --expect PATTERN     regular expression the whole text must match
  --expect-error KIND  the call must fail with this error kind, or with
                       "any" for tools without a structured result
  --timeout SECONDS    limit for one call, default 60

FILE holds a list of
  { "request": "GET https://host/path", "body": ..., "status": 200,
    "headers": {} }
without the query string. A string body is sent as it is, anything else
as JSON. List a request more than once to answer it differently each
time; its last answer repeats.`;

const { values: options } = parseArgs({
	options: {
		tool: { type: 'string' },
		args: { type: 'string', default: '{}' },
		fixtures: { type: 'string' },
		expect: { type: 'string' },
		'expect-error': { type: 'string' },
		timeout: { type: 'string', default: '60' },
		help: { type: 'boolean' },
	},
});
if (options.help) {
	console.log(USAGE);
	process.exit();
}
const stop = (message) => {
	console.error(message);
	process.exit(2);
};
if (!options.tool) stop(USAGE);
const tool_arguments = JSON.parse(options.args);
const answers = options.fixtures
	? JSON.parse(readFileSync(options.fixtures, 'utf8'))
	: [];
const expected = options.expect && new RegExp(options.expect);
const expected_error = options['expect-error'];

if (!existsSync('dist/index.js'))
	stop('No build here. Run ./node_modules/.bin/vp pack first.');
const built_at = statSync('dist/index.js').mtimeMs;
const newer = readdirSync('src', { recursive: true })
	.filter((name) => /(?<!\.test)\.ts$/.test(name))
	.map((name) => join('src', name))
	.concat('package.json', 'vite.config.ts')
	.filter((path) => statSync(path).mtimeMs > built_at);
if (newer.length)
	stop(
		`The build is older than ${newer.join(', ')}. Run ./node_modules/.bin/vp pack.`,
	);

const unused_port = async () => {
	const socket = createServer();
	await new Promise((resolve) =>
		socket.listen(0, '127.0.0.1', resolve),
	);
	const { port } = socket.address();
	await new Promise((resolve) => socket.close(resolve));
	return port;
};

// Loaded into every process of the stack in place of the network.
const preload = (events) => `
import { appendFileSync } from 'node:fs';
const answers = ${JSON.stringify(answers)};
const turns = new Map();
globalThis.fetch = async (target, options) => {
	const request = new Request(target, options);
	const { origin, pathname, search } = new URL(request.url);
	const name = request.method + ' ' + origin + pathname;
	const turn = turns.get(name) ?? 0;
	turns.set(name, turn + 1);
	const listed = answers.flatMap((answer, index) =>
		answer.request === name ? [index] : [],
	);
	const index = listed[Math.min(turn, listed.length - 1)];
	appendFileSync(${JSON.stringify(events)}, JSON.stringify({
		request: name,
		query: search,
		body: await request.text(),
		header_names: [...request.headers.keys()],
		answer: index,
	}) + '\\n');
	if (index === undefined) throw new Error('No made-up answer for ' + name);
	const { body, status = 200, headers } = answers[index];
	return new Response(
		body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
		{ status, headers: { 'content-type': 'application/json', ...headers } },
	);
};
`;

const parsed = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
};

const call = async (url, key, protocol) => {
	const modern = protocol === '2026-07-28';
	const response = await fetch(`${url}/mcp`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'X-API-Key': key,
			'MCP-Protocol-Version': protocol,
			...(modern
				? { 'Mcp-Method': 'tools/call', 'Mcp-Name': options.tool }
				: {}),
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: {
				name: options.tool,
				arguments: tool_arguments,
				...(modern
					? {
							_meta: {
								'io.modelcontextprotocol/protocolVersion': protocol,
								'io.modelcontextprotocol/clientInfo': {
									name: 'call-built-tool',
									version: '1',
								},
								'io.modelcontextprotocol/clientCapabilities': {},
							},
						}
					: {}),
			},
		}),
		signal: AbortSignal.timeout(Number(options.timeout) * 1000),
	});
	const raw = await response.text();
	return response.headers
		.get('content-type')
		?.includes('text/event-stream')
		? raw
				.split('\n')
				.filter((line) => line.startsWith('data:'))
				.map((line) => JSON.parse(line.slice(5)))
				.at(-1)
		: JSON.parse(raw);
};

const judge = (reply, requests) => {
	const problems = [];
	const { result, error } = reply;
	const text = (result?.content ?? [])
		.filter((item) => item.type === 'text')
		.map((item) => item.text)
		.join('\n');
	const kind = result?.structuredContent?.error?.kind;
	if (error) problems.push(`protocol error: ${error.message}`);
	else if (expected_error && !result.isError)
		problems.push('the call succeeded, an error was expected');
	else if (!expected_error && result.isError)
		problems.push(`the call failed: ${kind ?? 'no error kind'}`);
	else if (
		expected_error &&
		expected_error !== 'any' &&
		kind !== expected_error
	)
		problems.push(`error kind ${kind}, expected ${expected_error}`);
	if (expected && !expected.test(text))
		problems.push(`the text does not match ${expected}`);
	for (const { request, answer } of requests)
		if (answer === undefined)
			problems.push(`no made-up answer for ${request}`);
	for (const [index, { request }] of answers.entries())
		if (!requests.some(({ answer }) => answer === index))
			problems.push(`answer ${index + 1} never used: ${request}`);
	return {
		is_error: Boolean(error ?? result.isError),
		kind,
		text,
		problems,
	};
};

// A new stack for each call, so no cache or cooldown carries over.
const run = async (protocol) => {
	const home = mkdtempSync(join(tmpdir(), 'retriever-call-'));
	const events = join(home, 'requests.jsonl');
	const module = join(home, 'answers.mjs');
	writeFileSync(events, '');
	writeFileSync(module, preload(events));
	const port = await unused_port();
	const key = randomUUID();
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		NODE_ENV: 'test',
		MCP_API_KEY: key,
		GUARD_LISTEN_HOST: '127.0.0.1',
		GUARD_LISTEN_PORT: String(port),
		GUARD_UPSTREAM_PORT: String(await unused_port()),
		GUARD_ALLOWED_HOSTS: `127.0.0.1:${port}`,
		RETRIEVER_RESULT_DIR: join(home, 'results'),
		SEARXNG_URL: 'https://searxng.example.test',
		NODE_OPTIONS: `--import=${pathToFileURL(module).href}`,
	};
	for (const name of [
		'TAVILY_API_KEY',
		'BRAVE_API_KEY',
		'BRAVE_ANSWERS_API_KEY',
		'EXA_API_KEY',
		'GITHUB_API_KEY',
		'YOU_API_KEY',
		'LINKUP_API_KEY',
		'FIRECRAWL_API_KEY',
		'CONTEXT_DEV_API_KEY',
	])
		env[name] = 'offline-fixture-key';
	const guard = spawn(process.execPath, ['dist/guard.js'], {
		env,
		stdio: ['ignore', 'ignore', 'pipe'],
	});
	const exit = new Promise((resolve) => guard.once('exit', resolve));
	let logs = '';
	guard.stderr.on('data', (chunk) => {
		logs += chunk;
	});
	try {
		const url = `http://127.0.0.1:${port}`;
		for (let attempt = 0; ; attempt++) {
			const ready = await fetch(`${url}/ready`).catch(
				() => undefined,
			);
			if (ready?.ok) break;
			if (attempt === 200 || guard.exitCode !== null)
				throw new Error(`The server did not start:\n${logs}`);
			await delay(100);
		}
		const reply = await call(url, key, protocol);
		const requests = readFileSync(events, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		return {
			protocol,
			server: logs.match(
				/mcp-retriever \S+ \(commit [^)]+\) on Node\.js v[\d.]+/,
			)?.[0],
			provider_requests: requests.map(
				({ body, answer, ...sent }) => ({
					...sent,
					body: parsed(body),
					answer: answer === undefined ? 'none' : answer + 1,
				}),
			),
			...judge(reply, requests),
		};
	} finally {
		guard.kill('SIGTERM');
		const force = setTimeout(() => guard.kill('SIGKILL'), 7000);
		await exit;
		clearTimeout(force);
		rmSync(home, { recursive: true, force: true });
	}
};

const runs = [];
for (const protocol of ['2025-11-25', '2026-07-28'])
	runs.push(await run(protocol));
const passed = runs.every(({ problems }) => problems.length === 0);
console.log(
	JSON.stringify({ checkout: process.cwd(), passed, runs }, null, 2),
);
process.exitCode = passed ? 0 : 1;
