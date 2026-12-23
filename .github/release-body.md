<div align="center">
  <img src="https://raw.githubusercontent.com/meelcode/tunnel-share/v{{VERSION}}/docs/release-banner-0.3.png" alt="Tunnel Share {{VERSION}}: several shares in one window" width="100%">
</div>

Tunnel Share {{VERSION}} fixes Tor-only links that sometimes hung. If you are coming from 0.2.0, everything new in 0.3 is listed below.

## Fixed in {{VERSION}}

- **Tor-only links that hung:** creating a link sometimes stalled for 90 seconds and failed, because Tor kept waiting for a lost address lookup. Tunnel Share now repeats the lookup after 8 seconds, both when creating a link and when receiving.
- **Cloudflare delays:** when Cloudflare is slow to publish a new link, the app now says so and suggests **Tor only**.

## Fixed in 0.3.1

- **Slow Tor-only transfers:** the sender now waits up to two minutes for the recipient to receive the last bytes. It used to report "File delivered" after 15 seconds, even if the download was still running.
- **Ubuntu 24.04:** the `.deb` now asks for the right sound library. On minimal systems the app could fail to start.

## New in 0.3

**Tabs.** Send, receive and decrypt at the same time. Each tab has its own link and progress, and all of them share one Tor connection. Open one with **+** or `Ctrl+T`, close it with `Ctrl+W`.

**Password encryption works on more Linux systems.** It used to need the `script` command, which some systems, including recent Fedora, don't install by default. Tunnel Share can now use `python3` instead, and if both are missing it names the package to install. The Fedora package installs what it needs.

**A clearer window.** Send, Receive and Decrypt are one click apart, the main action is always visible, and rarely used settings stay out of the way.

## Also new

- **Sending the same file again** with a password saves the new encrypted copy under a free name, such as `report (1).pdf.pcv`. It used to stop with an error.
- **Diagnostics** can be saved wherever you choose, and now include the app's own errors, crash details and output from Tor, `cloudflared` and Picocrypt. Passwords, share links, your user name and network addresses are left out; names of shared files are not.

## Download

| System | File |
| --- | --- |
| Windows 10/11 | [Installer](https://github.com/meelcode/tunnel-share/releases/download/v{{VERSION}}/Tunnel-Share-Setup-{{VERSION}}-x64.exe) (recommended) or [portable ZIP](https://github.com/meelcode/tunnel-share/releases/download/v{{VERSION}}/Tunnel-Share-{{VERSION}}-x64-windows.zip) |
| Fedora / RHEL | [`.rpm`](https://github.com/meelcode/tunnel-share/releases/download/v{{VERSION}}/Tunnel-Share-{{VERSION}}-x86_64.rpm) |
| Debian / Ubuntu | [`.deb`](https://github.com/meelcode/tunnel-share/releases/download/v{{VERSION}}/Tunnel-Share-{{VERSION}}-amd64.deb) |
| Other Linux | [AppImage](https://github.com/meelcode/tunnel-share/releases/download/v{{VERSION}}/Tunnel-Share-{{VERSION}}-x86_64.AppImage) |

All packages are for 64-bit x86. The command-line version is [installed from source](https://github.com/meelcode/tunnel-share#command-line).

**Before you install**

- The Windows builds are unsigned, so SmartScreen may warn: choose **More info**, then **Run anyway**. The portable ZIP does not add the firewall rule that Cloudflare sharing needs.
- Password encryption needs about 1 GB of free memory. With less it still works, but can take a few minutes.
- Linux needs `tor`. Cloudflare sharing also needs `bubblewrap`; receiving and Tor-only sharing work without it.

To verify a download, run `sha256sum -c SHA256SUMS --ignore-missing`, or compare `Get-FileHash <file>` with `SHA256SUMS` on Windows.
