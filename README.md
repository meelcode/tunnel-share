<div align="center">

<p><img src="docs/banner-dark.png" alt="Tunnel Share: send a file, the link works once. A bear in a black hooded robe leans out of a green stone tunnel, holding a purple onion." width="100%"></p>

Send a file, several files or a folder straight from your computer.<br>
Your side goes through Tor, and there is no account.

<a href="https://github.com/meelcode/tunnel-share/releases/latest"><img src="docs/download.png" alt="Download for Linux and Windows" width="309"></a>

[Install](#install) · [Privacy](#privacy) · [Command line](#command-line) · [Build](#build)

</div>

<br>

<p><img src="docs/showcase-dark.png" alt="Four app screens: choosing a folder, sharing a link, sending, and retrying a password" width="100%"></p>

A folder or several files become one ZIP archive. Keep the app open until the download finishes: an interrupted download uses up the link.

## Two kinds of link

<p><img src="docs/routes-dark.png" alt="Cloudflare + Tor: your files go through Tor to Cloudflare, then to any browser. Cloudflare can read unencrypted files. Tor only: your files go through Tor all the way to Tunnel Share or Tor Browser, without Cloudflare." width="100%"></p>

If the contents are private, add a password or choose **Tor only**.

## Install

| System | How to install |
| :--- | :--- |
| **Windows 10/11** | Run the installer. It is unsigned, so SmartScreen may ask you to confirm. |
| **Fedora** | `sudo dnf install ./Tunnel-Share-*.rpm` |
| **Debian / Ubuntu** | `sudo apt install ./Tunnel-Share-*.deb bubblewrap` |
| **Other Linux** | Run the AppImage. Install `tor` first, and `bubblewrap` for Cloudflare links. |

## Privacy

| What | How it is handled |
| :--- | :--- |
| **IP&nbsp;address** | Tor hides yours. A recipient using an ordinary browser is not hidden; **Receive a file** in the app hides theirs too. |
| **Password** | Encrypts the file with [Picocrypt](https://github.com/Picocrypt/CLI) before it leaves your computer. The recipient needs Tunnel Share or Picocrypt to open it. Send the password separately. |
| **Metadata** | Removed from JPEG, PNG, WebP, GIF and MP3. The app warns you about common formats it can't clean, such as HEIC, PDF and video. |
| **Telemetry** | None. The app only checks for updates, through Tor. |

<details>
<summary>Turn off update checks</summary>

<br>

Set `"checkForUpdates": false` in `~/.config/tunnel-share/config.json` on Linux or `%APPDATA%\tunnel-share\config.json` on Windows.

</details>

<br>

Report security issues to [contact@meelcode.com](mailto:contact@meelcode.com).

## Command line

<details>
<summary>Install and use it on Linux (Node.js 22.19 or newer)</summary>

<br>

```bash
git clone https://github.com/meelcode/tunnel-share.git
cd tunnel-share && ./install.sh

tunnel-share send ./Reports/ --compress --transport tor
tunnel-share receive '<link>'
```

`tunnel-share --help` lists every option.

</details>

## Build

<details>
<summary>Build the packages yourself</summary>

<br>

```bash
npm install
npm run dist:linux   # needs rpmbuild
npm run dist:win     # needs Go, 7z, zip and unzip
```

</details>

<br>

<div align="center">

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · Made by [MeelCode](https://meelcode.com)

</div>
