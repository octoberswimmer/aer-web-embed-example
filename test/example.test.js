'use strict';

// Tests for the sample exercise page. Run with: npm test
// The page checks Apex exercises through the aer js/wasm build in a Web
// Worker; these tests guard the markup hooks, the worker contract, the
// page's pure helpers, and that every exercise's solution passes its checks
// under the native aer CLI while its starter code does not.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const zlib = require('node:zlib');

const rootDir = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const worker = fs.readFileSync(path.join(rootDir, 'aer-worker.js'), 'utf8');

// Runs the page's own script against a stub sandbox (no Worker, no document)
// so the pure helpers are exercised, not just their markup.
function loadHelpers() {
	const script = html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
	const sandbox = { window: {} };
	vm.runInNewContext(script, sandbox);
	assert.ok(sandbox.window.__exampleTest, 'page should expose its testable helpers');
	return sandbox.window.__exampleTest;
}

// Copies a value made inside the page's vm context, whose arrays and objects
// have that context's prototypes, so deepEqual compares only the contents.
function plain(value) {
	return JSON.parse(JSON.stringify(value));
}

// Runs the worker script in a sandbox with the browser APIs its zip and wasm
// loading code uses, and returns the sandbox, whose globals are the worker's
// functions.
function loadWorker() {
	const sandbox = { self: {}, TextEncoder, TextDecoder, Blob, Response, DecompressionStream, console };
	vm.createContext(sandbox);
	vm.runInContext(worker, sandbox);
	return sandbox;
}

// Builds a zip from entries of { name, data, method }, where method 0 stores
// the data and 8 deflates it, as the runtime zip does. Only local file
// headers are written, followed by the signature of a central directory
// header, which is where the worker stops reading.
function makeZip(entries) {
	const parts = [];
	for (const e of entries) {
		const name = Buffer.from(e.name);
		const body = e.method === 8 ? zlib.deflateRawSync(e.data) : Buffer.from(e.data);
		const header = Buffer.alloc(30);
		header.writeUInt32LE(0x04034b50, 0);
		header.writeUInt16LE(20, 4);
		header.writeUInt16LE(e.flags || 0, 6);
		header.writeUInt16LE(e.method, 8);
		header.writeUInt32LE(body.length, 18);
		header.writeUInt32LE(e.data.length, 22);
		header.writeUInt16LE(name.length, 26);
		header.writeUInt16LE(0, 28);
		parts.push(header, name, body);
	}
	const central = Buffer.alloc(4);
	central.writeUInt32LE(0x02014b50, 0);
	parts.push(central);
	return Buffer.concat(parts);
}

// The smallest valid wasm module: the magic number and version 1.
const EMPTY_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function hasAer() {
	return spawnSync('aer', ['--help'], { encoding: 'utf8' }).status === 0;
}

test('uses tabs for indentation', () => {
	for (const [name, text] of [['index.html', html], ['aer-worker.js', worker]]) {
		const offending = text.split('\n').filter((line) => /^ {2,}/.test(line));
		assert.deepEqual(offending, [], `${name} should be tab-indented`);
	}
});

test('does not set COEP', () => {
	assert.ok(!html.includes('Cross-Origin-Embedder-Policy'), 'COEP must not be introduced');
});

test('wires up the hooks the script expects', () => {
	for (const id of ['exerciseTabs', 'exerciseTitle', 'exerciseTask', 'exerciseProvided', 'exerciseProvidedFile', 'exerciseProvidedSource', 'exerciseFile', 'codeInput', 'runBtn', 'resetBtn', 'allExceptions', 'status', 'bootNotice', 'retryBootBtn', 'verdict', 'checks', 'outputBlock', 'output', 'runtimeLog', 'runtimeLogCount', 'runtimeLogText', 'clearLogBtn', 'showMemoryLines']) {
		assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
	}
	assert.ok(html.includes('Powered by <a href="https://aertest.com">aer</a>'), 'page should credit aer');
});

test('starts its own worker and pins the latest stable release', () => {
	assert.ok(html.includes("var WORKER_URL = 'aer-worker.js';"), 'page should start the worker served next to it');
	assert.ok(html.includes("var AER_VERSION = 'v1.6.35';"), 'page should pin aer v1.6.35');
	const { runtimeZipUrl } = loadHelpers();
	const url = (v) => `https://aer-web.octoberswimmer.com/releases/download/${v}/aer_web_wasm_${v}.zip`;
	assert.equal(runtimeZipUrl(''), url('v1.6.35'));
	assert.equal(runtimeZipUrl('?version=v1.7.5'), url('v1.7.5'));
	assert.equal(runtimeZipUrl('?version=..%2Fevil'), url('v1.6.35'), 'anything but a release tag falls back to the pin');
	assert.equal(runtimeZipUrl('?wasmZip=%2Flocal.zip'), '/local.zip', 'a same-origin zip wins');
});

test('worker runs anonymous Apex and tests with files sent per request', () => {
	assert.doesNotThrow(() => new Function(worker), 'worker should parse');
	assert.ok(worker.includes('self.aerExec(JSON.stringify(requestWithEvents(message.request, id)))'), 'run should call aerExec');
	assert.ok(worker.includes('self.aerRunTests(JSON.stringify(requestWithEvents(message.request, testId)))'), 'test should call aerRunTests');
	assert.ok(worker.includes("type: 'test-result'") && worker.includes("type: 'test-done'"), 'test results should stream, then finish');
	assert.ok(worker.includes('writeFiles(message.files);'), 'files should be written before each request runs');
});

test('worker mounts /tmp on OPFS and tells the runtime', () => {
	assert.ok(worker.includes("var OPFS_MOUNT_PATH = '/tmp';"), 'the mount should cover /tmp');
	assert.ok(worker.includes("var OPFS_ENV_VAR = 'AER_WASM_OPFS_DIR';"), 'the runtime reads AER_WASM_OPFS_DIR');
	assert.ok(worker.includes('createSyncAccessHandle()'), 'files on the mount use sync access handles');
	assert.ok(worker.includes('go.env = Object.assign({}, go.env || {}, runtimeEnv());'), 'the runtime environment should name the mount');
	assert.ok(worker.includes('var mountReady = initMounts(init).then(loadPersistentCache);'), 'the mounts should be settled before the runtime starts');
	assert.ok(worker.includes("type: 'ready', version: version, opfs: opfsStatus()"), 'ready should report the mount');
});

