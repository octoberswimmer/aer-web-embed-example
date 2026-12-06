/*
 * Web Worker that runs the aer (Apex Execution Runtime) js/wasm build for a
 * page that embeds it. It downloads the runtime zip from the aer-dist
 * release proxy, installs the virtual-filesystem shims Go's wasm_exec.js
 * expects, and passes requests from the page to the runtime.
 *
 * Messages from the page:
 *   init  { zipUrl, cwd?, files? }   download and start the runtime
 *   run   { id, request, files? }    anonymous Apex through aerExec
 *   test  { id, request, files? }    @IsTest methods through aerRunTests
 * files is a list of { path, content } written to the virtual file system
 * before the request runs; a null content deletes the file.
 *
 * Messages to the page: progress, ready, error, stdout, and per request
 * debug + result (run) or test-result + test-done (test). ready carries the
 * runtime version and opfs, which says whether /tmp is on the browser's
 * origin private file system (see the OPFS section below).
 *
 * The fs shim, including the OPFS mount, is a port of the one in aer's VS
 * Code web extension worker (tools/aer-dap-client/src/extension.browser.ts).
 */
'use strict';

var encoder = new TextEncoder();
var decoder = new TextDecoder();

var fileData = new Map();
var directoryEntries = new Map();
var mtimeByPath = new Map();
var fdTable = new Map();
var nextFD = 100;
var cwdPath = '/workspace';
// Text the runtime wrote to file descriptor 1 (stdout) or 2 (stderr) that
// does not yet end a line, kept per stream.
var outputBufs = { stdout: '', stderr: '' };

// The version of the event envelope this worker reads. A runtime that
// reports events (aerCapabilities) is asked for them with every request;
// each piece of its output then arrives through aerEmitEvent with a type,
// and the worker forwards it as an 'event' message. An older runtime writes
// its output to the two descriptors, and the worker forwards those lines as
// 'stdout' messages.
var EVENTS_VERSION = 1;
var runtimeEvents = 0;

// The envelope version the loaded runtime emits, or 0 when it has no events.
function runtimeEventsVersion() {
	if (typeof self.aerCapabilities !== 'function') {
		return 0;
	}
	try {
		return Number(JSON.parse(self.aerCapabilities()).events) || 0;
	} catch (_error) {
		return 0;
	}
}

// Returns the request to send to the runtime: with the fields that ask for
// events when the runtime has them, unchanged otherwise.
function requestWithEvents(request, id) {
	if (!runtimeEvents) {
		return request;
	}
	var copy = {};
	Object.keys(request || {}).forEach(function (key) {
		copy[key] = request[key];
	});
	copy.events = Math.min(EVENTS_VERSION, runtimeEvents);
	copy.requestId = String(id);
	return copy;
}

// Makes the runtime's events for request id reach the page, or removes the
// callback when the runtime has no events.
function forwardEvents(id) {
	if (!runtimeEvents) {
		delete self.aerEmitEvent;
		return;
	}
	self.aerEmitEvent = function (json) {
		self.postMessage({ type: 'event', id: id, event: JSON.parse(json), memoryMb: wasmMemoryMb() });
	};
}

var FS_CONSTANTS = {
	O_WRONLY: 1,
	O_RDWR: 2,
	O_CREAT: 64,
	O_EXCL: 128,
	O_TRUNC: 512,
	O_APPEND: 1024,
	O_DIRECTORY: 65536
};

var CACHE_ROOT = '/cache';
var DATA_ROOT = '/cache/data';
// aer keys each cache entry by its template-format version and a schema
// hash, so runtimes of different versions can share the store.
var CACHE_DB_NAME = 'aer-cache-v1';
var CACHE_DB_STORE = 'files';
var cachePersistQueue = Promise.resolve();

var runtimeReady = null;

ensureDir('/');

function fsError(code, message) {
	var error = new Error(message || code);
	error.code = code;
	return error;
}

function normalizePath(input) {
	var working = String(input || '/').replace(/\\/g, '/');
	if (working === '') {
		working = '/';
	}
	if (working.charAt(0) !== '/') {
		working = cwdPath + '/' + working;
	}
	var parts = [];
	working.split('/').forEach(function (part) {
		if (!part || part === '.') {
			return;
		}
		if (part === '..') {
			parts.pop();
			return;
		}
		parts.push(part);
	});
	return '/' + parts.join('/');
}

function dirname(path) {
	var normalized = normalizePath(path);
	if (normalized === '/') {
		return '/';
	}
	var idx = normalized.lastIndexOf('/');
	return idx <= 0 ? '/' : normalized.slice(0, idx);
}

function basename(path) {
	var normalized = normalizePath(path);
	if (normalized === '/') {
		return '/';
	}
	return normalized.slice(normalized.lastIndexOf('/') + 1);
}

function ensureDir(path) {
	var normalized = normalizePath(path);
	if (directoryEntries.has(normalized)) {
		if (!mtimeByPath.has(normalized)) {
			mtimeByPath.set(normalized, Date.now());
		}
		return;
	}
	if (normalized !== '/') {
		var parent = dirname(normalized);
		ensureDir(parent);
		directoryEntries.get(parent).add(basename(normalized));
		mtimeByPath.set(parent, Date.now());
	}
	directoryEntries.set(normalized, new Set());
	mtimeByPath.set(normalized, Date.now());
}

function writeVirtualFile(path, bytes) {
	var normalized = normalizePath(path);
	ensureDir(dirname(normalized));
	directoryEntries.get(dirname(normalized)).add(basename(normalized));
	fileData.set(normalized, bytes);
	mtimeByPath.set(normalized, Date.now());
	mtimeByPath.set(dirname(normalized), Date.now());
}

function deleteVirtualFile(path) {
	var normalized = normalizePath(path);
	fileData.delete(normalized);
	mtimeByPath.delete(normalized);
	var children = directoryEntries.get(dirname(normalized));
	if (children) {
		children.delete(basename(normalized));
	}
	mtimeByPath.set(dirname(normalized), Date.now());
	schedulePersistDelete(normalized);
}

function statForPath(path) {
	var normalized = normalizePath(path);
	var mount = opfsMountFor(normalized);
	if (mount && mount.files.has(normalized)) {
		return createStats(normalized, false, mount.files.get(normalized).size);
	}
	if (fileData.has(normalized)) {
		return createStats(normalized, false, fileData.get(normalized).length);
	}
	if (directoryEntries.has(normalized)) {
		return createStats(normalized, true, directoryEntries.get(normalized).size);
	}
	return null;
}

function createStats(path, isDir, size) {
	var normalized = normalizePath(path);
	if (!mtimeByPath.has(normalized)) {
		mtimeByPath.set(normalized, Date.now());
	}
	var mtime = mtimeByPath.get(normalized);
	return {
		dev: 1,
		ino: 1,
		mode: isDir ? 16877 : 33188,
		nlink: 1,
		uid: 0,
		gid: 0,
		rdev: 0,
		size: size,
		blksize: 4096,
		blocks: 1,
		atimeMs: mtime,
		mtimeMs: mtime,
		ctimeMs: mtime,
		isDirectory: function () { return isDir; },
		isFile: function () { return !isDir; }
	};
}

function cloneBytes(bytes) {
	var out = new Uint8Array(bytes.length);
	out.set(bytes);
	return out;
}

/* ---------- In-memory file growth ---------- */

// Buffers allocated by growFileBytes, which may hold spare capacity past the
// end of the file that uses them.
var growableBuffers = new WeakSet();

// growFileBytes returns a view of end bytes over the contents of existing,
// reusing spare capacity of a buffer this function allocated and otherwise
// allocating at least twice the current length, so a file written in small
// chunks is not copied whole on every write. Bytes past the old length are zero.
function growFileBytes(existing, end) {
	if (end <= existing.length) {
		return existing;
	}
	if (growableBuffers.has(existing.buffer) && existing.byteOffset + end <= existing.buffer.byteLength) {
		return new Uint8Array(existing.buffer, existing.byteOffset, end);
	}
	var buffer = new ArrayBuffer(Math.max(end, existing.length * 2));
	growableBuffers.add(buffer);
	var next = new Uint8Array(buffer, 0, end);
	next.set(existing);
	return next;
}

