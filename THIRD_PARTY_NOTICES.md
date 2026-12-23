# Third-party notices

Tunnel Share is MIT-licensed. It uses or downloads these components:

| Component | License | Use |
| --- | --- | --- |
| Electron | MIT | Desktop runtime |
| Node.js | MIT | CLI runtime and build tooling |
| Tor / Tor Expert Bundle | BSD-3-Clause | Anonymity network |
| cloudflared | Apache-2.0 | Quick Tunnel client |
| Picocrypt CLI | GPL-3.0 | Optional file encryption and decryption |
| conpty-helper (Tunnel Share source) | MIT | Windows ConPTY adapter for Picocrypt password prompts |
| Go runtime (inside conpty-helper.exe) | BSD-3-Clause | Compiled into the Windows password helper |
| undici | MIT | HTTP client |
| uqr | MIT | QR code rendering |
| hash-wasm | MIT | Argon2id key derivation for Picocrypt Deniability |
| @noble/ciphers | MIT | XChaCha20 encryption for Picocrypt Deniability |
| @inquirer/input, @inquirer/select, @inquirer/password | MIT | CLI prompts |

Runtime npm bundles also include these transitive packages of the libraries
above: `@inquirer/ansi`, `@inquirer/core`, `@inquirer/figures`,
`@inquirer/type`, `cli-width`, `fast-string-truncated-width`,
`fast-string-width`, `fast-wrap-ansi`, `mute-stream`, `signal-exit`,
`undici-types`, and `@types/node`. `hash-wasm` and `@noble/ciphers` have no additional
runtime dependencies. Electron and Chromium license texts are
included in the packaged binaries as `LICENSE.electron.txt` and
`LICENSES.chromium.html`.

The Windows installer bundles Windows builds of the Tor Expert Bundle,
cloudflared and Picocrypt under `resources\`, together with
`conpty-helper.exe` (built from `packaging/windows/conpty-helper`). The Tor
Expert Bundle, cloudflared and Picocrypt are downloaded from their upstream
projects and verified against pinned SHA-256 values. They are separate
executables, not linked into Tunnel Share. On Linux architectures without a
pinned Tor bundle, the installer may use a distribution Tor package instead;
that package is not covered by the bundle hash. Licenses and source are
available from the upstream projects.

Cloudflare Quick Tunnel is an unofficial, best-effort service. Use is subject
to Cloudflare's terms. Tor is a trademark of the Tor Project. Picocrypt is a
project of its respective authors.
