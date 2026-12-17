<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/banner-light.png">
    <img src="docs/banner-light.png" alt="Tunnel Share — One file. One link. One download." width="100%">
  </picture>

  <h1>Tunnel Share</h1>

  **One file. One link. One download.**

  <sub>Send a local file through a temporary Cloudflare tunnel, with your side on Tor.</sub>

  <p>
    <a href="https://github.com/meelcode/tunnel-share/releases/latest"><b>Download for Linux</b></a>
    &nbsp;·&nbsp;
    <a href="#install">Install</a>
    &nbsp;·&nbsp;
    <a href="LICENSE">MIT</a>
  </p>
</div>

Tunnel Share gives you a one-use link to a single file straight from your disk. No account, no cloud storage, no upload step. The link works once and expires; supported photos and audio are cleaned of metadata before sending, and optional password encryption keeps the contents private from Cloudflare.

<img src="docs/showcase-dark.png" alt="Tunnel Share desktop app: send a file, choose options, share a one-time link" width="100%">

## Why Tunnel Share

- **One file. One link. One download.** The link works once and must be opened within 1–60 minutes.
- **Tor on your side.** Your connection and tunnel registration go through Tor; receiving in the app or CLI uses Tor too.
- **Metadata cleaned automatically.** EXIF, location, comments and other embedded tags are removed from JPEG, PNG, WebP, GIF and MP3 before sending. The original file stays untouched.
- **Optional password encryption.** Add a password and the file is encrypted on your computer before leaving it. The password is never sent over the network.
- **Private and lightweight.** Linux desktop app + CLI, QR code, integrity check on receive, no telemetry, no external requests.

## Install

Download the **AppImage** or **.deb** from [Releases](https://github.com/meelcode/tunnel-share/releases/latest):

```bash
# Debian / Ubuntu
sudo apt install ./Tunnel-Share-0.1.0-amd64.deb

# AppImage
chmod +x Tunnel-Share-0.1.0-x86_64.AppImage
./Tunnel-Share-0.1.0-x86_64.AppImage
```

Or install the CLI and desktop app from source:

```bash
git clone https://github.com/meelcode/tunnel-share.git
cd tunnel-share
./install.sh
```

The AppImage and `.deb` need `tor` and `bubblewrap` from your distribution for sharing; receiving works without `bubblewrap`.

## Use

- **Desktop:** open Tunnel Share, drop a file, optionally add a password and link lifetime, then press **Create link**. To receive, press **Receive a file** and paste the link.
- **CLI:** `tunnel-share ./photo.jpg` to send, `tunnel-share receive '<link>'` to receive, `tunnel-share gui` for the app.
- **Shared link:** the recipient downloads once; when the download finishes or the timer runs out, the tunnel closes.

## Privacy in short

- Tor hides your IP from Cloudflare and the recipient. A normal browser on the receiving side connects directly to Cloudflare — use the **Receive** screen, `tunnel-share receive`, or Tor Browser to route both sides through Tor.
- Cloudflare can read unencrypted files and always sees the file name, size and timing. Metadata cleaning covers the formats listed above; other formats are sent unchanged.
- The link is the secret: anyone with it can use the single download.

Security reports: [contact@meelcode.com](mailto:contact@meelcode.com). Please don't include real share links or passwords.

## Build

Requires Node.js 22.19+ on Linux.

```bash
npm install
npm run dist:linux
```

This builds the AppImage and `.deb` into `dist/`. Releases publish only those packages plus `SHA256SUMS`; the [release workflow](.github/workflows/release.yml) runs on `v*` tags. On Fedora, install `libxcrypt-compat` if the `.deb` build reports a missing `libcrypt.so.1`.

**Windows version — coming soon.**

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

<div align="center">
  <sub>Built by <a href="https://meelcode.com/?utm_source=github&utm_medium=repo&utm_campaign=readme&utm_content=footer">MeelCode</a></sub>
</div>
