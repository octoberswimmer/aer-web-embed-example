# Embedding the aer js/wasm runtime in a web page

aer is built for the browser as well as for the command line. The browser build is a
WebAssembly (wasm) binary that runs in a Web Worker and executes Apex in the visitor's
browser tab, against an in-memory org with the standard objects. No Salesforce org is
needed, nothing is installed, and the code is never sent to a server.

The [Apex playground](https://aertest.com/play/) on aertest.com works this way, and
this repository is a sample exercise page built the same way. Any site can do the same
with static hosting. This document describes the sample, the steps to build your own
page, the request and response formats, and three ways to check a learner's solution:
anonymous Apex with appended assertions, classes and triggers with assertions, and test
classes.

Use the latest stable aer release, currently **v1.6.35**. Every exercise of the sample
was run against v1.6.35 in Chrome and in WebKit on 2026-12-07, and the figures below
were measured with it that day.

Releases before v1.6.34 do not run in Safari on iPhone (see
[Phones and tablets](#phones-and-tablets)) and do not deliver output as typed events
(see [Output events](#output-events)).

## The sample application

The sample page has three exercises, one for each way of checking a solution:

| Exercise | Learner writes | How the page checks it |
| --- | --- | --- |
| 1. Anonymous Apex | Anonymous Apex that inserts three Accounts | Assertions appended to the learner's code, run through `aerExec` |
| 2. Write tests | A test class for a provided `Discount` class | `aerRunTests` runs the learner's tests against `Discount`, where they must pass, then against a broken copy, where at least one must fail |
| 3. Trigger on Account | A `before insert` trigger on Account | Anonymous Apex that inserts Accounts and checks the trigger's changes, run through `aerExec` with the trigger in `sourcePaths` |

The sample is two files:

- [`index.html`](index.html): the page. All of its JavaScript is in one script at the
  bottom. The exercises are the `EXERCISES` array; each has a task, starter code, a
  reference solution, and its checks. `buildSteps` turns an exercise and the learner's
  code into the worker messages that check it, and `judgeStep` turns each response
  into pass or fail.
- [`aer-worker.js`](aer-worker.js): the Web Worker that downloads and runs the runtime.
  Copy it as it is.

Below the results, the page keeps a runtime log. It lists the startup stages with the
time since the page loaded: the runtime download, with its size and how long it
took (about 0.1 s when the browser's cache has it), unpacking, starting the wasm VM, the
aer version, whether `/tmp` is on OPFS, and where aer's cache is kept. It then lists
each warm-up and run with its duration and result, and every line the runtime prints,
unfiltered. The output under the editor shows only what concerns the learner's code.

The page also detects a load that the browser ended while the runtime was busy, which is
what Safari on iPhone does (see [Phones and tablets](#phones-and-tablets)). The page stores
a record under the `aer-example-boot` key in `localStorage` when the worker reports that
the wasm VM is starting, keeps it through the two warm-ups that follow, and writes it
again at the start of each run. It removes the record when the runtime is idle or reports
an error. If the page loads and finds a record less than ten minutes old, it does not
start the runtime. It says whether the browser closed the page during the start, the
warm-up or a run, and shows a "Load the runtime again" button. Safari reloads a page it
closed once and shows "A problem repeatedly occurred" when the reload is closed too; the
notice replaces that second attempt.

### Deploying to Heroku

The repository runs on Heroku with the nginx buildpack, which serves it over HTTPS, so
OPFS is available on devices that load it from there:

```
heroku buildpacks:set heroku-community/nginx
git push heroku main
```

`Procfile` starts the buildpack's `bin/start-nginx-static`, which renders
`config/nginx.conf.erb`. The configuration redirects HTTP to HTTPS and serves only
`index.html` and `aer-worker.js` from the top of the repository, and
`memory-limit.html`, `aer_local.zip` and `aer.wasm` when they are there; every other
path, including this README and the tests, returns 404. Those files are sent with
`Cache-Control: no-cache`, so a browser checks for a newer copy on each load.

Loading the page with `?report=1` makes it request `/mark?…` from its own server as the
runtime starts and runs: at each stage change, and otherwise at most once a second. Each
request carries the seconds since the page loaded (`t`), the size of the runtime's
WebAssembly memory in MB (`mb`) and the stage (`s`); nginx answers 204. The Heroku router
logs the query string, so `heroku logs` shows how far the page got on a device that
closed it:

```
path="/mark?n=hkiw3&t=10.4&mb=471&s=warm-up-anonymous"
path="/mark?n=hkiw3&t=11.5&mb=471&s=warm-up-anonymous-done"
```

In this mode the worker also sets `AER_WASM_GC_DEBUG=1`, so the runtime prints a line for
each collection it waits for, and each line gives the page something to report.

The worker keeps aer's cache on OPFS between visits when it can (see
[Where the worker stores data](#where-the-worker-stores-data)). Two URL parameters choose
another place, for comparison: `?cache=temporary` puts the cache in the worker's own OPFS
directory, which is removed after the worker ends, and `?cache=memory` keeps it in the
worker's memory and saves it to IndexedDB, which is what the worker does without OPFS.

`aer_local.zip` is the name for a runtime build that tests a change before it is
released. The repository holds none. A zip of that name is served when it is committed
to the branch that is pushed, and the page loads it only with
`?wasmZip=/aer_local.zip`. `memory-limit.html` and `aer.wasm` are not in the repository
either: the first is a test page that fills memory until the browser closes it, to find
the limit of a device, and it can compile the second, an unpacked module.

### Testing the sample

```
npm test
```

The tests check the page's markup hooks, the worker's message handling, its OPFS mount
and its cache mount (against an in-memory stand-in for OPFS),
the request each exercise builds, and how responses become pass or fail. When the `aer`
CLI is on `PATH`, they also run every exercise's solution (which must pass its checks)
and starter code (which must fail) through it. Run them after changing an exercise or
the runtime version.

## How the pieces fit

```
your page ──postMessage──▶ aer-worker.js (Web Worker, served from your site)
                              │
                              ├─ downloads aer_web_wasm_<version>.zip
                              │  from aer-web.octoberswimmer.com
                              ├─ keeps the zip as a Blob, decompresses aer.wasm from it
                              │  into WebAssembly.instantiateStreaming, and starts the
                              │  Go runtime
                              ├─ keeps an in-memory file system for your Apex source
                              ├─ mounts /tmp on the browser's origin private file system
                              │  (OPFS), where the runtime builds its databases
                              ├─ keeps aer's cache (the database templates) on OPFS
                              │  between visits
                              └─ calls aerExec (anonymous Apex) or aerRunTests (test classes)
your page ◀──postMessage── progress, debug and log lines, results
```

### Where the worker stores data

| Path | Stored in | Contents |
| --- | --- | --- |
| `/workspace/...` | Worker memory | The source files your page sends. |
| `/tmp` | OPFS | The SQLite databases the runtime builds for each run: the org template and one copy per test. |
| `/cache-opfs` | OPFS, kept between visits | aer's cache: the database templates, their schema snapshots and the parsed sources, so the next visit skips building them. |
| `/cache` | Worker memory, saved to IndexedDB | aer's cache when OPFS is not available, and aer's data directory (`/cache/data`). |

The OPFS mount is what lets a large project run. Without it, the databases are held in
wasm memory, which is limited to 4 GiB, and a project with hundreds of classes runs out.
The worker sets the `AER_WASM_OPFS_DIR` environment variable only when the mount
succeeds; the runtime then builds its databases there and prints
`aer: WebAssembly memory is limited to 4 GiB; building test databases on disk in
/tmp/aer-spill-...`. The runtime delivers the line as a `runtime.notice` event with the
code `databases-on-disk` (see [Output events](#output-events)), and the page shows it in
the runtime log and keeps it out of the output under the editor. When OPFS is not
available, the worker leaves the
variable unset and the runtime keeps its databases in memory, which is enough for
exercise-sized code.

In WebKit, `navigator.storage.getDirectory()` failed with `UnknownError` in a temporary
browser profile (Playwright's default) and worked in a profile stored on disk, where the
mount opened its 64 handles. Safari's Private Browsing windows may also lack OPFS; that
was not tested. In both cases the runtime falls back to memory.

Each worker uses its own directory under `aer-tmp/` in the origin's OPFS and holds a
lock file open while it runs. A worker that starts later deletes the directories of
workers that have exited, so OPFS does not fill up across visits.

The `/tmp` mount is a port of the mount in aer's VS Code web extension.

### The cache mount

aer's cache is 30 MB after a first visit: a database template of 8.9 MB, its 20.6 MB
schema snapshot, and small files of parsed sources and hashes. The worker sets
`AER_CACHE_DIR` to `/cache-opfs/aer`, which is a second OPFS mount whose files keep
their paths and contents between visits. A later visit loads the
template the first visit built, and none of the cache is in the worker's memory.

Go's file system calls must be answered before they return, and OPFS can only open a
file asynchronously, so the worker opens a fixed pool of 96 files in the OPFS directory
`aer-cache-v1` before the runtime starts and assigns them to paths as the runtime
creates files. Each pool file starts with a 1,024-byte header that holds the path, a
flag that says the contents are complete, and the time the file was last opened; the
contents follow the header.

| Case | What the worker does |
| --- | --- |
| The page is closed while a cache file is being written | The header is written when the last descriptor open for writing closes, and is marked incomplete before the contents change again. The next visit discards a file without a complete header. Files that were finished are kept. |
| Two tabs of the site are open | A sync access handle is exclusive. The first worker holds a handle on a lock file in the directory; a worker that cannot open the lock file puts its cache in its own directory under `/tmp`, which is removed after it ends. WebKit reports the held lock as `InvalidStateError` and Chromium as `NoModificationAllowedError`; the worker accepts both. |
| All 96 files are in use | A file that is not open is removed: the one opened longest ago among the files under 1 MiB, or among all files when there are no small ones. The small files are parsed sources and hashes, and a run adds about two; the large files are the template and its snapshot, which take about 10 s to build. |
| The cache holds more than 512 MB when the worker starts | Files are removed, the one opened longest ago first, until the rest is under the limit. |
| OPFS is not available | The cache is under `/cache`, in the worker's memory, and is saved to IndexedDB after each run. |

When the cache is on OPFS, the worker deletes the copies of aer's cache that an earlier
version of this page saved to IndexedDB, without reading them.

Measured in WebKit on a Linux desktop with one browser profile, the zip
served from the same machine:

| | First visit | Later visits |
| --- | --- | --- |
| Both warm-ups finished after | 15.4 s | 9.1 to 9.2 s |
| WebAssembly memory after both warm-ups | 467 MB | 473 to 474 MB |
| Cache files in the worker's memory | under 1 MB | under 1 MB |

## Requirements

| Item | Detail |
| --- | --- |
| Hosting | Static files only, over HTTPS (or from `localhost` during development). The worker script must be served from the same origin as the page, because browsers only start Web Workers from same-origin scripts. OPFS is only available in secure contexts; on plain HTTP the runtime falls back to memory. |
| Download | 42 MB zip, on the first visit. The release server sends `Access-Control-Allow-Origin: *`, `ETag`, and `Last-Modified`, and answers a request carrying the `ETag` with `304 Not Modified`. Later visits load the zip from the browser's HTTP cache: in Chrome the second load took 80 ms and sent no request. |
| Memory | In WebKit the page's process holds about 1.2 GB while the runtime starts, 1.1 GB once it is ready, and up to 1.4 GB during the warm-ups. See [Phones and tablets](#phones-and-tablets). |
| Browser features | WebAssembly, Web Workers, and `DecompressionStream('deflate-raw')`: Chrome and Edge 103+, Firefox 113+, Safari 16.4+. OPFS sync access handles are in the same versions. The worker uses `WebAssembly.instantiateStreaming` when the browser has it, which all of these versions do. |
| HTTP headers | None. The runtime does not use `SharedArrayBuffer`, so the page does not need `Cross-Origin-Opener-Policy` or `Cross-Origin-Embedder-Policy`. |

### Phones and tablets

Releases before v1.6.34 do not run in Safari on iPhone: Safari closes the page at
"Starting the wasm VM", reloads it once, and then shows "A problem repeatedly occurred".
iOS closes a page that uses more memory than the system allows it, which is about
1.55 GB on the iPhone this was reported from.

Releases from v1.6.34 on use less memory. None has been loaded on an iPhone yet. A build
made while those changes were developed ran on an iPhone on 2026-12-06: the start, both
warm-ups and an anonymous Apex run completed. That build used more WebAssembly memory
than the releases do (595 MB after the warm-ups; v1.6.35 reaches 467 to 474 MB in
WebKit on a Linux desktop). It ran only with both of these:

- The page is loaded over HTTPS, so that OPFS is available and the databases are not in
  WebAssembly memory.
- aer's cache is on OPFS. With the cache in the worker's memory, Safari closed the page
  near the end of the test warm-up. The cache was then in the worker's own OPFS
  directory, which is what `?cache=temporary` selects now; the cache mount that keeps
  its files between visits was written afterwards and has not been loaded on an iPhone
  yet.

These are the highest memory figures of WebKit's page process in each stage of a first
visit, in Playwright's WebKit (the engine Safari uses) on a Linux desktop:

| Stage | Memory |
| --- | --- |
| Download finished | 470 MB |
| Starting the wasm VM (compiling the module) | 1.3 GB |
| Runtime ready | 1.1 GB |
| During the warm-ups | 1.2 to 1.4 GB |

Most of the memory at startup is the compiled module: `aer.wasm` has 114 MiB of code in
100,722 functions, 69 MiB of data, and an initial linear memory of 72 MiB. The worker
streams `aer.wasm` from the zip into `WebAssembly.instantiateStreaming`, so that it
holds neither the zip nor the uncompressed 192 MB module as an array.

The worker starts the runtime with three settings that make it collect garbage sooner
(`MEMORY_ENV` in `aer-worker.js`): `GOGC`, `AER_STARTUP_GC_PERCENT` and
`AER_WASM_GC_BYTES`. WebAssembly memory never shrinks, so the largest heap the runtime
reaches stays allocated for the life of the page. Copy the settings with the worker.
These are the sizes of the WebAssembly memory after both warm-ups in WebKit:

| | Databases on OPFS | Databases in memory |
| --- | --- | --- |
| Runtime defaults, first visit | 741 MB | 812 MB |
| Runtime defaults, later visit | 722 MB | 736 MB |
| With the settings, first visit | 467 MB | 509 MB |
| With the settings, later visit | 473 to 474 MB | 527 to 533 MB |

With the runtime's defaults the page's process reached 1.45 to 1.6 GB.

Without the cache mount (no OPFS, or `?cache=memory`), the cache files under `/cache`
are held in the worker's JavaScript memory, and that memory counts toward the same
limit: 30 MB after a first visit. The worker keeps one buffer of exactly the file's
length for each cache file and gives the same buffer to the IndexedDB save.

iPads were not tested.

## Step 1: Copy the worker

Copy [`aer-worker.js`](aer-worker.js) from this repository and serve it from your
site. The worker accepts these messages:

| Message | Fields | What it does |
| --- | --- | --- |
| `init` | `zipUrl`, `cwd`, `cache` | Downloads the runtime, mounts OPFS, and starts the runtime. `cwd` is the working directory in the virtual file system. `cache` is optional: `'temporary'` or `'memory'` keeps aer's cache somewhere other than the cache mount. |
| `run` | `id`, `request`, `files` | Writes `files`, then runs anonymous Apex through `aerExec`. |
| `test` | `id`, `request`, `files` | Writes `files`, then runs `@IsTest` methods through `aerRunTests`. |

`files` is a list of `{ path, content }`. A `content` of `null` deletes the file.

And sends these:

| `type` | Fields | When |
| --- | --- | --- |
| `progress` | `stage`, `detail`, `zipBytes` | While the zip downloads (`detail` includes MB received), unpacks, and starts. The `extract` message, which follows the download, carries the size of the zip in `zipBytes`; the page states it in its footer. |
| `ready` | `version`, `opfs`, `cache`, `events` | The runtime accepts requests. `events` is the version of the output events the runtime emits, or 0 when it has none (releases before v1.6.34). `opfs` is `{ mounted: true, path: '/tmp', handles: 64 }` or `{ mounted: false, reason: '...' }`. `cache` is `{ mode: 'persistent', files, bytes }`, where the counts are what earlier visits left, or `{ mode: 'temporary' or 'memory', reason: '...' }`. |
| `event` | `id`, `event` | One piece of the output of the request with that `id`, with a type. Sent only by a runtime with output events; see [Output events](#output-events). |
| `stdout` | `stream`, `line` | A line the runtime wrote to its standard output (`stream: 'stdout'`) or standard error (`stream: 'stderr'`). With a runtime that has output events these are diagnostics of the runtime itself: the `[memory/wasm]` lines of its memory allocator and what the Go runtime prints if it stops. A runtime without events also prints here the `System.debug` output and caught exceptions of test runs, when asked to (see Step 4), among its own lines. |
| `debug` | `id`, `line` | One `System.debug` line from the `run` with that `id`, sent while it runs. Sent only for a runtime without output events; with events the line is an `apex.debug` event. |
| `result` | `id`, `response` | The `run` with that `id` finished. |
| `test-result` | `id`, `test` | One test method of the `test` with that `id` finished. |
| `test-done` | `id`, `response` | The `test` with that `id` finished. |
| `error` | `message` | The runtime failed to download or start. |

### Output events

From v1.6.34 on, the runtime can deliver each piece of a request's output as an
object with a type, so that a page does not match text to find out what a line is.
The worker asks the runtime whether it has events (`aerCapabilities()`), reports the
answer in `ready.events`, and, when it does, adds `events: 1` and `requestId` to every
request and forwards each event as an `event` message:

```json
{
  "v": 1,
  "requestId": "7",
  "type": "apex.debug",
  "severity": "info",
  "test": { "className": "DiscountTest", "methodName": "applies_the_percentage" },
  "location": { "file": "/workspace/classes/Discount.cls", "line": 3 },
  "data": { "level": "DEBUG", "message": "price 80" },
  "text": "DEBUG | price 80"
}
```

The part of `type` before the first dot is the category. The page decides by it:

| Category | Types | The sample |
| --- | --- | --- |
| `apex` | `apex.debug`, `apex.exception.caught`, `apex.limit`, `apex.job` | Shows `text` under the editor |
| `test` | `test.result`, `test.summary`, `test.class-error`, `test.tip` | Shows `test.class-error` and `test.tip` under the editor; results come from the `test-result` and `test-done` messages |
| `progress` | `progress.stage`, `progress.tests`, `progress.detail` | Runtime log only |
| `project` | `project.diagnostic`, `project.note`, `project.skipped` | Shows `project.diagnostic` under the editor |
| `runtime` | `runtime.notice`, `runtime.warning`, `runtime.memory`, `runtime.trace` | Runtime log only |
| `license` | `license.limit`, `license.notice` | Runtime log only |

Later runtimes can add types; a page handles a type it does not know by its category
and ignores fields it does not know. `text` is for display and its wording can change;
decisions belong on `type`, `code`, `test` and `data`. The full list of types and their
`data` fields is in aer's README under "Output events".

The page's rule is `showsInOutput(event)` in `index.html`. Every event also goes to the
runtime log with its type in front. With a release before v1.6.34, which has no events,
the page falls back to `isRuntimeNoise(line)`, a list
of text patterns for the lines that do not belong under the editor; that list is used
for no runtime that has events.

## Step 2: Choose a runtime release

The runtime zip URL has this form:

```
https://aer-web.octoberswimmer.com/releases/download/<version>/aer_web_wasm_<version>.zip
```

Use v1.6.35, the latest stable release. The list of releases is at
[github.com/octoberswimmer/aer-dist/releases](https://github.com/octoberswimmer/aer-dist/releases).
Pin the version in your page rather than following the newest release, so that a new aer
release cannot change how your exercises behave until you update the version and check
them.

## Step 3: Start the worker and run anonymous Apex

```js
var AER_VERSION = 'v1.6.35';
var ZIP_URL = 'https://aer-web.octoberswimmer.com/releases/download/' +
	AER_VERSION + '/aer_web_wasm_' + AER_VERSION + '.zip';

var worker = new Worker('/aer-worker.js');
worker.postMessage({ type: 'init', zipUrl: ZIP_URL, cwd: '/workspace/exercises' });

var runId = 0;
function run(code) {
	worker.postMessage({
		type: 'run',
		id: ++runId,
		request: {
			code: code,
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
			enforceGovernorLimits: true
		}
	});
}

worker.onmessage = function (event) {
	var m = event.data;
	if (m.type === 'ready') {
		// Enable the Run button.
	} else if (m.type === 'debug' && m.id === runId) {
		// Show m.line.
	} else if (m.type === 'result' && m.id === runId) {
		var r = m.response;
		if (r.error) {
			// The request could not run: r.error
		} else if (!r.compiled) {
			// Compile error: r.compileProblem
		} else if (!r.success) {
			// Uncaught exception: r.exceptionMessage, r.exceptionStackTrace
		} else {
			// Success
		}
	}
};
```

### Request fields (`aerExec`)

| Field | Type | Meaning |
| --- | --- | --- |
| `code` | string | The anonymous Apex to run. Classes declared inside it work. Required. |
| `sourcePaths` | string[] | Directories in the worker's file system that hold classes, triggers, and object metadata, laid out as in an SFDX project. |
| `timezone` | string | IANA time zone for the running user, for example `America/New_York`. Defaults to UTC. |
| `enforceGovernorLimits` | boolean | Throw `System.LimitException` when a governor limit is exceeded, as Salesforce does. Off unless set. |
| `allowCallouts` | boolean | Let HTTP callouts go out through the browser's `fetch`. The target must allow cross-origin requests. Off unless set. |
| `apiVersion` | string | API version the anonymous block and its inline classes declare, for example `"62.0"`. |
| `heapLimit` | string | Maximum Apex heap size. |
| `sandbox` | boolean | Report the org as a sandbox (`Organization.IsSandbox`). |
| `allExceptions` | boolean | Deliver every caught exception, with the class, method, and line that caught it: as `apex.exception.caught` events, or as `stdout` lines from a runtime without events. The same as `aer test --all-exceptions`. |

### Response fields

| Field | Meaning |
| --- | --- |
| `compiled` | `false` when the code did not parse or type-check; `compileProblem` then holds the message, for example `<anonymous>:1:12 Unexpected token ';'.` |
| `success` | `true` when the block ran to the end without an uncaught exception. |
| `exceptionMessage` | The uncaught exception, for example `System.AssertException: Assertion Failed: Expected 3 Accounts: Expected: 3, Actual: 2`. |
| `exceptionStackTrace` | For example `AnonymousBlock: line 8, column 1`. |
| `line`, `column` | Where the exception was thrown; `-1` when unknown. |
| `logs` | All `System.debug` lines from the run, joined with newlines. The same lines also arrive one at a time as `debug` messages. |
| `error` | The request could not run at all, for example `another anonymous Apex execution is in progress`. |

### Behavior to plan for

- **Each run starts with an empty database** containing only the standard objects'
  setup data. Records inserted in one run are gone in the next.
- **One request at a time.** A second request sent while one is running gets
  `another anonymous Apex execution is in progress`. Disable the Run button until the
  result arrives.
- **The first run takes longest**, because it builds the org template. Anonymous runs
  and test runs use the same template. The sample page
  enables Run as soon as `ready` arrives and runs both warm-ups in the background,
  one step of an exercise's own solution each. A Run click during a warm-up waits for
  it and then starts, so the learner never waits longer than the remaining warm-up
  time.
- **Queueables and other async Apex** run after the anonymous block commits, within the
  same request.

Measured times in headless Chrome 158 on a Linux desktop, running the sample page with
the zip served from the same machine (on a first visit, add the time to download 42 MB
over the visitor's connection). Other programs were running on the machine during the
measurements:

| Step | First visit | Later visit |
| --- | --- | --- |
| Page load until Run is enabled (unpack and start the runtime) | 1.2 to 1.3 s | 1.3 s |
| Anonymous warm-up (builds the org template) | 10.5 to 10.9 s | 4.8 to 4.9 s |
| Test-runner warm-up, after the anonymous warm-up | 3.4 to 3.5 s | 2.9 to 3.0 s |
| Run clicked as soon as it is enabled, until the result (waits for the anonymous warm-up) | 14.0 to 14.1 s | 8.0 to 8.1 s |
| Anonymous Apex run after the warm-up (exercises 1 and 3) | 1.5 to 1.9 s | 1.5 to 1.8 s |
| Test-writing check after both warm-ups (exercise 2: two test runs) | 5.3 s | 5.4 s |
| Test-writing check after only the anonymous warm-up | 5.9 s | |

A later visit starts faster because the zip comes from the HTTP cache and aer's cache
comes from the cache mount (see [The cache mount](#the-cache-mount)). Without OPFS the
worker saves `/cache` to IndexedDB in the background after each run; a page closed
before that finishes saves only part of it.

## Step 4: Check a learner's solution

All three approaches below return pass or fail, the failure message, and the line. The
checks run in the learner's browser, so a learner who opens the browser's developer
tools can read the checks and change the result. That is acceptable for practice
exercises, not for graded certification.

### A. Anonymous Apex: append the checks to the learner's code

Send the learner's code followed by your assertions as one block:

```js
var CHECKS = [
	"List<Account> aerCheckAccounts = [SELECT Name FROM Account ORDER BY Name];",
	"Assert.areEqual(3, aerCheckAccounts.size(), 'Insert exactly three Accounts');"
].join('\n');

worker.postMessage({
	type: 'run',
	id: ++runId,
	request: { code: learnerCode + '\n' + CHECKS, timezone: 'UTC', enforceGovernorLimits: true }
});
```

Read the result by comparing the exception's line with the number of lines the learner
wrote:

| Response | Meaning for the learner |
| --- | --- |
| `compiled: false` | Their code has a syntax or type error. Show `compileProblem`. |
| `success: false`, `line` ≤ the learner's line count | Their code threw an exception. Show `exceptionMessage`. |
| `success: false`, `line` > the learner's line count | Their code ran but a check failed. Show the assertion message. |
| `success: true` | Every check passed. |

For example, a learner who inserts 2 Accounts instead of 3 gets
`System.AssertException: Assertion Failed: Insert exactly three Accounts: Expected: 3, Actual: 2`
and their own `System.debug` output in `logs`.

Write each assertion with a message that tells the learner what was expected. Because
both pieces run in the same block, give the checks' variables names a learner will not
use, such as the `aerCheck` prefix above.

### B. Classes and triggers: write them as files, check with anonymous Apex

Send the learner's class or trigger in `files` and run your checks as anonymous Apex
with `sourcePaths` pointing at the directory. The response has the same fields as in A,
including `System.debug` output from the learner's code. Exercise 3 of the sample works
this way:

```js
var DIR = '/workspace/exercises/account-trigger/force-app';
var CHECKS = [
	"Account aerCheckBlank = new Account(Name = 'Blank');",
	"insert aerCheckBlank;",
	"Assert.areEqual('New customer', [SELECT Description FROM Account WHERE Id = :aerCheckBlank.Id].Description, 'A blank Description should become New customer');"
].join('\n');

worker.postMessage({
	type: 'run',
	id: ++runId,
	files: [{ path: DIR + '/main/default/triggers/AccountTrigger.trigger', content: learnerTrigger }],
	request: { code: CHECKS, sourcePaths: [DIR], timezone: 'UTC', enforceGovernorLimits: true }
});
```

Every assertion failure is a failed check, since none of the anonymous code is the
learner's. An exception from the learner's trigger shows in `exceptionMessage` and
`exceptionStackTrace` like any other.

- `-meta.xml` files are not required for classes and triggers.
- Use one directory per exercise, so that files from one exercise do not compile into
  another.
- Object and field metadata in the same directory (`objects/Invoice__c/...`) is read the
  same way the `aer` command line reads it, so exercises can use custom objects.

### C. Test classes: run `@IsTest` methods

Send a `test` message to run `@IsTest` methods. The test classes can be your checks, or
the learner's own tests when the exercise is to write tests. Exercise 2 of the sample
asks for tests of a provided `Discount` class and runs them twice. First against
`Discount`, where every test must pass:

```js
var DIR = '/workspace/exercises/discount-tests/force-app';

worker.postMessage({
	type: 'test',
	id: ++runId,
	files: [
		{ path: DIR + '/main/default/classes/Discount.cls', content: discountSource },
		{ path: DIR + '/main/default/classes/DiscountTest.cls', content: learnerTests }
	],
	request: { sourcePaths: [DIR], timezone: 'UTC', verbose: true }
});
```

Then against a broken copy of `Discount` that returns the discount instead of the
discounted amount, where at least one test must fail. Tests that pass against both
copies assert nothing that matters.

```js
worker.postMessage({
	type: 'test',
	id: ++runId,
	files: [{ path: DIR + '/main/default/classes/Discount.cls', content: brokenDiscountSource }],
	request: { sourcePaths: [DIR], timezone: 'UTC', verbose: true }
});
```

The worker sends one `test-result` per test method as it finishes, then `test-done` with
the full response. The response of the second run for the sample's reference tests:

```json
{
	"tests": [
		{
			"testName": "DiscountTest.applies_the_percentage",
			"className": "DiscountTest",
			"methodName": "applies_the_percentage",
			"passed": false,
			"durationMs": 106,
			"errorMessage": "System.AssertException: DiscountTest.cls:5: Assertion Failed: apply(100, 10): Expected: 90, Actual: 10\nClass.DiscountTest.applies_the_percentage: line 5, column 1 (DiscountTest.cls)",
			"file": "/workspace/exercises/discount-tests/force-app/main/default/classes/DiscountTest.cls",
			"line": 5,
			"column": 1
		},
		{
			"testName": "DiscountTest.rejects_a_percentage_over_100",
			"className": "DiscountTest",
			"methodName": "rejects_a_percentage_over_100",
			"passed": true,
			"durationMs": 1
		}
	],
	"total": 2,
	"passed": 1,
	"failed": 1,
	"error": "1 test failed"
}
```

Failed tests also carry `fileUri`, the `file` path as a `file://` URI.

Test request fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `sourcePaths` | string[] | Directories holding the code and the test classes. Required. |
| `filters` | string[] | Run only these tests, for example `["DiscountTest.applies_the_percentage"]`. |
| `timezone`, `locale`, `currency` | string | The running user's settings. |
| `sandbox` | boolean | Report the org as a sandbox. |
| `verbose` | boolean | Deliver `System.debug` output from the test methods: as `apex.debug` events, or as `stdout` lines from a runtime without events. The same as `aer test --verbose`. |
| `allExceptions` | boolean | Deliver every caught exception: as `apex.exception.caught` events, or as `stdout` lines from a runtime without events. The same as `aer test --all-exceptions`. |

- Treat `total: 0` as a failure. It means no test method ran, usually because the code
  does not compile; `error` then holds the compile error, followed by a `Tip:` paragraph
  about command-line flags that you can drop.
- `event` messages carry the `id` of their request. `stdout` lines carry no `id`; with a
  runtime that has no events, show them while a test request is running and treat them
  as belonging to it, since only one request runs at a time. The sample hides output
  during the run against the broken copy, where failures are expected.
- A failed test's `errorMessage` has the assertion message on its first line and the
  stack trace after it.

## Licensing and attribution

The aer license (`LICENSE` in the runtime zip) allows free use of the language server,
the test runner for up to 100 tests at a time, and the debugger for up to five minutes
per session. Embedding aer in a public website is outside those free uses. To license aer
for your site, contact [sales@octoberswimmer.com](mailto:sales@octoberswimmer.com).

On each page that runs aer, include a visible credit such as "Powered by aer" linking to
[aertest.com](https://aertest.com). The runtime zip also contains
`third-party-licenses.txt`, the licenses of the open-source libraries compiled into aer;
link to a copy of it from your site.
