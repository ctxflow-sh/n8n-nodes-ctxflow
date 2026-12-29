/**
 * Run the end to end suite against a throwaway PostgreSQL, ctxflow and n8n (Linux only).
 *
 *   node scripts/e2e.mts <folder>          run the suite (build the package first)
 *   node scripts/e2e.mts --clean <folder>  stop and remove what a killed run left behind
 *
 * Everything is created under <folder>: `n8n/` is a cache that stays, `run-*` is removed.
 * See tests/README.md.
 */
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
	constants,
	createReadStream,
	createWriteStream,
	readdirSync,
	readFileSync,
	rmSync,
} from 'node:fs';
import {
	access,
	chmod,
	chown,
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const REPOSITORY = resolve(import.meta.dirname, '..');
const IMAGE = 'ctxflow-sh/ctxflow-core';
const IMAGE_TAG = process.env.CTXFLOW_IMAGE_TAG || 'staging';
const PG_MAJOR = 17;
const LOG_LINES = 60;
const OWNER_FILE = 'owner.pid';

/** Values that must never show up in the output. */
const secrets = new Set<string>();

/** Set by the first signal: nothing new is started after it. */
let stopping = false;

function secret(value: string): string {
	secrets.add(value);
	if (process.env.GITHUB_ACTIONS === 'true') process.stdout.write(`::add-mask::${value}\n`);
	return value;
}

const password = (): string => secret(randomBytes(24).toString('hex'));

function redact(text: string): string {
	let result = text;
	for (const value of secrets) result = result.replaceAll(value, '***');
	return result;
}

function say(message: string): void {
	process.stdout.write(`e2e: ${redact(message)}\n`);
}

async function timed<T>(name: string, work: () => Promise<T>): Promise<T> {
	const start = Date.now();
	const result = await work();
	say(`${name}: ${((Date.now() - start) / 1000).toFixed(1)} s`);
	return result;
}

// Processes

function start(command: string, args: string[], options: SpawnOptions): ChildProcess {
	if (stopping) throw new Error('stopping');
	return spawn(command, args, options);
}

/** The processes that belong to a run: they name its folder, or descend from one that does. */
function processesOf(runDir: string, root?: number): number[] {
	const parents = new Map<number, number>();
	const found = new Set<number>(root === undefined ? [] : [root]);
	for (const entry of readdirSync('/proc')) {
		const pid = Number(entry);
		if (!Number.isInteger(pid)) continue;
		const read = (file: string): string => {
			try {
				return readFileSync(`/proc/${pid}/${file}`, 'utf8');
			} catch {
				return ''; // Gone, or of another user.
			}
		};
		const stat = read('stat');
		if (stat === '') continue;
		// The state and the parent follow the name, which is in parentheses.
		const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
		if (state === 'Z') continue;
		parents.set(pid, Number(parent));
		if (read('cmdline').includes(runDir) || read('environ').includes(runDir)) found.add(pid);
	}
	for (let size = 0; size !== found.size; ) {
		size = found.size;
		for (const [pid, parent] of parents) if (found.has(parent)) found.add(pid);
	}
	found.delete(process.pid);
	return [...found].filter((pid) => parents.has(pid));
}

function kill(pid: number, name: NodeJS.Signals): void {
	try {
		process.kill(pid, name);
	} catch {
		// Already gone.
	}
}

/** Stop every process of a run: ask first, then force. */
async function stopRun(runDir: string, root?: number): Promise<void> {
	const known = new Set<number>();
	const alive = (): number[] => {
		for (const pid of processesOf(runDir, root)) known.add(pid);
		return [...known].filter((pid) => {
			try {
				process.kill(pid, 0);
				return !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
			} catch {
				return false;
			}
		});
	};
	// SIGQUIT is the immediate shutdown of PostgreSQL, and it ends the others too.
	for (const [name, waitMs] of [
		['SIGTERM', 2000],
		['SIGQUIT', 1000],
		['SIGKILL', 2000],
	] as const) {
		for (const pid of alive()) kill(pid, name);
		const deadline = Date.now() + waitMs;
		while (alive().length > 0 && Date.now() < deadline) await sleep(100);
		if (alive().length === 0) return;
	}
	say(`processes still alive: ${alive().join(' ')}`);
}

interface Run extends SpawnOptions {
	env: NodeJS.ProcessEnv;
	input?: string;
}

/** Run a command to its end and return what it printed. */
async function run(command: string, args: string[], options: Run): Promise<string> {
	const { input, ...spawnOptions } = options;
	const child = start(command, args, { stdio: 'pipe', ...spawnOptions });
	let out = '';
	let errors = '';
	child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
	child.stderr?.on('data', (chunk: Buffer) => (errors += chunk.toString()));
	child.stdin?.end(input);
	const [code] = (await once(child, 'close')) as [number | null];
	if (code !== 0) {
		const name = `${command.split('/').pop()} ${args[0] ?? ''}`;
		throw new Error(`${name} failed with ${code}:\n${redact((errors || out).slice(-4000))}`);
	}
	return out;
}

/** Start a server that writes its output to a log file. */
async function serve(
	command: string,
	args: string[],
	log: string,
	options: SpawnOptions,
): Promise<ChildProcess> {
	const file = createWriteStream(log, { mode: 0o600 });
	await once(file, 'open');
	const child = start(command, args, { ...options, stdio: ['ignore', file, file] });
	await once(child, 'spawn');
	file.close();
	return child;
}

async function freePort(): Promise<number> {
	const server = createServer().listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	server.close();
	await once(server, 'close');
	if (address === null || typeof address === 'string') throw new Error('No free port');
	return address.port;
}

async function waitFor(name: string, child: ChildProcess, ready: () => Promise<boolean>) {
	const deadline = Date.now() + 60_000;
	while (!(await ready())) {
		if (child.exitCode !== null || Date.now() > deadline) throw new Error(`${name} did not start`);
		await sleep(200);
	}
}

// PostgreSQL

async function postgresBinaries(): Promise<string> {
	const candidates = [process.env.E2E_PG_BIN, `/usr/lib/postgresql/${PG_MAJOR}/bin`];
	candidates.push(...(process.env.PATH ?? '').split(':'));
	for (const folder of candidates) {
		if (!folder) continue;
		const binary = join(folder, 'postgres');
		if (!(await exists(binary))) continue;
		const version = execFileSync(binary, ['--version'], { encoding: 'utf8' });
		if (version.includes(` ${PG_MAJOR}.`)) return resolve(folder);
	}
	throw new Error(`PostgreSQL ${PG_MAJOR} not found: set E2E_PG_BIN to its bin folder`);
}

/** PostgreSQL refuses to run as root: the account that runs it then. */
function postgresAccount(): { uid?: number; gid?: number } {
	if (process.getuid?.() !== 0) return {};
	const id = (flag: string) => Number(execFileSync('id', [flag, 'postgres'], { encoding: 'utf8' }));
	return { uid: id('-u'), gid: id('-g') };
}

interface Database {
	adminUrl: string;
	url(role: string, password: string): string;
	log: string;
}

async function startPostgres(runDir: string, env: NodeJS.ProcessEnv): Promise<Database> {
	const bin = await postgresBinaries();
	const account = postgresAccount();
	const folder = join(runDir, 'pg');
	const data = join(folder, 'data');
	await mkdir(folder, { mode: 0o700 });
	const passwordFile = join(folder, 'password');
	const adminPassword = password();
	await writeFile(passwordFile, adminPassword, { mode: 0o600 });
	if (account.uid !== undefined && account.gid !== undefined) {
		await chown(folder, account.uid, account.gid);
		await chown(passwordFile, account.uid, account.gid);
	}
	const options = { ...account, cwd: folder, env: { ...env, TMPDIR: folder } };

	await run(
		join(bin, 'initdb'),
		[
			'-D',
			data,
			'-U',
			'postgres',
			`--pwfile=${passwordFile}`,
			'--auth=scram-sha-256',
			'--no-locale',
			'-E',
			'UTF8',
			'--no-sync',
		],
		options,
	);
	await run(join(bin, 'postgres'), ['--single', '-D', data, 'postgres'], {
		...options,
		input: 'CREATE DATABASE ctxflow\n',
	});

	const port = await freePort();
	const log = join(runDir, 'postgres.log');
	const child = await serve(
		join(bin, 'postgres'),
		// TCP on the loopback address only; no Unix socket, whose path has a short limit.
		['-D', data, '-p', String(port), '-h', '127.0.0.1', '-k', '', '-c', 'fsync=off'],
		log,
		options,
	);
	await waitFor('PostgreSQL', child, async () =>
		(await readFile(log, 'utf8')).includes('ready to accept connections'),
	);
	const url = (role: string, secretValue: string) =>
		`postgres://${role}:${secretValue}@127.0.0.1:${port}/ctxflow?sslmode=disable`;
	return { adminUrl: url('postgres', adminPassword), url, log };
}

// ctxflow

const MANIFEST_TYPES = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

interface Manifest {
	manifests?: { digest: string; platform?: { os: string; architecture: string } }[];
	layers?: { digest: string }[];
}

async function sha256(file: string): Promise<string> {
	const hash = createHash('sha256');
	await pipeline(createReadStream(file), hash);
	return `sha256:${hash.digest('hex')}`;
}

/** Take the static binary out of the public image, over the registry API. */
async function downloadCtxflow(runDir: string, env: NodeJS.ProcessEnv): Promise<string> {
	const registry = 'https://ghcr.io';
	const scope = `repository:${IMAGE}:pull`;
	const tokenResponse = await fetch(`${registry}/token?scope=${scope}&service=ghcr.io`);
	if (!tokenResponse.ok) throw new Error(`Registry token: ${tokenResponse.status}`);
	const { token } = (await tokenResponse.json()) as { token: string };
	const get = async (path: string): Promise<Response> => {
		const response = await fetch(`${registry}/v2/${IMAGE}/${path}`, {
			headers: { authorization: `Bearer ${token}`, accept: MANIFEST_TYPES },
			signal: AbortSignal.timeout(180_000),
		});
		if (!response.ok) throw new Error(`Registry ${path}: ${response.status}`);
		return response;
	};
	const manifest = async (reference: string): Promise<Manifest> => {
		const body = Buffer.from(await (await get(`manifests/${reference}`)).arrayBuffer());
		const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
		if (reference.startsWith('sha256:') && digest !== reference) {
			throw new Error(`Manifest ${reference} has the digest ${digest}`);
		}
		say(`ctxflow manifest ${reference}: ${digest}`);
		return JSON.parse(body.toString()) as Manifest;
	};

	let image = await manifest(IMAGE_TAG);
	if (image.manifests) {
		const architecture = process.arch === 'x64' ? 'amd64' : process.arch;
		const match = image.manifests.find(
			(m) => m.platform?.os === 'linux' && m.platform.architecture === architecture,
		);
		if (!match) throw new Error(`No linux/${architecture} image for ${IMAGE_TAG}`);
		image = await manifest(match.digest);
	}

	const inside = 'usr/local/bin/ctxflow';
	const folder = join(runDir, 'ctxflow');
	await mkdir(folder);
	const layer = join(folder, 'layer');
	// The last layer that holds the file is the one that counts.
	for (const { digest } of [...(image.layers ?? [])].reverse()) {
		const response = await get(`blobs/${digest}`);
		if (!response.body) throw new Error(`Empty blob ${digest}`);
		await pipeline(response.body, createWriteStream(layer));
		const actual = await sha256(layer);
		if (actual !== digest) throw new Error(`Blob ${digest} has the digest ${actual}`);
		const names = await run('tar', ['-tf', layer], { env });
		if (!names.split('\n').includes(inside)) continue;
		await run('tar', ['-xf', layer, '-C', folder, inside], { env });
		await rm(layer);
		return join(folder, inside);
	}
	throw new Error(`${inside} is not in the image ${IMAGE}:${IMAGE_TAG}`);
}

interface Ctxflow {
	url: string;
	ingestKey: string;
	readKey: string;
	environmentId: string;
	admin: { email: string; password: string };
}

interface SetupOutput {
	admin: { email: string; password: string };
	environments: { id: string; slug: string }[];
	ingestKey: { environment: string; secret: string };
	serviceKey: { secret: string };
}

async function startCtxflow(
	binary: string,
	database: Database,
	runDir: string,
	env: NodeJS.ProcessEnv,
): Promise<Ctxflow> {
	const ownerPassword = password();
	const appPassword = password();
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const config: NodeJS.ProcessEnv = {
		...env,
		HOST: '127.0.0.1',
		PORT: String(port),
		CTXFLOW_BASE_URL: url,
		CTXFLOW_AUTH_SECRET: password(),
		CTXFLOW_DATABASE_URL: database.url('ctxflow_app', appPassword),
		CTXFLOW_DATABASE_MIGRATION_URL: database.url('ctxflow', ownerPassword),
		CTXFLOW_MAIL_TRANSPORT: 'log',
		CTXFLOW_VERSION_CHECK: 'off',
		CTXFLOW_PRICE_LIST_REFRESH_DAYS: '0',
	};
	await run(binary, ['bootstrap-roles'], {
		env: {
			...config,
			CTXFLOW_ADMIN_URL: database.adminUrl,
			CTXFLOW_OWNER_PASSWORD: ownerPassword,
			CTXFLOW_APP_PASSWORD: appPassword,
		},
	});
	await run(binary, ['migrate'], { env: config });
	// The output holds the keys: it stays in memory.
	const setup = JSON.parse(await run(binary, ['setup', '--json'], { env: config })) as SetupOutput;
	secret(setup.admin.password);
	const environment = setup.environments.find((e) => e.slug === setup.ingestKey.environment);
	if (!environment) throw new Error('setup returned no environment for its ingest key');
	const ctxflow: Ctxflow = {
		url,
		ingestKey: secret(setup.ingestKey.secret),
		readKey: secret(setup.serviceKey.secret),
		environmentId: environment.id,
		admin: setup.admin,
	};
	const child = await serve(binary, ['serve'], join(runDir, 'ctxflow.log'), { env: config });
	await waitFor('ctxflow', child, () =>
		fetch(`${url}/api/v1/health`).then(
			(response) => response.ok,
			() => false,
		),
	);
	return ctxflow;
}

// n8n

async function exists(path: string): Promise<boolean> {
	return access(path, constants.F_OK).then(
		() => true,
		() => false,
	);
}

/** Install the locked n8n once per lockfile and Node version, and return its executable. */
async function installN8n(folder: string, runDir: string, env: NodeJS.ProcessEnv): Promise<string> {
	const source = join(import.meta.dirname, 'n8n');
	const lock = await readFile(join(source, 'package-lock.json'));
	const hash = createHash('sha256').update(lock).digest('hex').slice(0, 12);
	const name = `node${process.versions.node.split('.')[0]}-${process.arch}-${hash}`;
	const cache = join(folder, 'n8n');
	const target = join(cache, name);
	const binary = join(target, 'node_modules', '.bin', 'n8n');
	if (await exists(binary)) {
		say('n8n: found in the cache');
		return binary;
	}
	// Install in the run folder and move it at the end, so that the cache never holds half of it.
	const staging = join(runDir, 'n8n');
	await mkdir(staging);
	for (const file of ['package.json', 'package-lock.json']) {
		await copyFile(join(source, file), join(staging, file));
	}
	await run('npm', ['ci', '--no-audit', '--no-fund'], {
		cwd: staging,
		env: { ...env, npm_config_cache: process.env.npm_config_cache ?? join(runDir, 'npm') },
	});
	await mkdir(cache, { recursive: true });
	for (const old of await readdir(cache))
		await rm(join(cache, old), { recursive: true, force: true });
	await rename(staging, target);
	return binary;
}

/** An `n8n` that also copies its output to a log file, which the suite keeps in memory only. */
async function loggingN8n(binary: string, runDir: string): Promise<string> {
	const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
	const wrapper = join(runDir, 'n8n.sh');
	const script = [
		'#!/usr/bin/env bash',
		// tee ignores the signals that stop n8n, so that the last lines are kept.
		`exec > >(trap '' TERM INT; exec tee -a ${quote(join(runDir, 'n8n.log'))}) 2>&1`,
		`exec ${quote(binary)} "$@"`,
	];
	await writeFile(wrapper, `${script.join('\n')}\n`, { mode: 0o700 });
	return wrapper;
}

// Suite

/** Run the suite, with its output redacted. Returns false when it failed or ran no test. */
async function runSuite(runDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
	const report = join(runDir, 'report.tap');
	const child = spawn(
		process.execPath,
		[
			'--test',
			'--test-reporter=spec',
			'--test-reporter-destination=stdout',
			'--test-reporter=tap',
			`--test-reporter-destination=${report}`,
			'tests/e2e/*.test.mts',
		],
		{ cwd: REPOSITORY, env, stdio: ['ignore', 'pipe', 'pipe'] },
	);
	const forward = (stream: Readable) =>
		createInterface({ input: stream }).on('line', (line) =>
			process.stdout.write(`${redact(line)}\n`),
		);
	forward(child.stdout);
	forward(child.stderr);
	const [code] = (await once(child, 'close')) as [number | null];
	const count = Number(/^# tests (\d+)$/m.exec(await readFile(report, 'utf8'))?.[1] ?? 0);
	if (stopping) return false;
	say(`${count} tests ran, exit code ${code}`);
	if (count === 0) say('a suite that runs no test is a failure');
	return code === 0 && count > 0;
}

async function printLogs(runDir: string): Promise<void> {
	for (const name of ['n8n.log', 'ctxflow.log', 'postgres.log']) {
		const text = await readFile(join(runDir, name), 'utf8').catch(() => '');
		if (text === '') continue;
		const tail = text.trimEnd().split('\n').slice(-LOG_LINES).join('\n');
		// A key that this script did not create is hidden by its prefix.
		const safe = redact(tail).replace(/\bctx_[\w-]+/g, 'ctx_***');
		process.stdout.write(`\n--- end of ${name} ---\n${safe}\n`);
	}
}

// Commands

async function main(folder: string): Promise<boolean> {
	if (!(await exists(join(REPOSITORY, 'dist')))) {
		throw new Error('dist/ not found: run `npm ci && npm run build` first');
	}
	// The account of PostgreSQL must be able to reach the run folder, whatever the umask is.
	if (await mkdir(folder, { recursive: true })) await chmod(folder, 0o755);
	const runDir = await mkdtemp(join(folder, 'run-'));
	const cleanUp = async (): Promise<void> => {
		await stopRun(runDir);
		rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	};
	const interrupt = (name: NodeJS.Signals): void => {
		if (stopping) return;
		stopping = true;
		say(`${name}: stopping`);
		void cleanUp().finally(() => process.exit(1));
	};
	for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, interrupt);

	try {
		await writeFile(join(runDir, OWNER_FILE), String(process.pid));
		await chmod(runDir, 0o755);
		const tmp = join(runDir, 'tmp');
		await mkdir(tmp);
		const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp };

		const n8n = await timed('n8n install', () => installN8n(folder, runDir, env));
		const binary = await timed('ctxflow download', () => downloadCtxflow(runDir, env));
		const database = await timed('PostgreSQL start', () => startPostgres(runDir, env));
		const ctxflow = await timed('ctxflow start', () => startCtxflow(binary, database, runDir, env));
		const wrapper = await loggingN8n(n8n, runDir);
		const passed = await timed('suite', () =>
			runSuite(runDir, {
				...env,
				CTXFLOW_TEST_N8N_BIN: wrapper,
				CTXFLOW_TEST_PACKAGE_DIR: REPOSITORY,
				CTXFLOW_TEST_URL: ctxflow.url,
				CTXFLOW_TEST_INGEST_KEY: ctxflow.ingestKey,
				CTXFLOW_TEST_READ_KEY: ctxflow.readKey,
				CTXFLOW_TEST_ENVIRONMENT_ID: ctxflow.environmentId,
				CTXFLOW_TEST_ADMIN_EMAIL: ctxflow.admin.email,
				CTXFLOW_TEST_ADMIN_PASSWORD: ctxflow.admin.password,
			}),
		);
		if (!passed && !stopping) await printLogs(runDir);
		return passed && !stopping;
	} catch (error) {
		if (!stopping) await printLogs(runDir);
		throw error;
	} finally {
		// After a signal, the handler cleans up and ends the process.
		if (!stopping) await cleanUp();
	}
}

/** Remove the runs of a folder whose script is gone. */
async function clean(folder: string): Promise<void> {
	for (const name of await readdir(folder).catch(() => [])) {
		if (!name.startsWith('run-')) continue;
		const runDir = join(folder, name);
		const owner = Number(await readFile(join(runDir, OWNER_FILE), 'utf8').catch(() => ''));
		const command = await readFile(`/proc/${owner}/cmdline`, 'utf8').catch(() => '');
		if (owner > 0 && command.includes('e2e.mts')) continue;
		say(`removing ${runDir}`);
		await stopRun(runDir);
		await rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

const [first, second] = process.argv.slice(2);
const cleaning = first === '--clean';
const target = cleaning ? second : first;
if (!target) {
	process.stderr.write('usage: node scripts/e2e.mts [--clean] <folder>\n');
	process.exit(2);
}
try {
	if (cleaning) await clean(resolve(target));
	else process.exitCode = (await main(resolve(target))) ? 0 : 1;
} catch (error) {
	process.stderr.write(`e2e: ${redact(error instanceof Error ? error.message : String(error))}\n`);
	process.exitCode = 1;
}
