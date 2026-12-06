# Vendored client libraries

| File | Package | Version | Source |
|---|---|---|---|
| `socket.io.min.js` | socket.io-client | 4.8.4 | npm `socket.io-client@4.8.4`, `dist/socket.io.min.js` (MIT) |
| `js-yaml.mjs` | js-yaml | 5.5.0 | npm `js-yaml@5.5.0`, `dist/js-yaml.mjs` without its `sourceMappingURL` line (MIT) |

The Socket.IO client must stay on major version 4, which matches python-socketio 5.x.
When upgrading Flask-SocketIO, check compatibility, re-vendor this file, and update the
table (docs/adr/0007).

js-yaml is self-contained (no imports) and loaded with a dynamic `import()` only when AsyncAPI export or
import is used (docs/adr/0012). Only `load` and `dump` with the default (safe, core) schema are used.
Its tests in `tests/js/asyncapi.test.mjs` import it too, so a re-vendored copy is exercised by `just test-js`.
