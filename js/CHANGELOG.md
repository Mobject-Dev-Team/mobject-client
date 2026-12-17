# Changelog

## v2.7.1 - 17-12-2026

- Fixed, a large request (one sent in chunks, such as a graph holding a big image) could fail with `RESPONSE_NOT_FOUND` ("No pending or chunked response exists for this Response-Id"). mobject-server files a chunked request under its Request-Id and a pending response under its own numeric Response-Id in the same per-session store; when the two numbers matched, the pending response overwrote the request and was then disposed with it. Request ids now carry a prefix (`r1`, `r2`, ...) so they can never equal a Response-Id. Most likely just after the PLC starts, when both counters are low: on a dev runtime a 15.7 MB image failed 4 runs in a row after activation.

## v2.7.0 - 02-12-2026

- Changed, `AdsFileService.writeFile` sends 1 MB per FWRITE instead of 32 KB. Measured on a TwinCAT 3.1.4026 usermode runtime over local ADS: a 300 MB file took 26.9 s at 32 KB and 1.7 s at 1 MB (1.4 s at 4 MB; requests up to 256 MB were accepted). `chunkBytes` sets it per call.
- Added, `writeFile(path, { file: "<local path>" })` streams a file from disk a chunk at a time, for files too large to hold in memory (neural network models of hundreds of MB).
- Added, `onProgress(written, total)` after each chunk, and `signal` (an `AbortSignal`) to stop between chunks.
- Added, `appendFile(path, data)` and `renameFile(from, to)`, and `{ file, start, length }` to send part of a file: a large file can go a slice at a time in separate queued jobs, so other ADS work runs between slices, then be renamed into place.
- Changed, a write that fails or is aborted now deletes its half-written `path.tmp` as well as closing it.

Example.

``await client.files.writeFile(path, { file: "/data/models/abc" }, { onProgress: (w, t) => console.log(`${Math.round((100 * w) / t)}%`) });``

## v2.6.0 - 30-11-2026

- Added, `AdsFileService` and `AdsRpcClient.files`: write and delete files on the target PC through the TwinCAT system service (AMS port 10000), over the connection the client already holds. `writeFile(path, data)` makes the folders level by level, writes `path.tmp` in chunks and renames it, so a reader never opens half a file; `deleteFile(path)` returns false for a file that is not there. Paths take the forms the PLC's `FB_FileOpen` takes with `PATH_GENERIC`, `%TC_BOOTPRJPATH%` included. For servers that keep one ADS connection per PLC, where a second connection would evict the first.

Tried against a TwinCAT 3.1.4026 usermode runtime (30-11-2026): a file sent to `%TC_BOOTPRJPATH%mobject\resources\text\` was read by the PLC. A failed command says which one and the ADS error, e.g. `FOPEN failed: ... (ADS 1803 Invalid parameter value(s))`.

## v2.5.0 - 03-08-2026

- Added, `abortAll(reason)` on the clients. Abandons every request still in flight, rejecting each with an `ABORTED` error. Returns how many were abandoned. Use it to tear a client down, or to make one safe to reuse after a caller has stopped waiting on something - without it an abandoned request keeps polling and its work queues ahead of whoever gets the client next.
- Added, `abort(requestId, reason)` to abandon a single request, and `activeRequestCount` to see how many are outstanding. Request ids appear on rejected errors as `requestId`.
- Added, an optional call options argument carrying an `AbortSignal`, so a single call can be cancelled without touching the others. An already-aborted signal fails the call immediately, and a call that finishes normally detaches from its signal.
- Changed, `disconnect()` on the AdsRpcClient now abandons in-flight requests before closing the transport. They would otherwise carry on polling against a closed connection until their own timeouts expired.

One ADS call already on the wire when an abort lands cannot be recalled and will still complete, but its result is discarded and nothing further is sent for that request.

Example.

``const controller = new AbortController(); const call = client.rpcCall("GetBlueprints", { offset: 0, limit: 300 }, undefined, { signal: controller.signal }); controller.abort("caller gave up");``

## v2.4.1 - 03-08-2026

- Fixed, `timeout` given to the `AdsRpcClient` constructor was accepted and then never used. `rpcCall` supplied its own default of 60000 on every call, which always won, so the configured value had no effect. The per-call argument is now optional, so the configured timeout applies and a call can still override it.

!> Callers that set no `timeout` anywhere were getting the hardcoded 60000. They now get the documented default of 5000. Since v2.4.0 this is an inactivity timeout rather than a budget for the whole call, so 5000 means five seconds of silence, not a five second call limit. Set `timeout` explicitly if a single request to your server can legitimately go quiet for longer than that - a large `PAYLOAD_STRING_SIZE` makes this more likely, because one chunk can take the PLC a while to produce.

## v2.4.0 - 03-08-2026

- Changed, the per-call `timeout` is now an inactivity timeout rather than a budget for the whole call. It is the longest the client will wait without hearing anything back about a request. Every reply - `Accepted`, `Pending`, a delivered chunk - proves the server is alive and working, and restarts the clock. A long operation that keeps reporting progress is no longer cancelled for taking too long; only silence fails it. This is strictly more permissive than the previous behaviour, so calls that succeeded before still succeed.
- Added, `maxDuration` option on the client config. An absolute ceiling on a whole call, as a backstop against a server that stays responsive but never finishes. Off by default, because the intended guard for that case is a deadline on the server, which can tell the difference between slow work and stuck work.
- Added, timeout rejections now carry a `code` so the two cases can be told apart - `TIMEOUT_INACTIVITY` and `TIMEOUT_MAX_DURATION` - alongside the existing `requestId`.

Example.

``new AdsRpcClient("192.168.10.20.1.1", 851, "Main.server", "HandleRequest", { timeout: 10000, maxDuration: 600000 });``

## v2.3.0 - 03-07-2026

- Added, `clientSettings` option on the AdsRpcClient config. This is merged into the underlying ads-client `Client` settings, enabling router-less connections from machines without a local TwinCAT AMS router (e.g. Linux) via `routerAddress`, `localAmsNetId` and `localAdsPort`. See the README section "Connecting without a local ADS router" for details.

Example.

``new AdsRpcClient("192.168.10.20.1.1", 851, "Main.server", "HandleRequest", { clientSettings: { routerAddress: "192.168.10.20", localAmsNetId: "192.168.10.50.1.1", localAdsPort: 32750 } });``

## v2.2.0 - 14-05-2025

- Changed, Server responses now include an ErrorCode header for structured error handling.
- Changed, Header "Message" is now "Error-Message".
- Added, Client error handling updated to extract and use ErrorCode and requestId as separate fields on the error object for clearer diagnostics and retry logic.

Example.

`` console.error(`Error [${err.code}] in call ${err.requestId}: ${err.message}`);``

## v2.1.0 - 30-01-2025

- Optimized chunking
- Optimized payload collection
- Protected retries

## v2.0.0 - 03-09-2024

### Changed

- MobjectRpcClient is now TcHmiRpcClient.
- Simplified connection for AdsRpcClient.
- New defaults for AdsRpcClient.
  - AmsNetId default "127.0.0.1.1.1"
  - Port default 851
  - Symbol default "server"
- New defaults for TcHmiRpcClient.
  - Symbol default "server"

### Fixed

- Json handling

## v1.0.0 - 9-3-2024

Initial release