test('worker starts the runtime with the settings that lower its memory use', () => {
	const source = worker.slice(worker.indexOf('var MEMORY_ENV = {'), worker.indexOf('function writeToOpfsEntry'));
	const sandbox = { CACHE_ROOT: '/cache', DATA_ROOT: '/data', OPFS_ENV_VAR: 'AER_WASM_OPFS_DIR', OPFS_MOUNT_PATH: '/tmp', opfsMount: null };
	vm.runInNewContext(source + '\nthis.env = runtimeEnv();', sandbox);
	const expected = {
		GOGC: '50',
		AER_STARTUP_GC_PERCENT: '50',
		AER_WASM_GC_BYTES: String(64 * 1024 * 1024)
	};
	for (const [name, value] of Object.entries(expected)) {
		assert.equal(sandbox.env[name], value, name);
	}
	// The runtime's SQLite allocator has no settings: it reuses freed
	// memory at once in every build that has that behaviour.
	assert.deepEqual(Object.keys(sandbox.env).filter((name) => name.startsWith('MEMORY_WASM')), []);
	assert.equal(sandbox.env.TMPDIR, '/tmp');
	assert.equal(sandbox.env.AER_WASM_OPFS_DIR, undefined, 'the mount is named only when it exists');

	sandbox.opfsMount = {};
	vm.runInNewContext(source + '\nthis.env = runtimeEnv();', sandbox);
	assert.equal(sandbox.env.AER_WASM_OPFS_DIR, '/tmp');
});