// truncateFileBytes returns the contents of existing cut or zero-extended to
// length bytes. A cut copies, so no buffer keeps stale bytes past its view.
function truncateFileBytes(existing, length) {
	if (length < existing.length) {
		return cloneBytes(existing.subarray(0, length));
	}
	return growFileBytes(existing, length);
}

/* ---------- OPFS mount for /tmp ---------- */

// Files under OPFS_MOUNT_PATH live in the browser's origin private file system
// (OPFS) instead of in this worker's memory. When the runtime finds
// AER_WASM_OPFS_DIR in its environment, it builds its SQLite databases (the
// org template and the per-test copies) as files there, so they are not
// limited by wasm linear memory (4 GiB) and a large project fits. Without the
// mount the databases stay in memory, which is enough for small projects.
//
// Go's js syscall layer calls the fs functions below and expects each
// callback before the call returns; a test run is one synchronous call into
// Go, during which no promise can settle. Every mount operation is therefore
// synchronous: files are served from a pool of FileSystemSyncAccessHandles
// opened in advance, a path is bound to a free handle when the file is
// created, and the handle returns to the pool when the file is deleted. The
// pool grows asynchronously, which only progresses while the runtime is idle,
// between runs. Each worker owns one directory under OPFS_BASE_DIR and holds a
// sync access handle on its lock file for its lifetime; a worker that starts
// later removes the directories whose lock files it can open, since their
// owners have exited.
//
// This is a port of the mount in aer's VS Code web extension worker
// (tools/aer-dap-client/src/extension.browser.ts).
var OPFS_MOUNT_PATH = '/tmp';
var OPFS_BASE_DIR = 'aer-tmp';
var OPFS_LOCK_SUFFIX = '.lock';
var OPFS_POOL_INITIAL = 64;
var OPFS_POOL_LOW_WATER = 16;
var OPFS_POOL_GROW_BY = 32;
var OPFS_ENV_VAR = 'AER_WASM_OPFS_DIR';
var opfsMount = null;
var opfsUnavailableReason = 'not initialized';

// The cache mount holds aer's cache: the database templates, their schema
// snapshots and the parsed sources. Its files keep their paths and contents
// between visits, so a later visit loads the templates the first one built,
// and none of it is in this worker's memory.
//
// It is a second pool of sync access handles, in one OPFS directory that all
// visits share. A file there starts with a header of OPFS_CACHE_HEADER bytes
// that holds its path, and its contents follow the header. The header is
// written when the last descriptor open for writing closes, and marked
// incomplete before the contents change again, so a file that was being
// written when the page was closed has no complete header and is discarded
// by the next visit. aer writes each cache file under a temporary name and
// renames it; a rename rewrites the header.
//
// The pool has OPFS_CACHE_FILES handles and does not grow. When none is
// free, a file that is not open gives up its handle: the one opened longest
// ago among the files under OPFS_CACHE_SMALL_FILE bytes, or among all files
// when there is no such file. The large files are the database templates
// and their schema snapshots, which take about 15 s to build again and
// which the runtime opens once per visit; the small files are parsed
// sources and hashes, and each run adds about two. A sync access handle is
// exclusive, so one worker owns the mount at a time: it holds a handle on
// the lock file, and a worker that cannot open the lock file runs without
// the mount.
var OPFS_CACHE_PATH = '/cache-opfs';
var OPFS_CACHE_DIR = 'aer-cache-v1';
var OPFS_CACHE_LOCK = 'lock';
var OPFS_CACHE_FILES = 96;
var OPFS_CACHE_MAX_BYTES = 512 * 1048576;
var OPFS_CACHE_SMALL_FILE = 1048576;
var OPFS_CACHE_HEADER = 1024;
var OPFS_CACHE_MAGIC = 'AERCACH1';
var OPFS_CACHE_PATH_OFFSET = 28;
var cacheMount = null;
var cacheMountReason = 'not initialized';

function opfsErrorName(error) {
	return (error && typeof error === 'object' && typeof error.name === 'string') ? error.name : String(error);
}

// isOpfsLockedError reports whether error is what createSyncAccessHandle
// throws for a file that already has a sync access handle. The File System
// standard names NoModificationAllowedError, which Chromium and Firefox
// throw; WebKit throws InvalidStateError.
function isOpfsLockedError(error) {
	var name = opfsErrorName(error);
	return name === 'NoModificationAllowedError' || name === 'InvalidStateError';
}

function opfsIOError(operation, error) {
	if (error && typeof error === 'object' && typeof error.code === 'string') {
		return error;
	}
	return fsError('EIO', 'OPFS ' + operation + ' failed: ' + String(error));
}

async function initOpfsMount() {
	if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
		opfsUnavailableReason = 'navigator.storage.getDirectory is not available';
		return null;
	}
	try {
		var root = await navigator.storage.getDirectory();
		var base = await root.getDirectoryHandle(OPFS_BASE_DIR, { create: true });
		await removeStaleOpfsWorkerDirs(base);
		var workerId = 'w-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
		// The lock file is created and opened before the directory exists, so
		// another worker's cleanup never sees the directory without its lock.
		var lockFile = await base.getFileHandle(workerId + OPFS_LOCK_SUFFIX, { create: true });
		var lockHandle = await lockFile.createSyncAccessHandle();
		var dir = await base.getDirectoryHandle(workerId, { create: true });
		var mount = { path: OPFS_MOUNT_PATH, headerSize: 0, persistent: false, base: base, workerId: workerId, dir: dir, lockHandle: lockHandle, free: [], files: new Map(), nextFileName: 0, growing: null };
		await growOpfsPool(mount, OPFS_POOL_INITIAL);
		opfsMount = mount;
		return mount;
	} catch (error) {
		opfsUnavailableReason = 'mount failed: ' + String(error);
		return null;
	}
}

// removeStaleOpfsWorkerDirs deletes the directories of workers that have
// exited. A running worker holds a sync access handle on its lock file, and
// creating a second handle on that file fails with NoModificationAllowedError,
// so a lock file that opens belongs to a worker that is gone. A directory
// without a lock file is removed as well: the lock is created before the
// directory, so its absence means the lock was already removed.
async function removeStaleOpfsWorkerDirs(base) {
	var entries = [];
	for await (var entry of base.values()) {
		entries.push({ name: entry.name, kind: entry.kind });
	}
	var liveWorkers = new Set();
	for (var i = 0; i < entries.length; i++) {
		var e = entries[i];
		if (e.kind !== 'file' || !e.name.endsWith(OPFS_LOCK_SUFFIX)) {
			continue;
		}
		var handle = null;
		try {
			var lockFile = await base.getFileHandle(e.name);
			handle = await lockFile.createSyncAccessHandle();
		} catch (error) {
			if (isOpfsLockedError(error)) {
				liveWorkers.add(e.name.slice(0, -OPFS_LOCK_SUFFIX.length));
				continue;
			}
			throw error;
		}
		handle.close();
	}
	for (var j = 0; j < entries.length; j++) {
		var f = entries[j];
		var isLock = f.kind === 'file' && f.name.endsWith(OPFS_LOCK_SUFFIX);
		var id = isLock ? f.name.slice(0, -OPFS_LOCK_SUFFIX.length) : f.name;
		if (liveWorkers.has(id)) {
			continue;
		}
		await base.removeEntry(f.name, { recursive: f.kind === 'directory' });
	}
}

async function growOpfsPool(mount, count) {
	var opened = await Promise.all(Array.from({ length: count }, async function () {
		var name = 'f' + (mount.nextFileName++).toString(36);
		var fileHandle = await mount.dir.getFileHandle(name, { create: true });
		var handle = await fileHandle.createSyncAccessHandle();
		return { name: name, handle: handle };
	}));
	opened.forEach(function (slot) {
		mount.free.push(slot);
	});
}

function scheduleOpfsPoolGrowth(mount) {
	if (mount.growing || mount.free.length >= OPFS_POOL_LOW_WATER) {
		return;
	}
	mount.growing = growOpfsPool(mount, OPFS_POOL_GROW_BY)
		.catch(function (error) {
			console.warn('OPFS pool growth failed', error);
		})
		.then(function () {
			mount.growing = null;
		});
}

