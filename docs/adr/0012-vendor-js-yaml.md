# 0012: Vendor js-yaml for AsyncAPI import and export

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
AsyncAPI documents are usually YAML ([design/15](../design/15-asyncapi.md)). Writing YAML is easy, but
importing it needs a YAML parser. The client is vanilla JS with no build step and only vendored libraries
([ADR 0007](0007-vanilla-js-no-build.md)). The server avoids dependencies that might need compiling on the Pi.

## Decision
Vendor **js-yaml** (MIT, pure JS) as the ES module `src/whiteboard/static/vendor/js-yaml.mjs`, pinned to one
version and recorded in `static/vendor/README.md` next to the Socket.IO client. It is loaded with a dynamic
`import()` only when AsyncAPI export or import is first used. Only its safe `load` and `dump` are used.

## Consequences
- **One more file to update by hand:** that means checking it for new releases and security fixes.
- **No cost on normal page loads:** the library is loaded only when AsyncAPI import or export is used.
- **Nothing changes on the server:** the Pi parses nothing, and AsyncAPI files never reach the server.

## Alternatives considered
- **JSON-only import:** has no dependency, but most real AsyncAPI files are YAML, so users would have to convert
  them first.
- **PyYAML on the server:** it has ARM64 wheels, but parsing would move onto the Pi. It would also need a new
  upload endpoint and a second validation path, beside the ops.
- **A hand-written YAML subset parser:** YAML is large enough that a subset would fail on real files in
  surprising ways.