test('nginx serves only the page\'s files, over HTTPS', () => {
	assert.equal(fs.readFileSync(path.join(rootDir, 'Procfile'), 'utf8'), 'web: bin/start-nginx-static\n');
	const conf = fs.readFileSync(path.join(rootDir, 'config', 'nginx.conf.erb'), 'utf8');
	assert.ok(conf.includes('listen <%= ENV["PORT"] %>;'), 'nginx should listen on the dyno port');
	assert.ok(/if \(\$http_x_forwarded_proto != "https"\) \{\s+return 301 https:\/\/\$host\$request_uri;/.test(conf), 'http requests should be redirected to https');
	assert.ok(conf.includes('absolute_redirect off;'), 'redirects should not name the private port');

	// The served names are an allow-list: every file the page loads from its
	// own origin must be on it, and everything else must be refused.
	const allowed = /location ~ \^\/\(([^)]+)\)\$/.exec(conf);
	assert.ok(allowed, 'the page files should be listed in one location');
	const names = allowed[1].split('|').map((name) => name.replace(/\\/g, ''));
	assert.deepEqual(names, ['index.html', 'aer-worker.js', 'memory-limit.html']);
	assert.ok(html.includes("new Worker('aer-worker.js')") || html.includes('aer-worker.js'), 'the page loads the worker from its own origin');
	assert.ok(conf.includes('location = /aer_local.zip {'), 'a committed test build should be served');
	assert.ok(/location \/ \{\s+return 404;\s+\}/.test(conf), 'other repository files should not be served');
	assert.ok(/location = \/aer\.wasm \{\s+types \{ \}\s+default_type application\/wasm;/.test(conf), 'aer.wasm needs the application/wasm type');
});

test('worker reads the runtime zip from a Blob without unpacking aer.wasm', async () => {
	const w = loadWorker();
	const wasmExec = 'globalThis.Go = function () {};';
	const zip = makeZip([
		{ name: 'aer.wasm', data: EMPTY_WASM, method: 8 },
		{ name: 'LICENSE', data: Buffer.from('license text'), method: 8 },
		{ name: 'wasm_exec.js', data: Buffer.from(wasmExec), method: 0 }
	]);
	const runtime = await w.findWasmRuntime(new Blob([zip]));
	assert.equal(runtime.wasmExecSource, wasmExec);
	assert.equal(runtime.wasmEntry.name, 'aer.wasm');
	assert.equal(runtime.wasmEntry.method, 8);
	assert.equal(runtime.wasmEntry.data.size, zlib.deflateRawSync(EMPTY_WASM).length, 'the entry is a slice of the compressed bytes');
	const unpacked = Buffer.from(await new Response(w.zipEntryStream(runtime.wasmEntry)).arrayBuffer());
	assert.deepEqual(unpacked, EMPTY_WASM, 'the entry stream inflates to the module');
});

test('worker instantiates aer.wasm from the decompressed stream', async () => {
	const w = loadWorker();
	const zip = makeZip([{ name: 'aer.wasm', data: EMPTY_WASM, method: 8 }, { name: 'wasm_exec.js', data: Buffer.from(''), method: 0 }]);
	const runtime = await w.findWasmRuntime(new Blob([zip]));
	const result = await w.instantiateWasmEntry(runtime.wasmEntry, {});
	assert.equal(typeof result.instance, 'object');
	assert.ok(worker.includes('WebAssembly.instantiateStreaming(response, importObject)'), 'the module compiles as it streams');
});

test('worker rejects runtime zips it cannot read', async () => {
	const w = loadWorker();
	const missing = makeZip([{ name: 'aer.wasm', data: EMPTY_WASM, method: 8 }]);
	await assert.rejects(w.findWasmRuntime(new Blob([missing])), /missing aer\.wasm or wasm_exec\.js/);
	const descriptor = makeZip([{ name: 'aer.wasm', data: EMPTY_WASM, method: 8, flags: 0x08 }]);
	await assert.rejects(w.findWasmRuntime(new Blob([descriptor])), /data descriptor/);
	const bzip2 = makeZip([{ name: 'aer.wasm', data: EMPTY_WASM, method: 12 }]);
	await assert.rejects(w.findWasmRuntime(new Blob([bzip2])), /compression method 12/);
	const truncated = makeZip([{ name: 'aer.wasm', data: EMPTY_WASM, method: 8 }]).subarray(0, 40);
	await assert.rejects(w.findWasmRuntime(new Blob([truncated])), /truncated entry/);
});

test('detects a previous load that ended while the runtime was starting', () => {
	const { previousBootFailed, BOOT_RECORD_MAX_AGE_MS } = loadHelpers();
	const now = 1800000000000;
	assert.equal(previousBootFailed(null, now), false, 'no record: start the runtime');
	assert.equal(previousBootFailed(JSON.stringify({ startedAt: now - 2000 }), now), true, 'a recent record: the previous boot did not finish');
	assert.equal(previousBootFailed(JSON.stringify({ startedAt: now - BOOT_RECORD_MAX_AGE_MS }), now), false, 'an old record is ignored');
	assert.equal(previousBootFailed(JSON.stringify({ startedAt: now + 1000 }), now), false, 'a record from the future is ignored');
	assert.equal(previousBootFailed('{not json', now), false);
	assert.equal(previousBootFailed(JSON.stringify({}), now), false);
	assert.ok(html.includes("if (m.stage === 'boot') {\n\t\t\t\twriteBootRecord('starting');"), 'the record is written when the boot starts');
	assert.ok(/m\.type === 'ready'\) \{\n(\t+\/\/.*\n)*\t+writeBootRecord\('warm-up'\);/.test(html), 'the record is kept when the runtime is ready, because the warm-ups follow');
	assert.ok(/function start\(exercise, code, warmup\) \{\n\t+writeBootRecord\(warmup \? 'warm-up' : 'run'\);/.test(html), 'each run writes the record');
	assert.ok(/\/\/ Nothing is running or queued[^\n]*\n(\t+\/\/.*\n)*\t+clearBootRecord\(\);/.test(html), 'the record is removed when the runtime is idle');
	assert.ok(html.includes('worker.onerror = function (event) {'), 'worker errors the worker does not report itself are handled');
});

test('describes the phase in which the previous load ended', () => {
	const { bootNoticeWhen } = loadHelpers();
	assert.match(bootNoticeWhen(JSON.stringify({ startedAt: 1 })), /while the aer runtime was starting\.$/, 'a record without a phase is a start');
	assert.match(bootNoticeWhen(JSON.stringify({ phase: 'starting' })), /while the aer runtime was starting\.$/);
	assert.match(bootNoticeWhen(JSON.stringify({ phase: 'warm-up' })), /during the warm-up/);
	assert.match(bootNoticeWhen(JSON.stringify({ phase: 'run' })), /while the runtime was checking code\.$/);
	assert.match(bootNoticeWhen('{not json'), /was starting\.$/);
	assert.ok(html.includes('<span id="bootNoticeWhen">'), 'the notice has an element for the sentence');
});

test('reports the stage and memory to the server only when asked', () => {
	const { reportRequested, markUrl } = loadHelpers();
	assert.equal(reportRequested('?report=1'), true);
	assert.equal(reportRequested('?wasmZip=/aer_local.zip&report=1'), true);
	assert.equal(reportRequested(''), false);
	assert.equal(reportRequested('?report=10'), false);
	assert.equal(reportRequested('?noreport=1'), false);
	assert.equal(markUrl('ab12c', 23.44, 594, 'warm-up tests done'), 'mark?n=ab12c&t=23.4&mb=594&s=warm-up-tests-done');
	assert.equal(markUrl('ab12c', 2, 0, 'Starting the wasm VM…'), 'mark?n=ab12c&t=2.0&mb=0&s=Starting-the-wasm-VM');
	assert.ok(html.includes('if (!reporting || (!force && Date.now() - lastMarkAt < 1000)) {'), 'marks are sent only in report mode, at most one a second unless forced');
	assert.ok(worker.includes("if (init.report) {") && worker.includes("go.env.AER_WASM_GC_DEBUG = '1';"), 'report mode makes the runtime print its collections');
	assert.ok(worker.includes("self.postMessage({ type: 'stdout', stream: stream, line: line, memoryMb: wasmMemoryMb() });"), 'runtime lines carry the memory size');
	const conf = fs.readFileSync(path.join(rootDir, 'config', 'nginx.conf.erb'), 'utf8');
	assert.ok(/location = \/mark \{\s+return 204;\s+\}/.test(conf), 'the server answers marks with 204');
});

test('asks for another place for the cache only with ?cache=temporary or ?cache=memory', () => {
	const { cacheModeRequested, describeCache } = loadHelpers();
	assert.equal(cacheModeRequested(''), '');
	assert.equal(cacheModeRequested('?cache=temporary'), 'temporary');
	assert.equal(cacheModeRequested('?wasmZip=/aer_local.zip&cache=memory&report=1'), 'memory');
	assert.equal(cacheModeRequested('?cache=opfs'), '');
	assert.equal(cacheModeRequested('?cache=memory2'), '');
	assert.ok(html.includes('cache: cacheModeRequested(window.location.search)'), 'the page passes the choice to the worker');
	assert.ok(/if \(cacheDirEnv\(\)\) \{\n(\t+\/\/.*\n)*\t+go\.env\.AER_CACHE_DIR = cacheDirEnv\(\);/.test(worker), 'the runtime is told where the cache is');
	assert.ok(worker.includes('cache: cacheStatus(), events: runtimeEvents });'), 'ready reports where the cache is');

	assert.equal(describeCache({ mode: 'persistent', files: 14, bytes: 68 * 1048576 }),
		'aer\'s cache is on the origin private file system and is kept between visits (14 files, 68 MB from earlier visits)');
	assert.equal(describeCache({ mode: 'temporary', reason: 'another tab of this site is using it' }),
		'aer\'s cache is on the origin private file system for this load only (another tab of this site is using it); the next visit builds it again');
	assert.equal(describeCache({ mode: 'memory', reason: 'navigator.storage.getDirectory is not available' }),
		'aer\'s cache is in the worker\'s memory and saved to IndexedDB (navigator.storage.getDirectory is not available)');
	assert.equal(describeCache(undefined), 'aer\'s cache is in memory');
});

// An origin private file system held in memory. Its files keep their contents
// between visits. A sync access handle is exclusive, as in a browser, and
// endVisit closes every open handle, as the end of a worker does.
function makeFakeOpfs(lockedErrorName) {
	const open = new Set();
	const missing = (name) => Object.assign(new Error(name + ' not found'), { name: 'NotFoundError' });
	const makeFile = (name) => {
		const file = { kind: 'file', name, data: new Uint8Array(0), locked: false };
		file.handle = {
			kind: 'file',
			name,
			async createSyncAccessHandle() {
				if (file.locked) {
					throw Object.assign(new Error(name + ' is open'), { name: lockedErrorName || 'NoModificationAllowedError' });
				}
				file.locked = true;
				const access = {
					read(buffer, options) {
						const at = (options && options.at) || 0;
						const chunk = file.data.subarray(at, at + buffer.length);
						buffer.set(chunk);
						return chunk.length;
					},
					write(buffer, options) {
						const at = (options && options.at) || 0;
						if (at + buffer.length > file.data.length) {
							const grown = new Uint8Array(at + buffer.length);
							grown.set(file.data);
							file.data = grown;
						}
						file.data.set(buffer, at);
						return buffer.length;
					},
					truncate(size) {
						const next = new Uint8Array(size);
						next.set(file.data.subarray(0, size));
						file.data = next;
					},
					getSize() { return file.data.length; },
					flush() {},
					close() {
						file.locked = false;
						open.delete(access);
					}
				};
				open.add(access);
				return access;
			}
		};
		return file;
	};
	const makeDir = (name) => {
		const entries = new Map();
		const get = (child, kind, options, make) => {
			if (!entries.has(child)) {
				if (!options || !options.create) {
					throw missing(child);
				}
				entries.set(child, make(child));
			}
			const entry = entries.get(child);
			if (entry.kind !== kind) {
				throw Object.assign(new Error(child + ' is not a ' + kind), { name: 'TypeMismatchError' });
			}
			return entry.handle;
		};
		const dir = { kind: 'directory', name, entries };
		dir.handle = {
			kind: 'directory',
			name,
			async getDirectoryHandle(child, options) { return get(child, 'directory', options, makeDir); },
			async getFileHandle(child, options) { return get(child, 'file', options, makeFile); },
			async removeEntry(child) { entries.delete(child); },
			async *values() {
				for (const entry of Array.from(entries.values())) {
					yield entry.handle;
				}
			}
		};
		return dir;
	};
	const root = makeDir('');
	return {
		root,
		storage: { getDirectory: async () => root.handle },
		endVisit() {
			Array.from(open).forEach((access) => access.close());
		}
	};
}

// Starts a worker on opfs as the page does before the runtime runs: the
// mounts are opened and the file system functions installed. The clock gives
// each call of Date.now() a later time, so the order of use is known. setup
// is worker code that runs first, to lower a limit.
async function startVisit(opfs, init, setup) {
	const sandbox = loadWorker();
	if (opfs) {
		sandbox.navigator = { storage: opfs.storage };
	}
	const run = (code) => vm.runInContext(code, sandbox);
	run('var testClock = ' + (startVisit.clock += 1000000) + '; Date.now = function () { return testClock++; }; OPFS_POOL_INITIAL = 4;');
	if (setup) {
		run(setup);
	}
	sandbox.testInit = init || {};
	const mode = await run('initMounts(testInit)');
	run('installNodeShims()');
	const shim = sandbox.self.fs;
	// The shim calls back before it returns, as Go's syscall layer needs.
	const call = (name, ...args) => {
		let result = null;
		shim[name](...args, (error, value) => { result = { error, value }; });
		assert.ok(result, name + ' must call back before it returns');
		if (result.error) {
			throw result.error;
		}
		return result.value;
	};
	const O = shim.constants;
	return {
		run,
		mode,
		call,
		open: (file, flags) => call('open', file, flags, 0o600),
		write(file, text, flags) {
			const fd = call('open', file, flags == null ? (O.O_CREAT | O.O_WRONLY | O.O_TRUNC) : flags, 0o600);
			const bytes = Buffer.from(text);
			call('write', fd, bytes, 0, bytes.length, null);
			call('close', fd);
		},
		read(file) {
			const fd = call('open', file, O.O_RDONLY, 0);
			const bytes = new Uint8Array(call('fstat', fd).size);
			call('read', fd, bytes, 0, bytes.length, 0);
			call('close', fd);
			return Buffer.from(bytes).toString();
		},
		exists(file) {
			try {
				call('stat', file);
				return true;
			} catch (error) {
				assert.equal(error.code, 'ENOENT');
				return false;
			}
		},
		O
	};
}
startVisit.clock = 0;

test('worker keeps aer\'s cache on OPFS between visits', async () => {
	const opfs = makeFakeOpfs();
	const first = await startVisit(opfs);
	assert.equal(first.mode, 'persistent');
	assert.equal(first.run('cacheDirEnv()'), '/cache-opfs/aer');
	assert.deepEqual(plain(first.run('cacheStatus()')), { mode: 'persistent', files: 0, bytes: 0 });

	// aer writes a cache file under a temporary name and renames it.
	const template = '/cache-opfs/aer/cache/sqlite-template/37/abc.sqlite';
	first.write(template + '.tmp-1', 'template bytes');
	first.call('rename', template + '.tmp-1', template);
	first.write('/cache-opfs/aer/cache/schema-hash/x.json', '{"hash":1}');
	assert.equal(first.read(template), 'template bytes');
	assert.equal(first.call('stat', template).size, 14, 'the size leaves out the header');
	// A file under /tmp is in the worker's own directory, which the next
	// worker removes.
	first.write('/tmp/aer-spill-1/db.sqlite', 'spill');
	opfs.endVisit();

	const second = await startVisit(opfs);
	assert.equal(second.mode, 'persistent');
	assert.deepEqual(plain(second.run('cacheStatus()')), { mode: 'persistent', files: 2, bytes: 24 });
	assert.equal(second.read(template), 'template bytes');
	assert.equal(second.read('/cache-opfs/aer/cache/schema-hash/x.json'), '{"hash":1}');
	assert.equal(second.exists(template + '.tmp-1'), false, 'the temporary name is gone');
	assert.equal(second.exists('/tmp/aer-spill-1/db.sqlite'), false);
	assert.deepEqual(plain(second.call('readdir', '/cache-opfs/aer/cache')), ['schema-hash', 'sqlite-template']);

	// A removed file is not there on the next visit, and neither is a file
	// that was replaced: the path then has the new contents.
	second.call('unlink', '/cache-opfs/aer/cache/schema-hash/x.json');
	second.write(template + '.tmp-2', 'second template');
	second.call('rename', template + '.tmp-2', template);
	opfs.endVisit();

	const third = await startVisit(opfs);
	assert.deepEqual(plain(third.run('cacheStatus()')), { mode: 'persistent', files: 1, bytes: 15 });
	assert.equal(third.read(template), 'second template');
	assert.equal(third.exists('/cache-opfs/aer/cache/schema-hash/x.json'), false);
});

test('worker discards a cache file that was being written when its visit ended', async () => {
	const opfs = makeFakeOpfs();
	const first = await startVisit(opfs);
	first.write('/cache-opfs/aer/done.bin', 'finished');
	first.write('/cache-opfs/aer/changed.bin', 'old contents');

	// A new file that is never closed.
	const fd = first.open('/cache-opfs/aer/partial.bin', first.O.O_CREAT | first.O.O_WRONLY);
	first.call('write', fd, Buffer.from('half'), 0, 4, null);
	// A finished file that is open for writing again and has been changed.
	const again = first.open('/cache-opfs/aer/changed.bin', first.O.O_RDWR);
	first.call('write', again, Buffer.from('new'), 0, 3, 0);
	// A finished file that is open for writing and has not been changed,
	// as SQLite opens a database it only reads.
	first.open('/cache-opfs/aer/done.bin', first.O.O_RDWR);
	// A removed file that is still open.
	first.write('/cache-opfs/aer/removed.bin', 'removed');
	first.open('/cache-opfs/aer/removed.bin', first.O.O_RDONLY);
	first.call('unlink', '/cache-opfs/aer/removed.bin');
	opfs.endVisit();

	const second = await startVisit(opfs);
	assert.equal(second.read('/cache-opfs/aer/done.bin'), 'finished');
	assert.equal(second.exists('/cache-opfs/aer/partial.bin'), false);
	assert.equal(second.exists('/cache-opfs/aer/changed.bin'), false);
	assert.equal(second.exists('/cache-opfs/aer/removed.bin'), false);
	assert.equal(second.run('cacheMount.files.size + cacheMount.free.length'), second.run('OPFS_CACHE_FILES'), 'the discarded files\' handles are free');

	// A file changed and closed is complete again.
	const fd2 = second.open('/cache-opfs/aer/done.bin', second.O.O_RDWR);
	second.call('ftruncate', fd2, 3);
	second.call('close', fd2);
	opfs.endVisit();
	const third = await startVisit(opfs);
	assert.equal(third.read('/cache-opfs/aer/done.bin'), 'fin');
});

test('worker removes the cache files used longest ago when the cache is full', async () => {
	const opfs = makeFakeOpfs();
	const first = await startVisit(opfs, {}, 'OPFS_CACHE_FILES = 3;');
	first.write('/cache-opfs/aer/a', 'aaaa');
	first.write('/cache-opfs/aer/b', 'bbbb');
	first.write('/cache-opfs/aer/c', 'cccc');
	first.read('/cache-opfs/aer/a');
	// No handle is free, so the file used longest ago gives up its own.
	first.write('/cache-opfs/aer/d', 'dddd');
	assert.equal(first.exists('/cache-opfs/aer/b'), false);
	assert.equal(first.read('/cache-opfs/aer/a'), 'aaaa');

	// An open file keeps its handle; with every file open there is no room.
	const held = ['a', 'c', 'd'].map((name) => first.open('/cache-opfs/aer/' + name, first.O.O_RDONLY));
	assert.throws(() => first.write('/cache-opfs/aer/e', 'eeee'), { code: 'ENOSPC' });
	held.forEach((fd) => first.call('close', fd));
	// The last use of each file in this visit decides the order next time.
	first.read('/cache-opfs/aer/c');
	first.read('/cache-opfs/aer/a');
	opfs.endVisit();

	// The next visit knows the order of use, which is d, c, a. A limit of
	// 9 bytes leaves two of the three files.
	const second = await startVisit(opfs, {}, 'OPFS_CACHE_FILES = 3; OPFS_CACHE_MAX_BYTES = 9;');
	assert.deepEqual(plain(second.call('readdir', '/cache-opfs/aer')), ['a', 'c']);
	assert.deepEqual(plain(second.run('cacheStatus()')), { mode: 'persistent', files: 2, bytes: 8 });
});

test('worker gives up a small cache file before a database template', async () => {
	const opfs = makeFakeOpfs();
	const visit = await startVisit(opfs, {}, 'OPFS_CACHE_FILES = 3; OPFS_CACHE_SMALL_FILE = 8;');
	visit.write('/cache-opfs/aer/template.sqlite', 'a database template');
	visit.write('/cache-opfs/aer/parsed-1', 'one');
	visit.write('/cache-opfs/aer/parsed-2', 'two');
	// The template was opened longest ago, and a small file is removed.
	visit.write('/cache-opfs/aer/parsed-3', 'three');
	assert.deepEqual(plain(visit.call('readdir', '/cache-opfs/aer')), ['parsed-2', 'parsed-3', 'template.sqlite']);

	// With only large files the one opened longest ago is removed.
	visit.write('/cache-opfs/aer/parsed-2', 'a second large file');
	visit.write('/cache-opfs/aer/parsed-3', 'a third large file');
	visit.write('/cache-opfs/aer/parsed-4', 'four');
	assert.deepEqual(plain(visit.call('readdir', '/cache-opfs/aer')), ['parsed-2', 'parsed-3', 'parsed-4']);
});

test('worker falls back when the persistent cache is not available', async () => {
	const opfs = makeFakeOpfs();
	const first = await startVisit(opfs);
	first.write('/cache-opfs/aer/a', 'aaaa');

	// A second tab cannot open the lock file while the first holds it. Its
	// cache goes to its own OPFS directory.
	const second = await startVisit(opfs);
	assert.equal(second.mode, 'temporary');
	assert.equal(second.run('opfsMount.files.size + opfsMount.free.length'), 4, 'the second tab has its own /tmp mount');
	assert.equal(second.run('cacheDirEnv()'), '/tmp/aer-cache');
	assert.deepEqual(plain(second.run('cacheStatus()')), { mode: 'temporary', reason: 'another tab of this site is using it' });
	assert.equal(second.exists('/cache-opfs/aer/a'), false);
	second.write('/tmp/aer-cache/b', 'bbbb');
	assert.equal(second.read('/tmp/aer-cache/b'), 'bbbb');
	assert.equal(first.read('/cache-opfs/aer/a'), 'aaaa', 'the first tab keeps the mount');
	opfs.endVisit();

	// The page can ask for either of the other places.
	const temporary = await startVisit(opfs, { cache: 'temporary' });
	assert.equal(temporary.mode, 'temporary');
	assert.equal(temporary.run('cacheMount'), null);
	const memory = await startVisit(opfs, { cache: 'memory' });
	assert.equal(memory.mode, 'memory');
	assert.equal(memory.run('cacheDirEnv()'), null);
	assert.deepEqual(plain(memory.run('cacheStatus()')), { mode: 'memory', reason: 'the page asked for a memory cache' });
	opfs.endVisit();

	// WebKit names the error for a file that is already open differently.
	const webkit = makeFakeOpfs('InvalidStateError');
	const webkitFirst = await startVisit(webkit);
	const webkitSecond = await startVisit(webkit);
	assert.equal(webkitFirst.mode, 'persistent');
	assert.equal(webkitSecond.mode, 'temporary');
	assert.deepEqual(plain(webkitSecond.run('cacheStatus()')), { mode: 'temporary', reason: 'another tab of this site is using it' });
	webkit.endVisit();

	// Without OPFS the cache is in memory.
	const none = await startVisit(null);
	assert.equal(none.mode, 'memory');
	assert.deepEqual(plain(none.run('cacheStatus()')), { mode: 'memory', reason: 'navigator.storage.getDirectory is not available' });
});

test('worker does not read aer\'s saved cache into memory when the cache is on OPFS', async () => {
	// An IndexedDB store that records which entries are read and completes
	// each request in a later task, as a browser does.
	// The buffers are made in the worker's context, as the buffers that
	// IndexedDB returns to a worker are.
	const makeStore = (sandbox) => {
		const buffer = (size) => vm.runInContext('new Uint8Array(' + size + ').buffer', sandbox);
		const entries = new Map([
			['/cache/aer/cache/sqlite-template/37/abc.sqlite', buffer(100)],
			['/cache/aer/cache/sqlite-template/37/abc.schema.json', buffer(200)],
			['/cache/data/aer/settings.json', buffer(10)]
		]);
		const reads = [];
		const later = (result) => {
			const request = { result };
			setTimeout(() => request.onsuccess && request.onsuccess(), 0);
			return request;
		};
		const store = {
			getAllKeys: () => later(Array.from(entries.keys())),
			get(key) {
				reads.push(key);
				return later({ path: key, bytes: entries.get(key) });
			},
			delete(key) {
				entries.delete(key);
				return later(undefined);
			}
		};
		const db = { objectStoreNames: { contains: () => true }, transaction: () => ({ objectStore: () => store }) };
		return { entries, reads, indexedDB: { open: () => later(db) } };
	};
	const load = async (mode) => {
		const sandbox = loadWorker();
		const saved = makeStore(sandbox);
		sandbox.indexedDB = saved.indexedDB;
		sandbox.testMode = mode;
		await vm.runInContext('cacheMode = testMode; loadPersistentCache()', sandbox);
		return { saved, files: plain(vm.runInContext('Array.from(fileData.keys()).sort()', sandbox)) };
	};

	for (const mode of ['persistent', 'temporary']) {
		const onOpfs = await load(mode);
		assert.deepEqual(onOpfs.saved.reads, ['/cache/data/aer/settings.json'], mode);
		assert.deepEqual(onOpfs.files, ['/cache/data/aer/settings.json'], mode);
		assert.deepEqual(Array.from(onOpfs.saved.entries.keys()), ['/cache/data/aer/settings.json'], 'the saved copies are deleted');
	}

	const inMemory = await load('memory');
	assert.equal(inMemory.files.length, 3);
	assert.equal(inMemory.saved.entries.size, 3);
});

test('worker keeps one buffer for a cache file and its queued save', async () => {
	const puts = [];
	const sandbox = loadWorker();
	// An IndexedDB that records what is stored and completes each request
	// in a later task, as a browser does.
	const db = {
		objectStoreNames: { contains: () => true },
		transaction: () => ({ objectStore: () => ({
			put(value) {
				puts.push(value);
				const request = {};
				setTimeout(() => request.onsuccess && request.onsuccess(), 0);
				return request;
			},
			delete() {
				const request = {};
				setTimeout(() => request.onsuccess && request.onsuccess(), 0);
				return request;
			}
		}) })
	};
	sandbox.indexedDB = { open() {
		const request = { result: db };
		setTimeout(() => request.onsuccess && request.onsuccess(), 0);
		return request;
	} };
	const run = (code) => vm.runInContext(code, sandbox);
	const settle = () => run('cachePersistQueue');

	// A file written in chunks has spare capacity; closing it leaves a
	// buffer of exactly its length, which is the buffer that is saved.
	run(`
		var entryA = { path: '/cache/aer/a.bin', position: 0, append: false };
		writeToMemoryEntry(entryA, new Uint8Array(3000).fill(1), null);
		writeToMemoryEntry(entryA, new Uint8Array(1000).fill(2), null);
	`);
	assert.equal(run("fileData.get('/cache/aer/a.bin').buffer.byteLength"), 6000, 'chunked writes leave spare capacity');
	run("schedulePersistWrite('/cache/aer/a.bin')");
	assert.equal(run("fileData.get('/cache/aer/a.bin').buffer.byteLength"), 4000);
	assert.equal(run('buffersAwaitingSave.size'), 1);
	await settle();
	assert.equal(puts.length, 1);
	assert.equal(puts[0].path, '/cache/aer/a.bin');
	assert.equal(puts[0].bytes, run("fileData.get('/cache/aer/a.bin').buffer"), 'the saved buffer is the file\'s buffer');
	assert.equal(run('buffersAwaitingSave.size'), 0, 'the buffer is released when the save finishes');

	// A write to a file whose save is queued goes to a copy, and the queued
	// save is skipped because closing the file again queues another.
	run(`
		schedulePersistWrite('/cache/aer/a.bin');
		var queued = fileData.get('/cache/aer/a.bin');
		writeToMemoryEntry({ path: '/cache/aer/a.bin', position: 0, append: false }, new Uint8Array(10).fill(9), 0);
	`);
	assert.equal(run('queued[0]'), 1, 'the buffer the save holds is not written to');
	assert.equal(run("fileData.get('/cache/aer/a.bin')[0]"), 9);
	await settle();
	assert.equal(puts.length, 1, 'the save of the replaced contents is skipped');
	assert.equal(run('buffersAwaitingSave.size'), 0);

	// A file outside the cache is not saved.
	run(`
		writeToMemoryEntry({ path: '/workspace/x.cls', position: 0, append: false }, new Uint8Array(5), null);
		schedulePersistWrite('/workspace/x.cls');
	`);
	await settle();
	assert.equal(puts.length, 1);
});

test('ships one exercise per way of checking a solution', () => {
	const { EXERCISES } = loadHelpers();
	assert.deepEqual(plain(EXERCISES.map((e) => e.kind)), ['anonymous', 'tests', 'source']);
	const trigger = EXERCISES.find((e) => e.kind === 'source');
	assert.match(trigger.file, /^triggers\/\w+\.trigger$/, 'the source exercise is a trigger');
	assert.match(trigger.solution, /^trigger \w+ on Account \(/, 'the trigger is on a standard object');
});

test('builds the requests for each exercise kind', () => {
	const { EXERCISES, buildSteps } = loadHelpers();
	const byKind = {};
	for (const e of EXERCISES) {
		byKind[e.kind] = e;
	}

	const anon = buildSteps(byKind.anonymous, 'X', { timezone: 'UTC' });
	assert.equal(anon.length, 1);
	assert.equal(anon[0].type, 'run');
	assert.equal(anon[0].request.code, 'X\n' + byKind.anonymous.checks, 'checks run after the learner code');
	assert.equal(anon[0].files, undefined);

	const src = buildSteps(byKind.source, 'T', { allExceptions: true });
	assert.equal(src.length, 1);
	assert.equal(src[0].type, 'run');
	assert.equal(src[0].request.code, byKind.source.checks);
	assert.deepEqual(Array.from(src[0].request.sourcePaths), ['/workspace/exercises/account-trigger/force-app']);
	assert.equal(src[0].files[0].path, '/workspace/exercises/account-trigger/force-app/main/default/triggers/AccountTrigger.trigger');
	assert.equal(src[0].files[0].content, 'T');
	assert.equal(src[0].request.allExceptions, true);

	const tests = buildSteps(byKind.tests, 'L', {});
	assert.equal(tests.length, 2, 'learner tests run against the provided class, then the broken copy');
	assert.ok(tests.every((m) => m.type === 'test' && m.request.verbose === true));
	const providedPath = '/workspace/exercises/discount-tests/force-app/main/default/classes/Discount.cls';
	assert.deepEqual(plain(tests[0].files.map((f) => [f.path, f.content])), [
		[providedPath, byKind.tests.provided.content],
		['/workspace/exercises/discount-tests/force-app/main/default/classes/DiscountTest.cls', 'L']
	]);
	assert.deepEqual(plain(tests[1].files.map((f) => [f.path, f.content])), [[providedPath, byKind.tests.provided.broken]]);
});

test('judges a test-writing exercise in two steps', () => {
	const { EXERCISES, judgeStep } = loadHelpers();
	const e = EXERCISES.find((x) => x.kind === 'tests');
	const pass = { tests: [{ methodName: 'a', passed: true }], total: 1, passed: 1, failed: 0 };
	const fail = { tests: [{ methodName: 'a', passed: false, errorMessage: 'boom' }], total: 1, passed: 0, failed: 1 };

	const wrong = judgeStep(e, 0, fail, 0, null);
	assert.equal(wrong.done, true, 'tests failing against the provided class end the check');
	assert.match(wrong.verdict.message, /must pass against the Discount class/);

	const first = judgeStep(e, 0, pass, 0, null);
	assert.equal(first.done, false, 'passing tests go on to the broken copy');

	const weak = judgeStep(e, 1, pass, 0, first.verdict);
	assert.equal(weak.verdict.passed, false, 'tests that also pass against the broken copy fail the exercise');
	assert.match(weak.verdict.message, /also pass against a broken copy/);

	const good = judgeStep(e, 1, fail, 0, first.verdict);
	assert.equal(good.verdict.passed, true);
	assert.equal(good.verdict.tests[0].passed, true, 'rows come from the run against the provided class');

	const none = judgeStep(e, 0, { tests: [], total: 0, error: 'x\n\nTip: y' }, 0, null);
	assert.equal(none.done, true);
	assert.equal(none.verdict.message, 'The tests could not run: x');
});

test('judges aerExec responses', () => {
	const { judgeExec } = loadHelpers();
	assert.equal(judgeExec({ error: 'busy' }, 3).kind, 'error');
	assert.equal(judgeExec({ compiled: false, compileProblem: 'bad' }, 3).kind, 'compile');
	assert.equal(judgeExec({ compiled: true, success: true }, 3).passed, true);
	const check = judgeExec({ compiled: true, success: false, line: 5, exceptionMessage: 'System.AssertException: Assertion Failed: Insert three: Expected: 3, Actual: 2' }, 3);
	assert.equal(check.kind, 'check', 'an assertion past the learner lines is a failed check');
	assert.equal(check.message, 'Insert three: Expected: 3, Actual: 2');
	assert.equal(judgeExec({ compiled: true, success: false, line: 2, exceptionMessage: 'System.AssertException: Assertion Failed: mine' }, 3).kind, 'exception', 'the learner\'s own assertion is their exception');
	assert.equal(judgeExec({ compiled: true, success: false, line: 1, exceptionMessage: 'System.AssertException: Assertion Failed: x' }, 0).kind, 'check', 'with no appended code every assertion is a check');
	assert.equal(judgeExec({ compiled: true, success: false, line: 6, exceptionMessage: 'System.NullPointerException: null' }, 3).kind, 'exception');
});

test('judges aerRunTests responses', () => {
	const { judgeTests } = loadHelpers();
	const none = judgeTests({ tests: [], total: 0, error: '"AccountTrigger", line 2: Error Unexpected token \'x\'.\n\nTip: use --skip-errors to ignore errors.' });
	assert.equal(none.passed, false, 'no tests run is a failure');
	assert.ok(!none.message.includes('Tip:'), 'command-line hints are removed');
	const failed = judgeTests({ tests: [{ methodName: 'a', passed: true }, { methodName: 'b', passed: false, errorMessage: 'first\nsecond' }], total: 2, passed: 1, failed: 1 });
	assert.equal(failed.passed, false);
	assert.equal(failed.tests[1].message, 'first', 'a failure shows its first line');
	assert.equal(judgeTests({ tests: [{ methodName: 'a', passed: true }], total: 1, passed: 1, failed: 0 }).passed, true);
});

test('filters runtime lines out of the learner output', () => {
	const { isRuntimeNoise } = loadHelpers();
	for (const line of ['[memory/wasm] grow 4 MB', 'Apex parse cache: 1 hits, 2 misses, 2 stores', 'aer: building test databases on disk in /tmp/aer-spill-1-1 to conserve memory', 'aer: WebAssembly memory is limited to 4 GiB; building test databases on disk in /tmp/aer-spill-0-3542537572 to conserve memory', 'Ran 3 tests: 3 passed, 0 failed', 'FAIL Checks.a: System.AssertException: x', '']) {
		assert.equal(isRuntimeNoise(line), true, line);
	}
	for (const line of ['DEBUG | hello', 'CAUGHT EXCEPTION: type=System.TypeException message=x', 'DEBUG | aer: building test databases on disk']) {
		assert.equal(isRuntimeNoise(line), false, line);
	}
});

test('worker asks a runtime that has output events for them and forwards each event', () => {
	const sandbox = loadWorker();
	const run = (code) => vm.runInContext(code, sandbox);
	const posted = [];
	sandbox.self.postMessage = (message) => posted.push(plain(message));

	// A runtime from before events has no aerCapabilities.
	assert.equal(run('runtimeEventsVersion()'), 0);
	run('runtimeEvents = runtimeEventsVersion()');
	assert.deepEqual(plain(run("requestWithEvents({ code: 'x' }, 7)")), { code: 'x' }, 'the request is sent as the page built it');
	sandbox.self.aerEmitEvent = () => {};
	run('forwardEvents(7)');
	assert.equal(sandbox.self.aerEmitEvent, undefined, 'no callback is left for a runtime that would not call it');

	sandbox.self.aerCapabilities = () => JSON.stringify({ events: 3 });
	assert.equal(run('runtimeEventsVersion()'), 3);
	run('runtimeEvents = runtimeEventsVersion()');
	assert.deepEqual(plain(run("requestWithEvents({ code: 'x', verbose: true }, 7)")), { code: 'x', verbose: true, events: 1, requestId: '7' },
		'the worker asks for the envelope version it reads, not the newer one the runtime has');
	run('forwardEvents(7)');
	sandbox.self.aerEmitEvent(JSON.stringify({ v: 1, requestId: '7', type: 'apex.debug', severity: 'info', data: { level: 'DEBUG', message: 'hi' }, text: 'DEBUG | hi' }));
	assert.equal(posted.length, 1);
	assert.equal(posted[0].type, 'event');
	assert.equal(posted[0].id, 7);
	assert.deepEqual(posted[0].event, { v: 1, requestId: '7', type: 'apex.debug', severity: 'info', data: { level: 'DEBUG', message: 'hi' }, text: 'DEBUG | hi' });

	sandbox.self.aerCapabilities = () => 'not json';
	assert.equal(run('runtimeEventsVersion()'), 0);
	assert.ok(worker.includes('delete self.aerEmitDebugLine;'), 'with events, System.debug lines are not also sent through the debug callback');
});

test('states the size of the zip that was downloaded', () => {
	const { downloadSizeText } = loadHelpers();
	assert.equal(downloadSizeText(42266610), '42 MB');
	assert.equal(downloadSizeText(54430444), '54 MB');
	assert.equal(downloadSizeText(43795844), '44 MB', 'megabytes of 1,000,000 bytes');
	assert.equal(downloadSizeText(0), '');
	assert.equal(downloadSizeText(undefined), '');
	assert.ok(html.includes('The runtime<span id="runtimeSize"> (about 42 MB)</span> is downloaded'), 'the footer starts with the size of the pinned release');
	assert.ok(html.includes("if (zipUrl !== runtimeZipUrl('')) {\n\t\truntimeSizeEl.textContent = '';"), 'no size is stated for another zip until it is known');
	assert.ok(html.includes("runtimeSizeEl.textContent = size ? ' (about ' + size + ')' : '';"), 'the footer takes the size the worker reports');

	const sandbox = loadWorker();
	const posted = [];
	sandbox.self.postMessage = (message) => posted.push(plain(message));
	vm.runInContext("progress('download', 'Fetching'); progress('extract', 'Unpacking', 43795844);", sandbox);
	assert.equal('zipBytes' in posted[0], false);
	assert.equal(posted[1].zipBytes, 43795844);
	assert.equal(vm.runInContext('downloadMb(54430444)', sandbox), 54);
	assert.ok(worker.includes("progress('extract', 'Unpacking the runtime…', zipBlob.size);"), 'the worker reports the size of the zip it fetched');
});

test('worker labels each line the runtime writes with its stream', () => {
	const sandbox = loadWorker();
	const run = (code) => vm.runInContext(code, sandbox);
	const posted = [];
	sandbox.self.postMessage = (message) => posted.push(plain(message));
	run('installNodeShims()');
	const shim = sandbox.self.fs;
	const bytes = (text) => new TextEncoder().encode(text);
	shim.writeSync(2, bytes('to std'));
	shim.writeSync(1, bytes('to stdout\n'));
	shim.writeSync(2, bytes('err\nnext '));
	shim.writeSync(2, bytes('line\n'));
	assert.deepEqual(posted.map((m) => [m.type, m.stream, m.line]), [
		['stdout', 'stdout', 'to stdout'],
		['stdout', 'stderr', 'to stderr'],
		['stdout', 'stderr', 'next line']
	], 'a line split across writes is not mixed with the other stream');
});

test('page shows output under the editor by event type', () => {
	const { showsInOutput, eventLogLines, describeEvents } = loadHelpers();
	for (const type of ['apex.debug', 'apex.exception.caught', 'apex.limit', 'apex.job', 'apex.added-later', 'test.class-error', 'test.tip', 'project.diagnostic']) {
		assert.equal(showsInOutput({ type }), true, type);
	}
	for (const type of ['test.result', 'test.report', 'test.summary', 'progress.stage', 'progress.tests', 'project.note', 'runtime.notice', 'runtime.memory', 'runtime.added-later', 'license.limit', '']) {
		assert.equal(showsInOutput({ type }), false, type);
	}
	assert.equal(showsInOutput({ type: 'runtime.notice', text: 'DEBUG | looks like a debug line' }), false, 'the text is not consulted');
	assert.deepEqual(plain(eventLogLines({ type: 'apex.exception.caught', text: 'CAUGHT EXCEPTION: x\n  in A.b at A.cls:3' })),
		['apex.exception.caught  CAUGHT EXCEPTION: x', '      in A.b at A.cls:3']);
	assert.ok(/as events \(version 1\)/.test(describeEvents(1)));
	assert.ok(/matching the text/.test(describeEvents(0)));
	assert.ok(html.includes('if (showing && !runtimeEvents && !isRuntimeNoise(m.line)) {'), 'the text patterns are used only for a runtime without events');
	assert.ok(html.includes('if (mine && showing && showsInOutput(runtimeEvent)) {'), 'events reach the output box by type');
});

test('describes the OPFS mount and stamps runtime log lines', () => {
	const { describeOpfs, formatLogLine, isMemoryAllocatorLine } = loadHelpers();
	assert.equal(isMemoryAllocatorLine('[memory/wasm] mmap reuse size=22806528 addr=0x3ef80000 active_regions=4207'), true);
	assert.equal(isMemoryAllocatorLine('aer: building test databases on disk in /tmp/aer-spill-1-1 to conserve memory'), false);
	assert.match(describeOpfs({ mounted: true, path: '/tmp', handles: 64 }), /^\/tmp is on the origin private file system \(64 file handles\)/);
	assert.match(describeOpfs({ mounted: false, reason: 'navigator.storage.getDirectory is not available' }), /not available \(navigator\.storage\.getDirectory is not available\); the runtime keeps its databases in memory/);
	assert.match(describeOpfs(undefined), /no status reported/);
	assert.equal(formatLogLine(1234, 'aer v1.6.20 is ready'), '   1.2 s  aer v1.6.20 is ready');
	assert.equal(formatLogLine(123456, 'x'), ' 123.5 s  x');
});

// Runs the aer CLI without color: node --test sets FORCE_COLOR for the test
// process when it runs in a color terminal, and aer then colors its PASS and
// FAIL labels even though its output is a pipe.
function aer(args) {
	const env = Object.assign({}, process.env, { NO_COLOR: '1' });
	delete env.FORCE_COLOR;
	const r = spawnSync('aer', args, { encoding: 'utf8', timeout: 300000, env });
	return { status: r.status, output: `aer ${args.join(' ')}\nexit ${r.status}\n${r.stdout}${r.stderr}` };
}

// The failure count from aer test's "Ran N tests: P passed, F failed" line.
function failedCount(output) {
	const m = /Ran \d+ tests?: \d+ passed, (\d+) failed/.exec(output);
	return m ? Number(m[1]) : null;
}

// Runs aer on an exercise the way the page does. Returns whether the exercise
// passes, and aer's output for the assertion message.
function checkUnderAer(e, code) {
	if (e.kind === 'anonymous') {
		const r = aer(['exec', '--timezone', 'UTC', code + '\n' + e.checks]);
		return { passes: r.status === 0, output: r.output };
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-example-'));
	try {
		const write = (rel, content) => {
			const p = path.join(dir, 'main', 'default', rel);
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, content);
		};
		write(e.file, code);
		if (e.kind === 'source') {
			const r = aer(['exec', '-p', dir, '--timezone', 'UTC', e.checks]);
			return { passes: r.status === 0, output: r.output };
		}
		write(e.provided.file, e.provided.content);
		const againstProvided = aer(['test', dir, '--timezone', 'UTC']);
		if (againstProvided.status !== 0) {
			return { passes: false, output: againstProvided.output };
		}
		write(e.provided.file, e.provided.broken);
		const againstBroken = aer(['test', dir, '--timezone', 'UTC']);
		return { passes: failedCount(againstBroken.output) > 0, output: againstProvided.output + '\n' + againstBroken.output };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test('every solution passes its checks and every starter fails under aer', (t) => {
	if (!hasAer()) {
		t.skip('aer is not installed');
		return;
	}
	const { EXERCISES } = loadHelpers();
	for (const e of EXERCISES) {
		const starter = checkUnderAer(e, e.starter);
		assert.equal(starter.passes, false, `${e.id} starter should fail\n${starter.output}`);
		const solution = checkUnderAer(e, e.solution);
		assert.equal(solution.passes, true, `${e.id} solution should pass\n${solution.output}`);
	}
});