// opfsMountFor returns the mount that holds normalized, or null.
function opfsMountFor(normalized) {
	var mounts = [cacheMount, opfsMount];
	for (var i = 0; i < mounts.length; i++) {
		var mount = mounts[i];
		if (mount && (normalized === mount.path || normalized.indexOf(mount.path + '/') === 0)) {
			return mount;
		}
	}
	return null;
}

function isOpfsPath(normalized) {
	return opfsMountFor(normalized) !== null;
}

// opfsCreateFile binds a free handle of mount to normalized and adds the name
// to its directory. ENOSPC when the pool is empty: the /tmp pool grows
// asynchronously, which cannot complete during a synchronous run, and the
// cache pool has only files that are open.
function opfsCreateFile(mount, normalized) {
	if (mount.persistent && encoder.encode(normalized).length > OPFS_CACHE_HEADER - OPFS_CACHE_PATH_OFFSET) {
		throw fsError('ENAMETOOLONG', 'path too long for the cache mount: ' + normalized);
	}
	var slot = mount.free.pop();
	if (!slot && mount.persistent && evictCacheFile(mount, true)) {
		slot = mount.free.pop();
	}
	if (!slot) {
		if (!mount.persistent) {
			scheduleOpfsPoolGrowth(mount);
		}
		throw fsError('ENOSPC', 'no free OPFS file handles for ' + normalized);
	}
	// A new file on the cache mount has no header until it is closed.
	var file = { name: slot.name, handle: slot.handle, size: 0, refs: 0, writers: 0, unlinked: false, mount: mount, path: normalized, complete: false, dirty: mount.persistent, usedAt: Date.now() };
	opfsRegisterFile(file);
	mtimeByPath.set(dirname(normalized), Date.now());
	if (!mount.persistent) {
		scheduleOpfsPoolGrowth(mount);
	}
	return file;
}

function opfsRegisterFile(file) {
	file.mount.files.set(file.path, file);
	var parent = dirname(file.path);
	ensureDir(parent);
	directoryEntries.get(parent).add(basename(file.path));
	mtimeByPath.set(file.path, file.usedAt);
}

// opfsForgetFile removes normalized from its directory. The handle returns to
// the pool now, or when the last descriptor open on the file closes, so a
// file deleted while open stays readable and writable through its descriptors.
function opfsForgetFile(normalized, file) {
	file.mount.files.delete(normalized);
	mtimeByPath.delete(normalized);
	var parent = dirname(normalized);
	var children = directoryEntries.get(parent);
	if (children) {
		children.delete(basename(normalized));
	}
	mtimeByPath.set(parent, Date.now());
	if (file.refs > 0) {
		file.unlinked = true;
		if (file.mount.persistent && file.complete) {
			// The handle is freed when the last descriptor closes. Until
			// then the header must not claim the path for the next visit.
			file.complete = false;
			writeCacheHeader(file, false);
		}
		return;
	}
	opfsReleaseFile(file);
}

// opfsReleaseFile returns a file's handle to its pool. Truncating the file
// removes its header as well, so the cache mount finds it free on the next
// visit.
function opfsReleaseFile(file) {
	file.handle.truncate(0);
	file.size = 0;
	file.mount.free.push({ name: file.name, handle: file.handle });
}

function opfsCloseFile(file, wasWritable) {
	file.refs--;
	if (wasWritable) {
		file.writers--;
	}
	if (file.unlinked) {
		if (file.refs === 0) {
			opfsReleaseFile(file);
		}
		return;
	}
	if (file.mount.persistent && file.dirty && file.writers === 0) {
		sealCacheFile(file);
	}
}

/* ---------- Cache mount: files that keep their paths between visits ---------- */

// The header is: the magic (8 bytes), 1 for a complete file (uint32), the
// length of the path in bytes (uint32), the time of the last use in
// milliseconds (float64), a checksum of the two integers and the path
// (uint32), and the path in UTF-8. Integers are little-endian.
function cacheHeaderChecksum(complete, pathBytes) {
	var hash = 0x811c9dc5;
	var mix = function (byte) {
		hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
	};
	mix(complete ? 1 : 0);
	mix(pathBytes.length & 0xff);
	mix(pathBytes.length >>> 8);
	for (var i = 0; i < pathBytes.length; i++) {
		mix(pathBytes[i]);
	}
	return hash;
}

function writeCacheHeader(file, complete) {
	var pathBytes = encoder.encode(file.path);
	var header = new Uint8Array(OPFS_CACHE_HEADER);
	var view = new DataView(header.buffer);
	header.set(encoder.encode(OPFS_CACHE_MAGIC), 0);
	view.setUint32(8, complete ? 1 : 0, true);
	view.setUint32(12, pathBytes.length, true);
	view.setFloat64(16, file.usedAt, true);
	view.setUint32(24, cacheHeaderChecksum(complete, pathBytes), true);
	header.set(pathBytes, OPFS_CACHE_PATH_OFFSET);
	file.handle.write(header, { at: 0 });
}

// readCacheHeader returns the path and time of last use of a complete cache
// file, or null for a free file, a file that was being written when its
// worker ended, and a header that does not match its checksum.
function readCacheHeader(handle) {
	if (handle.getSize() < OPFS_CACHE_HEADER) {
		return null;
	}
	var header = new Uint8Array(OPFS_CACHE_HEADER);
	if (handle.read(header, { at: 0 }) !== OPFS_CACHE_HEADER) {
		return null;
	}
	var view = new DataView(header.buffer);
	if (decoder.decode(header.subarray(0, 8)) !== OPFS_CACHE_MAGIC || view.getUint32(8, true) !== 1) {
		return null;
	}
	var length = view.getUint32(12, true);
	if (length === 0 || length > OPFS_CACHE_HEADER - OPFS_CACHE_PATH_OFFSET) {
		return null;
	}
	var pathBytes = header.subarray(OPFS_CACHE_PATH_OFFSET, OPFS_CACHE_PATH_OFFSET + length);
	if (view.getUint32(24, true) !== cacheHeaderChecksum(true, pathBytes)) {
		return null;
	}
	var path = decoder.decode(pathBytes);
	if (normalizePath(path) !== path || path.indexOf(OPFS_CACHE_PATH + '/') !== 0) {
		return null;
	}
	var usedAt = view.getFloat64(16, true);
	return { path: path, usedAt: isFinite(usedAt) ? usedAt : 0 };
}

// opfsBeforeChange is called before the contents of a file change. On the
// cache mount it marks a complete file incomplete, so that the file is
// discarded if this worker ends before the change is finished.
function opfsBeforeChange(file) {
	if (!file.mount.persistent || file.dirty) {
		return;
	}
	file.dirty = true;
	if (file.complete) {
		file.complete = false;
		writeCacheHeader(file, false);
	}
}

// sealCacheFile writes the header of a file whose contents are finished and
// flushes the file, after which the next visit finds it under its path.
function sealCacheFile(file) {
	file.usedAt = Date.now();
	writeCacheHeader(file, true);
	file.handle.flush();
	file.dirty = false;
	file.complete = true;
	mtimeByPath.set(file.path, file.usedAt);
}

// touchCacheFile records that a file was opened. The time decides which file
// gives up its handle when the pool is full, in this visit and in later
// ones, so it is written to the header of a complete file; an incomplete
// file gets a header with the time when it is closed.
function touchCacheFile(file) {
	file.usedAt = Date.now();
	if (file.complete) {
		var bytes = new Uint8Array(8);
		new DataView(bytes.buffer).setFloat64(0, file.usedAt, true);
		file.handle.write(bytes, { at: 16 });
	}
}

// evictCacheFile frees the handle of the file that was opened longest ago
// and is not open. With smallFirst a file under OPFS_CACHE_SMALL_FILE bytes
// is chosen when there is one. It reports whether a file was removed.
function evictCacheFile(mount, smallFirst) {
	var oldest = null;
	var oldestSmall = null;
	mount.files.forEach(function (file) {
		if (file.refs !== 0) {
			return;
		}
		if (!oldest || file.usedAt < oldest.usedAt) {
			oldest = file;
		}
		if (file.size < OPFS_CACHE_SMALL_FILE && (!oldestSmall || file.usedAt < oldestSmall.usedAt)) {
			oldestSmall = file;
		}
	});
	var chosen = (smallFirst && oldestSmall) || oldest;
	if (!chosen) {
		return false;
	}
	opfsForgetFile(chosen.path, chosen);
	return true;
}

