# Changelog

## [2.0.1] - 2026-11-27

### Changed

- Correct JSDoc comments

## [2.0.0] - 2026-11-27

### Changed

- **BREAKING:** the transport is now single-use. `start()` may be called only once;
  the instance must be recreated after a failure or `disconnect()`.
- **BREAKING:** `disconnect()` now clears `server` and all characteristic references.
  Code that read these fields after `disconnect()` will see `null`.
- **BREAKING:** `sendCommand()` now validates `timeoutMs` and throws a `TypeError`
  if it is not a finite number greater than zero. Previously, invalid values
  produced unpredictable timer behaviour.
- **BREAKING:** `sendCommand()` now throws distinct messages for
  "not started" (`BleTransport has not been started`) and
  "disconnected" (`BleTransport is disconnected`).
- The error message for a concurrent command is now
  `A command is already pending` (was `The command is already being sent`).

### Added

- Read-only property `isStarted`, indicating whether `start()` has completed
  successfully. Once `true`, it never changes.
- `#startAttempted` guard: a second `start()` call throws, even after a failed
  attempt or after `disconnect()`.
- Validation of `timeoutMs` in `sendCommand()`.

### Fixed

- The GATT connection and characteristic discovery are now wrapped in `try/catch`;
  on failure the transport is disconnected and internal state is cleared.
- The `gattserverdisconnected` listener is now removed if `start()` fails.
- Both synchronous throws and asynchronous rejections from the command write are
  now caught and funnel into the same cleanup path. Previously, a synchronous
  throw could leave the command permanently "pending".
- The in-flight command's timer and listener are now released immediately on
  disconnect via `#pendingCleanup`, instead of waiting for the timeout to expire.
- The `tokenreceived` listener used by `sendCommand()` is now registered with
  the transport's `AbortSignal`, so it is removed automatically on disconnect.
- Two `start()` calls in quick succession no longer create duplicate listeners
  or leave stale `AbortController` instances.

### Tests

- Added tests for single-use semantics, `isStarted`, `timeoutMs` validation,
  synchronous write throws, spontaneous disconnect, `messagereceived`,
  and cleanup idempotency.

## [1.0.3] - 2025-11-18

### Changed

- Update JSDoc for sendCommand (maximal possible MTU is 239 bytes)
- Checking parameters before calling super in TokenAggregator constructor
- Add LongTextTests.html for testing long commands and responses

## [1.0.2] - 2025-11-17

### Changed

- Checking parameters before calling super

## [1.0.1] - 2025-11-04

### Changed

- Reject the in-flight sendCommand promise when the device disconnects physically (gattserverdisconnected), not only when disconnect() is called explicitly. Both paths now go through #rejectCommand().
- Update README: the 'disconnected' event is fired only on a real device disconnect, not on an explicit disconnect() call.

## [1.0.0] - 2025-10-31

### Added

- Initial release

[Unreleased]: https://github.com/andrey-val-rodin/BleCommands.JS/compare/v2.0.0...HEAD
[2.0.1]: https://github.com/andrey-val-rodin/BleCommands.JS/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/andrey-val-rodin/BleCommands.JS/compare/v1.0.3...v2.0.0
[1.0.3]: https://github.com/andrey-val-rodin/BleCommands.JS/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/andrey-val-rodin/BleCommands.JS/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/andrey-val-rodin/BleCommands.JS/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/andrey-val-rodin/BleCommands.JS/releases/tag/v1.0.0
