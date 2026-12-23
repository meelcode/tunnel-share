<div align="center">
  <img src="https://raw.githubusercontent.com/meelcode/tunnel-share/main/docs/release-banner-dark.png" alt="Tunnel Share {{VERSION}}: whole folders and Tor-only links" width="100%">
</div>

Tunnel Share {{VERSION}} sends whole folders, can skip Cloudflare entirely, and tells you when a file still carries metadata.

## Highlights

**Files and folders in one link.** Pick several files or a folder and they travel as one ZIP archive. Large archives are prepared on a disk with enough room, and you are told up front if there isn't any.

**Tor-only links.** Share through a temporary `.onion` address served from your own computer. Cloudflare is not involved, and the address disappears after the transfer. Cloudflare + Tor is still there for recipients with an ordinary browser.

**A wrong password no longer costs you the file.** The one-time link is spent after a download, but the encrypted file stays on your computer. Tunnel Share now asks for the password again, and **Open an encrypted file** decrypts any `.pcv` file you already have.

**Metadata warnings.** Location, camera and author data are removed from JPEG, PNG, WebP, GIF and MP3. For HEIC, PDF, Office documents and video, which can't be cleaned, you now see a warning before you share.

## Also new

- **Picocrypt options:** Paranoid mode, Reed-Solomon, Deniability and Delete files when sending; repair and recovery when receiving.
- **Compress files** for archives, with or without a password.
- **Delete files** removes only what was packed. Symbolic links, and the folders holding them, stay.
- **Live transfer details** on both sides, and a redacted diagnostics report you can save locally.
- **Update notice** in the header and tray, checked through Tor. You can turn it off.
- **Windows:** `cloudflared` now resolves names itself, so its DNS lookups fall under the firewall rule instead of going through the system DNS service.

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
- Linux needs `tor`. Cloudflare sharing also needs `bubblewrap`; receiving and Tor-only sharing work without it.

To verify a download, run `sha256sum -c SHA256SUMS --ignore-missing`, or compare `Get-FileHash <file>` with `SHA256SUMS` on Windows.