function cacheMountBytes(mount) {
	var total = 0;
	mount.files.forEach(function (file) {
		total += file.size;
	});
	return total;
}

// initCacheMount opens the cache directory's files and lists the complete
// ones under their paths. It returns null, with the reason in
// cacheMountReason, without OPFS and when another worker holds the lock.
async function initCacheMount() {
	if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
		cacheMountReason = 'navigator.storage.getDirectory is not available';
		return null;
	}
	var opened = [];
	try {
		var root = await navigator.storage.getDirectory();
		var dir = await root.getDirectoryHandle(OPFS_CACHE_DIR, { create: true });
		var lockFile = await dir.getFileHandle(OPFS_CACHE_LOCK, { create: true });
		var lockHandle;
		try {
			lockHandle = await lockFile.createSyncAccessHandle();
		} catch (error) {
			if (isOpfsLockedError(error)) {
				cacheMountReason = 'another tab of this site is using it';
				return null;
			}
			throw error;
		}
		opened.push(lockHandle);
		var names = [];
		for await (var entry of dir.values()) {
			if (entry.kind === 'file' && /^f[0-9a-z]+$/.test(entry.name)) {
				names.push(entry.name);
			}
		}
		var mount = { path: OPFS_CACHE_PATH, headerSize: OPFS_CACHE_HEADER, persistent: true, dir: dir, lockHandle: lockHandle, free: [], files: new Map(), nextFileName: 0, growing: null };
		var slots = await Promise.all(names.map(async function (name) {
			var fileHandle = await dir.getFileHandle(name);
			var handle = await fileHandle.createSyncAccessHandle();
			opened.push(handle);
			return { name: name, handle: handle };
		}));
		var found = new Map();
		slots.forEach(function (slot) {
			mount.nextFileName = Math.max(mount.nextFileName, parseInt(slot.name.slice(1), 36) + 1);
			var header = readCacheHeader(slot.handle);
			var other = header ? found.get(header.path) : null;
			if (!header || (other && other.usedAt >= header.usedAt)) {
				slot.handle.truncate(0);
				mount.free.push(slot);
				return;
			}
			if (other) {
				// Two files claim the path: a rename over an existing file
				// was interrupted. The one used last stays.
				other.handle.truncate(0);
				mount.free.push({ name: other.name, handle: other.handle });
			}
			found.set(header.path, { name: slot.name, handle: slot.handle, size: slot.handle.getSize() - OPFS_CACHE_HEADER, refs: 0, writers: 0, unlinked: false, mount: mount, path: header.path, complete: true, dirty: false, usedAt: header.usedAt });
		});
		ensureDir(OPFS_CACHE_PATH);
		found.forEach(opfsRegisterFile);
		var missing = OPFS_CACHE_FILES - (mount.files.size + mount.free.length);
		if (missing > 0) {
			await growOpfsPool(mount, missing);
		}
		while (cacheMountBytes(mount) > OPFS_CACHE_MAX_BYTES && evictCacheFile(mount, false)) {
			// The file used longest ago is removed until the rest fits.
		}
		mount.foundFiles = mount.files.size;
		mount.foundBytes = cacheMountBytes(mount);
		cacheMount = mount;
		return mount;
	} catch (error) {
		opened.forEach(function (handle) {
			try {
				handle.close();
			} catch (_error) {
				// The handle is already closed.
			}
		});
		cacheMountReason = 'mount failed: ' + String(error);
		return null;
	}
}

// cacheMode is where aer's cache is for this worker: 'persistent' on the
// cache mount, 'temporary' in this worker's own OPFS directory, which is
// removed after the worker ends, or 'memory' under CACHE_ROOT, which is held
// in this worker's memory and saved to IndexedDB.
var cacheMode = 'memory';

function cacheStatus() {
	var status = { mode: cacheMode };
	if (cacheMount) {
		// What earlier visits left, counted before the runtime started.
		status.files = cacheMount.foundFiles;
		status.bytes = cacheMount.foundBytes;
	} else if (cacheMode !== 'persistent') {
		status.reason = cacheMountReason;
	}
	return status;
}

// initMounts opens the /tmp mount and, unless init.cache asks for another
// place, the cache mount, and sets cacheMode. A choice that is not available
// falls back to the next: persistent, temporary, memory.
function initMounts(init) {
	var wanted = init.cache === 'temporary' || init.cache === 'memory' ? init.cache : 'persistent';
	if (wanted !== 'persistent') {
		cacheMountReason = 'the page asked for a ' + wanted + ' cache';
	}
	return Promise.all([initOpfsMount(), wanted === 'persistent' ? initCacheMount() : null]).then(function () {
		if (cacheMount) {
			cacheMode = 'persistent';
		} else if (wanted !== 'memory' && opfsMount) {
			cacheMode = 'temporary';
		} else {
			cacheMode = 'memory';
		}
		return cacheMode;
	});
}

// cacheDirEnv is the directory aer is told to keep its cache in, or null to
// leave it under XDG_CACHE_HOME.
function cacheDirEnv() {
	if (cacheMode === 'persistent') {
		return OPFS_CACHE_PATH + '/aer';
	}
	if (cacheMode === 'temporary') {
		return OPFS_MOUNT_PATH + '/aer-cache';
	}
	return null;
}

function opfsStatus() {
	if (opfsMount) {
		return { mounted: true, path: OPFS_MOUNT_PATH, handles: opfsMount.free.length + opfsMount.files.size };
	}
	return { mounted: false, reason: opfsUnavailableReason };
}

// MEMORY_ENV makes the runtime collect garbage sooner. WebAssembly memory
// never shrinks, so the largest heap the runtime reaches stays allocated for
// the life of the page, and Safari on iPhone closes a page at about 1.55 GB.
// With the runtime's own defaults the runtime reaches 741 MB of WebAssembly
// memory after both warm-ups of a first visit in WebKit when /tmp is on OPFS
// and 812 MB when it is not; with these settings it reaches about 470 MB and
// about 510 MB.
//
// GOGC and AER_STARTUP_GC_PERCENT are the heap growth, in percent of the
// live heap, that starts a collection after and during start-up (the
// runtime's defaults are 100 and 400). AER_WASM_GC_BYTES is the growth in
// bytes at which the runtime runs a collection and waits for it (default
// 512 MiB). A runtime release that does not know a setting ignores it.
var MEMORY_ENV = {
	GOGC: '50',
	AER_STARTUP_GC_PERCENT: '50',
	AER_WASM_GC_BYTES: '67108864'
};

// runtimeEnv is the environment the Go runtime starts with. It names the OPFS
// mount only when the mount exists, so the runtime keeps its databases in
// memory when it does not.
function runtimeEnv() {
	var env = Object.assign({
		HOME: '/home/web',
		XDG_CACHE_HOME: CACHE_ROOT,
		XDG_DATA_HOME: DATA_ROOT,
		TMPDIR: '/tmp'
	}, MEMORY_ENV);
	if (opfsMount) {
		env[OPFS_ENV_VAR] = OPFS_MOUNT_PATH;
	}
	return env;
}

function writeToOpfsEntry(entry, chunk, position) {
	var file = entry.opfs;
	var start = position != null ? position : (entry.append ? file.size : entry.position);
	opfsBeforeChange(file);
	var written = file.handle.write(chunk, { at: start + file.mount.headerSize });
	if (start + written > file.size) {
		file.size = start + written;
	}
	if (position == null) {
		entry.position = start + written;
	}
	mtimeByPath.set(entry.path, Date.now());
	return written;
}

// writeToMemoryEntry writes chunk to the in-memory file behind entry. The file
// is saved to IndexedDB when the descriptor closes rather than on every write,
// so a file written in chunks reaches the cache database once.
function writeToMemoryEntry(entry, chunk, position) {
	var existing = fileData.get(entry.path) || new Uint8Array(0);
	if (buffersAwaitingSave.has(existing.buffer)) {
		// A queued save will read this buffer, so the write goes to a copy.
		existing = cloneBytes(existing);
	}
	var start = position != null ? position : (entry.append ? existing.length : entry.position);
	var next = growFileBytes(existing, start + chunk.length);
	next.set(chunk, start);
	fileData.set(entry.path, next);
	mtimeByPath.set(entry.path, Date.now());
	mtimeByPath.set(dirname(entry.path), Date.now());
	if (position == null) {
		entry.position = start + chunk.length;
	}
	entry.dirty = true;
	return chunk.length;
}

/* ---------- IndexedDB persistence for /cache (aer's schema/template cache) ---------- */

function shouldPersistPath(path) {
	var normalized = normalizePath(path);
	return normalized === CACHE_ROOT || normalized.indexOf(CACHE_ROOT + '/') === 0;
}

function openCacheDB() {
	if (typeof indexedDB === 'undefined') {
		return Promise.resolve(null);
	}
	return new Promise(function (resolve, reject) {
		var request = indexedDB.open(CACHE_DB_NAME, 1);
		request.onupgradeneeded = function () {
			var db = request.result;
			if (!db.objectStoreNames.contains(CACHE_DB_STORE)) {
				db.createObjectStore(CACHE_DB_STORE, { keyPath: 'path' });
			}
		};
		request.onsuccess = function () { resolve(request.result); };
		request.onerror = function () { reject(request.error || new Error('failed to open cache database')); };
	});
}

function enqueueCachePersist(operation) {
	cachePersistQueue = cachePersistQueue.then(operation).catch(function (error) {
		console.warn('cache persistence failed', error);
	});
}

// Buffers that a queued save will read, each with the number of saves queued
// for it. writeToMemoryEntry copies such a buffer before it writes to it.
var buffersAwaitingSave = new Map();

function holdBufferForSave(buffer) {
	buffersAwaitingSave.set(buffer, (buffersAwaitingSave.get(buffer) || 0) + 1);
}

function releaseBufferForSave(buffer) {
	var count = buffersAwaitingSave.get(buffer) - 1;
	if (count > 0) {
		buffersAwaitingSave.set(buffer, count);
	} else {
		buffersAwaitingSave.delete(buffer);
	}
}

// exactFileBytes returns bytes when it covers its whole buffer, and otherwise
// a copy in a buffer of exactly its length. growFileBytes leaves up to as much
// spare capacity as the file is long.
function exactFileBytes(bytes) {
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes;
	}
	return cloneBytes(bytes);
}

// schedulePersistWrite queues a save of the file at path to IndexedDB with
// the contents it has now. The file and the save share one buffer of exactly
// the file's length. The worker used to hold three copies of each cache file
// until its save finished: the file in a buffer with spare capacity, a copy
// made here, and a copy of that copy made for the save. The cache of a first
// visit is 67 MB, the saves wait until the runtime is idle, and that memory
// counts toward the limit at which a phone closes the page.
//
// The save is skipped when the file was written, renamed or removed after it
// was queued: each of those queues its own save or delete.
function schedulePersistWrite(path) {
	if (!shouldPersistPath(path)) {
		return;
	}
	var normalized = normalizePath(path);
	var current = fileData.get(normalized);
	if (!current) {
		return;
	}
	var saved = exactFileBytes(current);
	if (saved !== current) {
		fileData.set(normalized, saved);
	}
	holdBufferForSave(saved.buffer);
	enqueueCachePersist(function () {
		if (fileData.get(normalized) !== saved) {
			releaseBufferForSave(saved.buffer);
			return;
		}
		return openCacheDB().then(function (db) {
			if (!db) {
				return;
			}
			return new Promise(function (resolve, reject) {
				var tx = db.transaction(CACHE_DB_STORE, 'readwrite');
				var request = tx.objectStore(CACHE_DB_STORE).put({ path: normalized, bytes: saved.buffer });
				request.onsuccess = function () { resolve(); };
				request.onerror = function () { reject(request.error); };
			});
		}).then(function () {
			releaseBufferForSave(saved.buffer);
		}, function (error) {
			releaseBufferForSave(saved.buffer);
			throw error;
		});
	});
}

function schedulePersistDelete(path) {
	if (!shouldPersistPath(path)) {
		return;
	}
	var normalized = normalizePath(path);
	enqueueCachePersist(function () {
		return openCacheDB().then(function (db) {
			if (!db) {
				return;
			}
			return new Promise(function (resolve, reject) {
				var request = db.transaction(CACHE_DB_STORE, 'readwrite').objectStore(CACHE_DB_STORE).delete(normalized);
				request.onsuccess = function () { resolve(); };
				request.onerror = function () { reject(request.error); };
			});
		});
	});
}

// AER_CACHE_PREFIX is where aer keeps its cache when the cache is in this
// worker's memory. With the cache on OPFS nothing is written there.
var AER_CACHE_PREFIX = CACHE_ROOT + '/aer/';

// loadPersistentCache reads the files saved in IndexedDB into memory. When
// the cache is on OPFS, the copies of aer's cache that an earlier visit
// saved there are deleted without being read: they are 67 MB after one
// visit and the runtime would not look at them.
function loadPersistentCache() {
	var skipAerCache = cacheMode !== 'memory';
	return openCacheDB().then(function (db) {
		if (!db) {
			return;
		}
		return new Promise(function (resolve) {
			var store = db.transaction(CACHE_DB_STORE, 'readwrite').objectStore(CACHE_DB_STORE);
			var keysRequest = store.getAllKeys();
			keysRequest.onerror = function () { resolve(); };
			keysRequest.onsuccess = function () {
				var keys = (keysRequest.result || []).filter(function (key) { return typeof key === 'string'; });
				var pending = keys.length;
				if (pending === 0) {
					resolve();
					return;
				}
				var done = function () {
					pending--;
					if (pending === 0) {
						resolve();
					}
				};
				keys.forEach(function (key) {
					if (!shouldPersistPath(key) || (skipAerCache && key.indexOf(AER_CACHE_PREFIX) === 0)) {
						var removal = store.delete(key);
						removal.onsuccess = done;
						removal.onerror = done;
						return;
					}
					var request = store.get(key);
					request.onerror = done;
					request.onsuccess = function () {
						var entry = request.result;
						var bytes = null;
						if (entry && entry.bytes instanceof ArrayBuffer) {
							bytes = new Uint8Array(entry.bytes);
						} else if (entry && ArrayBuffer.isView(entry.bytes)) {
							bytes = new Uint8Array(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength);
						}
						if (bytes) {
							// The stored buffer belongs to this worker, so it
							// becomes the file without a copy.
							writeVirtualFile(key, bytes);
						}
						done();
					};
				});
			};
		});
	}).catch(function (error) {
		console.warn('failed to load persisted cache', error);
	});
}

/* ---------- Node shims for wasm_exec.js ---------- */

function installNodeShims() {
	ensureDir('/tmp');
	ensureDir('/home');
	ensureDir('/home/web');
	ensureDir(CACHE_ROOT);
	ensureDir(DATA_ROOT);
	ensureDir(cwdPath);

	self.process = {
		pid: 1,
		ppid: 1,
		env: runtimeEnv(),
		cwd: function () { return cwdPath; },
		chdir: function (nextPath) {
			var normalized = normalizePath(nextPath);
			if (!directoryEntries.has(normalized)) {
				throw fsError('ENOENT', 'directory not found');
			}
			cwdPath = normalized;
		},
		getuid: function () { return 0; },
		getgid: function () { return 0; },
		geteuid: function () { return 0; },
		getegid: function () { return 0; },
		getgroups: function () { return []; },
		umask: function () { return 0; }
	};

	self.path = {
		resolve: function () {
			var current = '';
			for (var i = 0; i < arguments.length; i++) {
				var seg = arguments[i];
				if (typeof seg !== 'string' || seg === '') {
					continue;
				}
				if (seg.charAt(0) === '/') {
					current = seg;
				} else if (current === '') {
					current = cwdPath + '/' + seg;
				} else {
					current = current + '/' + seg;
				}
			}
			return normalizePath(current || cwdPath);
		}
	};

	self.fs = {
		constants: FS_CONSTANTS,
		writeSync: function (fd, buf) {
			if (fd === 1 || fd === 2 || !fdTable.has(fd)) {
				var stream = fd === 1 ? 'stdout' : 'stderr';
				var pending = outputBufs[stream] + decoder.decode(buf);
				var newlineIndex = pending.indexOf('\n');
				while (newlineIndex >= 0) {
					var line = pending.slice(0, newlineIndex).replace(/\r$/, '');
					self.postMessage({ type: 'stdout', stream: stream, line: line, memoryMb: wasmMemoryMb() });
					pending = pending.slice(newlineIndex + 1);
					newlineIndex = pending.indexOf('\n');
				}
				outputBufs[stream] = pending;
				return buf.length;
			}
			var entry = fdTable.get(fd);
			if (!entry || entry.isDir || !entry.writable) {
				throw fsError('EBADF', 'bad file descriptor');
			}
			var chunk = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
			if (entry.opfs) {
				try {
					return writeToOpfsEntry(entry, chunk, null);
				} catch (error) {
					throw opfsIOError('write', error);
				}
			}
			return writeToMemoryEntry(entry, chunk, null);
		},
		write: function (fd, buf, offset, length, position, callback) {
			if (fd === 1 || fd === 2 || !fdTable.has(fd)) {
				if (offset !== 0 || length !== buf.length || position !== null) {
					callback(fsError('EINVAL', 'unsupported write arguments'));
					return;
				}
				try {
					callback(null, this.writeSync(fd, buf), buf);
				} catch (error) {
					callback(error);
				}
				return;
			}
			var entry = fdTable.get(fd);
			if (!entry || entry.isDir || !entry.writable) {
				callback(fsError('EBADF', 'bad file descriptor'));
				return;
			}
			var startOffset = Math.max(0, offset || 0);
			var endOffset = Math.min(buf.length, startOffset + Math.max(0, length || 0));
			var chunk = buf.subarray(startOffset, endOffset);
			var written;
			try {
				written = entry.opfs ? writeToOpfsEntry(entry, chunk, position) : writeToMemoryEntry(entry, chunk, position);
			} catch (error) {
				callback(opfsIOError('write', error));
				return;
			}
			callback(null, written, buf);
		},
		open: function (path, flags, _mode, callback) {
			var normalized = normalizePath(path);
			var writable = (flags & (FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_RDWR)) !== 0;
			var create = (flags & FS_CONSTANTS.O_CREAT) !== 0;
			var exclusive = (flags & FS_CONSTANTS.O_EXCL) !== 0;
			var trunc = (flags & FS_CONSTANTS.O_TRUNC) !== 0;
			var append = (flags & FS_CONSTANTS.O_APPEND) !== 0;
			var fd;

			var mount = opfsMountFor(normalized);
			if (mount && !directoryEntries.has(normalized)) {
				var file = mount.files.get(normalized) || null;
				try {
					if (!file) {
						if (!create) {
							callback(fsError('ENOENT', 'file not found'));
							return;
						}
						file = opfsCreateFile(mount, normalized);
					} else if (exclusive && create) {
						callback(fsError('EEXIST', 'file exists'));
						return;
					}
					if (mount.persistent) {
						touchCacheFile(file);
					}
					if (trunc && writable && file.size > 0) {
						opfsBeforeChange(file);
						file.handle.truncate(mount.headerSize);
						file.size = 0;
						mtimeByPath.set(normalized, Date.now());
					}
				} catch (error) {
					callback(opfsIOError('open', error));
					return;
				}
				file.refs++;
				if (writable) {
					file.writers++;
				}
				fd = nextFD++;
				fdTable.set(fd, { path: normalized, position: append ? file.size : 0, isDir: false, writable: writable, append: append, opfs: file });
				callback(null, fd);
				return;
			}

			var stats = statForPath(normalized);
			if (!stats) {
				if (!create) {
					callback(fsError('ENOENT', 'file not found'));
					return;
				}
				writeVirtualFile(normalized, new Uint8Array(0));
				stats = statForPath(normalized);
			} else if (exclusive && create) {
				callback(fsError('EEXIST', 'file exists'));
				return;
			}
			if (stats.isDirectory()) {
				if (writable) {
					callback(fsError('EISDIR', 'is a directory'));
					return;
				}
				fd = nextFD++;
				fdTable.set(fd, { path: normalized, position: 0, isDir: true, writable: false, append: false });
				callback(null, fd);
				return;
			}
			if (trunc && writable) {
				fileData.set(normalized, new Uint8Array(0));
				mtimeByPath.set(normalized, Date.now());
				schedulePersistWrite(normalized);
			}
			fd = nextFD++;
			fdTable.set(fd, {
				path: normalized,
				position: append ? (fileData.get(normalized) || new Uint8Array(0)).length : 0,
				isDir: false,
				writable: writable,
				append: append,
				dirty: false
			});
			callback(null, fd);
		},
		close: function (fd, callback) {
			var entry = fdTable.get(fd);
			fdTable.delete(fd);
			if (entry && entry.opfs) {
				try {
					opfsCloseFile(entry.opfs, entry.writable);
				} catch (error) {
					callback(opfsIOError('close', error));
					return;
				}
			} else if (entry && entry.dirty && fileData.has(entry.path)) {
				schedulePersistWrite(entry.path);
			}
			callback(null);
		},
		fstat: function (fd, callback) {
			var entry = fdTable.get(fd);
			if (!entry) {
				callback(fsError('EBADF', 'bad file descriptor'));
				return;
			}
			if (entry.opfs) {
				callback(null, createStats(entry.path, false, entry.opfs.size));
				return;
			}
			var stats = statForPath(entry.path);
			if (!stats) {
				callback(fsError('ENOENT', 'file not found'));
				return;
			}
			callback(null, stats);
		},
		stat: function (path, callback) {
			var stats = statForPath(path);
			if (!stats) {
				callback(fsError('ENOENT', 'path not found'));
				return;
			}
			callback(null, stats);
		},
		lstat: function (path, callback) {
			this.stat(path, callback);
		},
		readdir: function (path, callback) {
			var children = directoryEntries.get(normalizePath(path));
			if (!children) {
				callback(fsError('ENOENT', 'directory not found'));
				return;
			}
			callback(null, Array.from(children.values()).sort());
		},
		read: function (fd, buffer, offset, length, position, callback) {
			var entry = fdTable.get(fd);
			if (!entry) {
				callback(fsError('EBADF', 'bad file descriptor'));
				return;
			}
			if (entry.isDir) {
				callback(fsError('EISDIR', 'is a directory'));
				return;
			}
			var start = position != null ? position : entry.position;
			var readBytes;
			if (entry.opfs) {
				try {
					readBytes = entry.opfs.handle.read(buffer.subarray(offset, offset + length), { at: start + entry.opfs.mount.headerSize });
				} catch (error) {
					callback(opfsIOError('read', error));
					return;
				}
				if (position == null) {
					entry.position = start + readBytes;
				}
				callback(null, readBytes, buffer);
				return;
			}
			var bytes = fileData.get(entry.path);
			if (!bytes) {
				callback(fsError('ENOENT', 'file not found'));
				return;
			}
			var end = Math.min(start + length, bytes.length);
			readBytes = Math.max(0, end - start);
			buffer.set(bytes.subarray(start, end), offset);
			if (position == null) {
				entry.position = end;
			}
			callback(null, readBytes, buffer);
		},
		chmod: function (_path, _mode, callback) { callback(null); },
		chown: function (_path, _uid, _gid, callback) { callback(null); },
		fchmod: function (_fd, _mode, callback) { callback(null); },
		fchown: function (_fd, _uid, _gid, callback) { callback(null); },
		fsync: function (fd, callback) {
			var entry = fdTable.get(fd);
			if (entry && entry.opfs) {
				try {
					entry.opfs.handle.flush();
				} catch (error) {
					callback(opfsIOError('fsync', error));
					return;
				}
			}
			callback(null);
		},
		ftruncate: function (fd, len, callback) {
			var entry = fdTable.get(fd);
			if (!entry || entry.isDir || !entry.writable) {
				callback(fsError('EBADF', 'bad file descriptor'));
				return;
			}
			var length = Math.max(0, len || 0);
			if (entry.opfs) {
				try {
					opfsBeforeChange(entry.opfs);
					entry.opfs.handle.truncate(length + entry.opfs.mount.headerSize);
				} catch (error) {
					callback(opfsIOError('ftruncate', error));
					return;
				}
				entry.opfs.size = length;
				mtimeByPath.set(entry.path, Date.now());
				callback(null);
				return;
			}
			var existing = fileData.get(entry.path);
			if (!existing) {
				callback(fsError('ENOENT', 'file not found'));
				return;
			}
			fileData.set(entry.path, truncateFileBytes(existing, length));
			mtimeByPath.set(entry.path, Date.now());
			entry.dirty = true;
			callback(null);
		},
		lchown: function (_path, _uid, _gid, callback) { callback(null); },
		link: function (_path, _link, callback) { callback(fsError('EROFS', 'read-only filesystem')); },
		mkdir: function (path, _perm, callback) {
			ensureDir(path);
			callback(null);
		},
		readlink: function (_path, callback) { callback(fsError('EINVAL', 'not a symlink')); },
		rename: function (from, to, callback) {
			var src = normalizePath(from);
			var dst = normalizePath(to);
			var srcMount = opfsMountFor(src);
			if (srcMount !== opfsMountFor(dst)) {
				callback(fsError('EXDEV', 'cannot rename across the OPFS mount boundary'));
				return;
			}
			if (directoryEntries.has(dst)) {
				callback(fsError('EISDIR', 'destination is a directory'));
				return;
			}
			if (srcMount) {
				var file = srcMount.files.get(src);
				if (!file) {
					callback(fsError('ENOENT', 'file not found'));
					return;
				}
				try {
					var replaced = srcMount.files.get(dst);
					if (replaced && replaced !== file) {
						opfsForgetFile(dst, replaced);
					}
					srcMount.files.delete(src);
					mtimeByPath.delete(src);
					var srcChildren = directoryEntries.get(dirname(src));
					if (srcChildren) {
						srcChildren.delete(basename(src));
					}
					mtimeByPath.set(dirname(src), Date.now());
					file.path = dst;
					srcMount.files.set(dst, file);
					ensureDir(dirname(dst));
					directoryEntries.get(dirname(dst)).add(basename(dst));
					mtimeByPath.set(dst, Date.now());
					mtimeByPath.set(dirname(dst), Date.now());
					if (srcMount.persistent && file.complete) {
						// The next visit finds the file under its new path.
						file.usedAt = Date.now();
						writeCacheHeader(file, true);
						file.handle.flush();
					}
				} catch (error) {
					callback(opfsIOError('rename', error));
					return;
				}
				callback(null);
				return;
			}
			var bytes = fileData.get(src);
			if (!bytes) {
				callback(fsError('ENOENT', 'file not found'));
				return;
			}
			if (fileData.has(dst)) {
				deleteVirtualFile(dst);
			}
			// The buffer moves to the new name; nothing else refers to it
			// once the old name is removed.
			writeVirtualFile(dst, bytes);
			deleteVirtualFile(src);
			schedulePersistWrite(dst);
			callback(null);
		},
		rmdir: function (path, callback) {
			var normalized = normalizePath(path);
			var children = directoryEntries.get(normalized);
			if (!children || children.size > 0) {
				callback(fsError('ENOTEMPTY', 'directory not empty'));
				return;
			}
			directoryEntries.delete(normalized);
			mtimeByPath.delete(normalized);
			var parentChildren = directoryEntries.get(dirname(normalized));
			if (parentChildren) {
				parentChildren.delete(basename(normalized));
			}
			mtimeByPath.set(dirname(normalized), Date.now());
			callback(null);
		},
		symlink: function (_path, _link, callback) { callback(fsError('EROFS', 'read-only filesystem')); },
		truncate: function (_path, _length, callback) { callback(fsError('EROFS', 'read-only filesystem')); },
		unlink: function (path, callback) {
			var normalized = normalizePath(path);
			var mount = opfsMountFor(normalized);
			if (mount) {
				var file = mount.files.get(normalized);
				if (!file) {
					callback(directoryEntries.has(normalized) ? fsError('EISDIR', 'is a directory') : fsError('ENOENT', 'file not found'));
					return;
				}
				try {
					opfsForgetFile(normalized, file);
				} catch (error) {
					callback(opfsIOError('unlink', error));
					return;
				}
				callback(null);
				return;
			}
			if (!fileData.has(normalized)) {
				callback(fsError('ENOENT', 'file not found'));
				return;
			}
			deleteVirtualFile(normalized);
			callback(null);
		},
		utimes: function (_path, _atime, _mtime, callback) { callback(null); }
	};
}

/* ---------- Runtime zip download and extraction ---------- */

// The runtime is a 192 MB wasm module in a 42 MB zip. Every full copy of it
// the worker holds adds to the tab's memory, and iOS Safari ends a tab whose
// memory passes its limit, so this code avoids holding copies: the download is
// kept as a Blob, the zip is read in small slices of it, and aer.wasm is
// decompressed as a stream straight into WebAssembly.instantiateStreaming,
// which compiles it as the bytes arrive.

// fetchZipWithProgress downloads url into a Blob, reporting the bytes
// received. The chunks are not joined into one array; the Blob is built from
// them and they are released.
function fetchZipWithProgress(url, onProgress) {
	return fetch(url, { headers: { Accept: 'application/octet-stream' } }).then(function (res) {
		if (!res.ok) {
			throw new Error('HTTP ' + res.status + ' while downloading ' + url);
		}
		var total = parseInt(res.headers.get('Content-Length') || '0', 10);
		if (!res.body || !res.body.getReader) {
			return res.blob();
		}
		var reader = res.body.getReader();
		var chunks = [];
		var received = 0;
		function pump() {
			return reader.read().then(function (step) {
				if (step.done) {
					var blob = new Blob(chunks);
					chunks = null;
					return blob;
				}
				chunks.push(step.value);
				received += step.value.length;
				if (onProgress) {
					onProgress(received, total);
				}
				return pump();
			});
		}
		return pump();
	});
}

function readBlobBytes(blob, start, end) {
	return blob.slice(start, end).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
}

// readZipEntries lists the entries of zipBlob from their local file headers.
// Each entry's data is a slice of the Blob, so listing copies no file data.
function readZipEntries(zipBlob) {
	var entries = [];
	function next(offset) {
		if (offset + 30 > zipBlob.size) {
			return Promise.resolve(entries);
		}
		return readBlobBytes(zipBlob, offset, offset + 30).then(function (header) {
			var view = new DataView(header.buffer);
			if (view.getUint32(0, true) !== 0x04034b50) {
				return entries;
			}
			var generalPurposeBits = view.getUint16(6, true);
			var compressionMethod = view.getUint16(8, true);
			var compressedSize = view.getUint32(18, true);
			var fileNameLength = view.getUint16(26, true);
			var extraLength = view.getUint16(28, true);
			if ((generalPurposeBits & 0x08) !== 0) {
				throw new Error('Unsupported wasm zip: data descriptor entries');
			}
			if (compressionMethod !== 0 && compressionMethod !== 8) {
				throw new Error('Unsupported wasm zip: compression method ' + compressionMethod);
			}
			var fileNameStart = offset + 30;
			var dataStart = fileNameStart + fileNameLength + extraLength;
			var dataEnd = dataStart + compressedSize;
			if (dataEnd > zipBlob.size) {
				throw new Error('Invalid wasm zip: truncated entry');
			}
			return readBlobBytes(zipBlob, fileNameStart, fileNameStart + fileNameLength).then(function (nameBytes) {
				entries.push({
					name: decoder.decode(nameBytes).replace(/\\/g, '/').split('/').pop(),
					method: compressionMethod,
					data: zipBlob.slice(dataStart, dataEnd)
				});
				return next(dataEnd);
			});
		});
	}
	return next(0);
}

// zipEntryStream returns the uncompressed contents of entry as a stream.
function zipEntryStream(entry) {
	var stream = entry.data.stream();
	return entry.method === 0 ? stream : stream.pipeThrough(new DecompressionStream('deflate-raw'));
}

// findWasmRuntime returns the aer.wasm entry, still compressed, and the
// source of wasm_exec.js.
function findWasmRuntime(zipBlob) {
	return readZipEntries(zipBlob).then(function (entries) {
		var wasmEntry = null;
		var wasmExecEntry = null;
		entries.forEach(function (entry) {
			if (entry.name === 'aer.wasm' || entry.name === 'aer-web.wasm') {
				wasmEntry = entry;
			} else if (entry.name === 'wasm_exec.js') {
				wasmExecEntry = entry;
			}
		});
		if (!wasmEntry || !wasmExecEntry) {
			throw new Error('Wasm zip missing aer.wasm or wasm_exec.js');
		}
		return new Response(zipEntryStream(wasmExecEntry)).text().then(function (wasmExecSource) {
			return { wasmEntry: wasmEntry, wasmExecSource: wasmExecSource };
		});
	});
}

// instantiateWasmEntry decompresses entry into WebAssembly.instantiateStreaming,
// so the uncompressed module is never held as one ArrayBuffer. Browsers
// without instantiateStreaming get the module as an ArrayBuffer instead.
function instantiateWasmEntry(entry, importObject) {
	var response = new Response(zipEntryStream(entry), { headers: { 'Content-Type': 'application/wasm' } });
	if (typeof WebAssembly.instantiateStreaming === 'function') {
		return WebAssembly.instantiateStreaming(response, importObject);
	}
	return response.arrayBuffer().then(function (bytes) {
		return WebAssembly.instantiate(bytes, importObject);
	});
}

function waitForGlobal(name, timeoutMs) {
	var startedAt = Date.now();
	return new Promise(function (resolve, reject) {
		(function poll() {
			if (typeof self[name] === 'function') {
				resolve();
				return;
			}
			if (Date.now() - startedAt > timeoutMs) {
				reject(new Error(name + ' did not appear after go.run()'));
				return;
			}
			setTimeout(poll, 50);
		})();
	});
}

/* ---------- Worker protocol ---------- */

// The runtime's WebAssembly memory, once the module is instantiated.
var wasmMemory = null;

// wasmMemoryMb is the size of the runtime's WebAssembly memory in MB, or 0
// before the module is instantiated. Messages carry it so that the page can
// report it (see ?report=1 in index.html).
function wasmMemoryMb() {
	return wasmMemory ? Math.round(wasmMemory.buffer.byteLength / 1048576) : 0;
}

// zipBytes is the size of the downloaded zip; the message that follows the
// download carries it.
function progress(stage, detail, zipBytes) {
	var message = { type: 'progress', stage: stage, detail: detail || '', memoryMb: wasmMemoryMb() };
	if (zipBytes) {
		message.zipBytes = zipBytes;
	}
	self.postMessage(message);
}

// The size of a download in megabytes of 1,000,000 bytes, as file sizes are
// usually stated. Memory sizes in this worker are in units of 1,048,576 bytes.
function downloadMb(bytes) {
	return Math.round(bytes / 1000000);
}

function startRuntime(init) {
	if (typeof init.cwd === 'string' && init.cwd.charAt(0) === '/') {
		cwdPath = normalizePath(init.cwd);
	}
	// Opening the OPFS handles overlaps the download. The mounts decide
	// where the runtime puts its databases and its cache, and which saved
	// files are read into memory, so both are settled before the runtime
	// starts.
	var mountReady = initMounts(init).then(loadPersistentCache);
	progress('download', 'Fetching the aer runtime…');
	return fetchZipWithProgress(init.zipUrl, function (received, total) {
		progress('download', total > 0
			? 'Fetching the aer runtime… ' + downloadMb(received) + ' / ' + downloadMb(total) + ' MB'
			: 'Fetching the aer runtime… ' + downloadMb(received) + ' MB');
	}).then(function (zipBlob) {
		progress('extract', 'Unpacking the runtime…', zipBlob.size);
		return findWasmRuntime(zipBlob);
	}).then(function (runtime) {
		return mountReady.then(function () { return runtime; });
	}).then(function (runtime) {
		progress('boot', 'Starting the wasm VM…');
		(0, eval)(runtime.wasmExecSource);
		installNodeShims();

		(init.files || []).forEach(function (file) {
			writeVirtualFile(file.path, encoder.encode(file.content));
		});

		var go = new self.Go();
		go.env = Object.assign({}, go.env || {}, runtimeEnv());
		if (cacheDirEnv()) {
			// aer's cache then goes to OPFS in place of /cache, which is
			// held in this worker's memory: 67 MB after a first visit,
			// plus the buffers a file passes through while it is written.
			go.env.AER_CACHE_DIR = cacheDirEnv();
		}
		if (init.report) {
			// The runtime then prints a line with its heap sizes for each
			// collection it waits for, which gives the page a message to
			// report about every 64 MiB of allocation.
			go.env.AER_WASM_GC_DEBUG = '1';
		}
		return instantiateWasmEntry(runtime.wasmEntry, go.importObject).then(function (result) {
			wasmMemory = result.instance.exports.mem || null;
			go.run(result.instance);
			return waitForGlobal('aerExec', 10000);
		});
	}).then(function () {
		var version = typeof self.aerWasmVersion === 'function' ? self.aerWasmVersion() : 'dev';
		runtimeEvents = runtimeEventsVersion();
		self.postMessage({ type: 'ready', version: version, opfs: opfsStatus(), memoryMb: wasmMemoryMb(), cache: cacheStatus(), events: runtimeEvents });
	});
}

function writeFiles(files) {
	(files || []).forEach(function (file) {
		if (file.content === null) {
			if (fileData.has(normalizePath(file.path))) {
				deleteVirtualFile(file.path);
			}
			return;
		}
		writeVirtualFile(file.path, encoder.encode(file.content));
	});
}

self.onmessage = function (event) {
	var message = event.data || {};

	if (message.type === 'init') {
		if (!runtimeReady) {
			runtimeReady = startRuntime(message).catch(function (error) {
				self.postMessage({ type: 'error', message: String(error && error.message || error) });
				throw error;
			});
		}
		return;
	}

	// Exercise pages send the learner's files with each request. Writing
	// them before the request runs means the request always sees the
	// files that belong to it.
	writeFiles(message.files);

	if (message.type === 'test') {
		var testId = message.id;
		if (!runtimeReady) {
			self.postMessage({ type: 'test-done', id: testId, response: { error: 'runtime is not initialized' } });
			return;
		}
		runtimeReady.then(function () {
			self.aerEmitTestResult = function (json) {
				self.postMessage({ type: 'test-result', id: testId, test: JSON.parse(json) });
			};
			forwardEvents(testId);
			// aerRunTests returns its JSON synchronously, not a Promise.
			var raw = self.aerRunTests(JSON.stringify(requestWithEvents(message.request, testId)));
			self.postMessage({ type: 'test-done', id: testId, response: JSON.parse(raw), memoryMb: wasmMemoryMb() });
		}).catch(function (error) {
			self.postMessage({ type: 'test-done', id: testId, response: { error: String(error && error.message || error) } });
		});
		return;
	}

	if (message.type === 'run') {
		var id = message.id;
		if (!runtimeReady) {
			self.postMessage({ type: 'result', id: id, response: { error: 'runtime is not initialized' } });
			return;
		}
		runtimeReady.then(function () {
			forwardEvents(id);
			if (runtimeEvents) {
				// The System.debug lines arrive as apex.debug events.
				delete self.aerEmitDebugLine;
			} else {
				self.aerEmitDebugLine = function (line) {
					self.postMessage({ type: 'debug', id: id, line: line });
				};
			}
			return Promise.resolve(self.aerExec(JSON.stringify(requestWithEvents(message.request, id)))).then(function (raw) {
				var response;
				try {
					response = JSON.parse(raw);
				} catch (_error) {
					response = { error: 'unparseable runtime response' };
				}
				self.postMessage({ type: 'result', id: id, response: response, memoryMb: wasmMemoryMb() });
			});
		}).catch(function (error) {
			self.postMessage({ type: 'result', id: id, response: { error: String(error && error.message || error) } });
		});
	}
};
