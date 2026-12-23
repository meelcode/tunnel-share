#!/bin/sh
set -eu

NODE_VERSION=24.22.0
NODE_SHA256_X64=28ea0a438de9a13bd7891fd758eee6c7819ee8af5442dfd8d45bd65e56d4228c
NODE_SHA256_ARM64=b7e7991d5407815adfa74a2a9cd4db683552c8ce32ff4a295c22e972849c3f5d
TOR_VERSION=16.0.4
TOR_SHA256_X64=a5ac5838df392c793e98170ff86b4de01d85e9ac11a6471e5c8b6b60c83fc6c7
TOR_SHA256_ARM64=e0d3c391e5e94a9052e2a88c3d37548923b6f4a1b6011645d399a0ee7932ce98

case "${XDG_DATA_HOME:-}" in
  /*) DATA="$XDG_DATA_HOME/tunnel-share" ;;
  *) DATA="$HOME/.local/share/tunnel-share" ;;
esac
SHARE=$(dirname "$DATA")
BIN_DIR="$HOME/.local/bin"
WRAPPER="$BIN_DIR/tunnel-share"
DESKTOP_FILE="$SHARE/applications/tunnel-share.desktop"
ICON_FILE="$SHARE/icons/hicolor/scalable/apps/tunnel-share.svg"
NAUTILUS_SCRIPT="$SHARE/nautilus/scripts/Send with Tunnel Share"
NEMO_SCRIPT="$SHARE/nemo/scripts/Send with Tunnel Share"
KDE_SERVICE="$SHARE/kio/servicemenus/tunnel-share.desktop"
case "${XDG_CONFIG_HOME:-}" in
  /*) CONFIG_DIR="$XDG_CONFIG_HOME/tunnel-share" ;;
  *) CONFIG_DIR="$HOME/.config/tunnel-share" ;;
esac
SOURCE=$(cd "$(dirname "$0")" && pwd)

say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

detect_platform() {
  [ "$(uname -s)" = Linux ] || fail 'tunnel-share supports Linux only.'
  case "$(uname -m)" in
    x86_64 | amd64) ARCH=x64 ;;
    aarch64 | arm64) ARCH=arm64 ;;
    *) ARCH=other ;;
  esac
  if ls /lib/ld-musl-* >/dev/null 2>&1; then LIBC=musl; else LIBC=glibc; fi
  PKG=''
  for manager in apt-get dnf yum pacman zypper apk xbps-install; do
    if have "$manager"; then PKG=$manager; return; fi
  done
}

package_names() {
  for package in "$@"; do
    case "$package" in
      nodejs) printf ' nodejs npm' ;;
      script)
        case "$PKG" in
          dnf | yum) printf ' util-linux-script' ;;
          apt-get) printf ' bsdutils' ;;
          apk) printf ' util-linux-misc' ;;
          *) printf ' util-linux' ;;
        esac
        ;;
      *) printf ' %s' "$package" ;;
    esac
  done
}

install_packages() {
  [ -n "$PKG" ] || return 1
  names=$(package_names "$@")
  if [ "$(id -u)" -eq 0 ]; then sudo=''; elif have sudo; then sudo='sudo '; elif have doas; then sudo='doas '; else return 1; fi
  case "$PKG" in
    apt-get) command="${sudo}apt-get install -y$names" ;;
    dnf | yum) command="${sudo}$PKG install -y$names" ;;
    pacman) command="${sudo}pacman -S --needed --noconfirm$names" ;;
    zypper) command="${sudo}zypper --non-interactive install$names" ;;
    apk) command="${sudo}apk add$names" ;;
    xbps-install) command="${sudo}xbps-install -y$names" ;;
  esac
  say 'Warning: package managers use your normal network connection, not Tor.'
  say "Missing:$names"
  say "  $command"
  if [ "${TUNNEL_SHARE_ASSUME_YES:-}" = 1 ]; then
    answer=y
  else
    printf 'Run this now? (y/N) '
    read -r answer 2>/dev/null < /dev/tty || answer=''
  fi
  case "$answer" in
    y | Y | yes)
      env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
        -u npm_config_proxy -u npm_config_https_proxy $command
      ;;
    *) return 1 ;;
  esac
}

sha256() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

download() {
  if have curl; then
    curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-filesize 268435456 -o "$2" "$1" \
      || fail 'Download failed or exceeded the 256 MB size limit.'
  elif have wget; then
    wget -q -O "$2" "$1" || fail 'Download failed.'
    [ "$(wc -c < "$2")" -le 268435456 ] || fail 'Downloaded archive exceeds the 256 MB size limit.'
  else fail 'curl or wget is required.'
  fi
}

verified_download() {
  download "$1" "$2"
  [ "$(sha256 "$2")" = "$3" ] || fail "$(basename "$2") failed SHA-256 verification."
}

ensure_tor() {
  have tor && return
  [ -x "$DATA/tor/bundle/tor/tor" ] && return
  case "$ARCH:$LIBC" in
    x64:glibc)
      archive="tor-expert-bundle-linux-x86_64-$TOR_VERSION.tar.gz"
      tor_sha=$TOR_SHA256_X64
      ;;
    arm64:glibc)
      archive="tor-expert-bundle-linux-aarch64-$TOR_VERSION.tar.gz"
      tor_sha=$TOR_SHA256_ARM64
      ;;
    *)
      install_packages tor && have tor && return
      fail 'Tor is required. Install the tor package from your distribution and run the installer again.'
      ;;
  esac
  say "Downloading Tor $TOR_VERSION from torproject.org. This is the only download not made through Tor."
  verified_download "https://dist.torproject.org/torbrowser/$TOR_VERSION/$archive" "$TMP/$archive" "$tor_sha"
  rm -rf "$DATA/tor/bundle"
  mkdir -p "$DATA/tor/bundle"
  tar -xzf "$TMP/$archive" -C "$DATA/tor/bundle"
}

tor_binary() {
  if [ -x "$DATA/tor/bundle/tor/tor" ]; then say "$DATA/tor/bundle/tor/tor"; else command -v tor; fi
}

isolation_works() {
  if have bwrap && bwrap --unshare-net --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then return 0; fi
  have unshare && have ip && unshare --user --map-root-user --net ip link set lo up >/dev/null 2>&1
}

ensure_isolation() {
  isolation_works && return
  install_packages bubblewrap && isolation_works && return
  say 'Warning: cloudflared cannot be isolated from the network here, so sharing stays disabled to prevent leaks.'
  say '         Receiving still works. Install bubblewrap and run the installer again to enable sharing.'
}

ensure_script() {
  have script && return
  install_packages script && have script && return
  say 'Warning: the script command is missing, so passwords typed in the desktop app cannot be used. Terminal encryption still works.'
}

write_torrc() {
  {
    say 'HTTPTunnelPort 127.0.0.1:auto'
    say 'SocksPort 0'
    say "DataDirectory \"$DATA/tor-data\""
    say 'ClientOnly 1'
    say "__OwningControllerProcess $$"
    say 'Log notice stdout'
    if [ "$1" = bridges ]; then
      say 'UseBridges 1'
      say "ClientTransportPlugin obfs4,snowflake exec $2/lyrebird"
      grep -oE '"(obfs4|snowflake) [^"]+"' "$2/pt_config.json" | tr -d '"' | sed 's/^/Bridge /'
    fi
  } > "$TMP/torrc"
}

start_tor() {
  tor=$(tor_binary)
  libraries=$(dirname "$tor")
  transports="$libraries/pluggable_transports"
  mkdir -p "$DATA/tor-data"
  chmod 700 "$DATA/tor-data"
  modes='direct bridges'
  if [ -f "$DATA/tor-data/tunnel-share-uses-bridges" ]; then modes='bridges'; fi
  for mode in $modes; do
    if [ "$mode" = bridges ]; then
      [ -x "$transports/lyrebird" ] || fail 'Tor could not connect and no bridges are available. Check your connection.'
      say 'Connecting through Tor bridges…'
    fi
    write_torrc "$mode" "$transports"
    LD_LIBRARY_PATH="$libraries${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$tor" -f "$TMP/torrc" --defaults-torrc /dev/null > "$TMP/tor.log" 2>&1 &
    TOR_PID=$!
    limit=180
    stall_limit=30
    if [ "$mode" = bridges ]; then limit=300; stall_limit=120; fi
    waited=0
    stalled=0
    last=''
    while [ "$waited" -lt "$limit" ] && [ "$stalled" -lt "$stall_limit" ] && kill -0 "$TOR_PID" 2>/dev/null; do
      current=$(grep -oE 'Bootstrapped [0-9]+' "$TMP/tor.log" | tail -n 1)
      if [ "$current" = "$last" ]; then stalled=$((stalled + 1)); else stalled=0; last=$current; fi
      if grep -q 'Bootstrapped 100%' "$TMP/tor.log"; then
        port=$(grep -oE 'HTTP tunnel listener connection \(ready\) on 127\.0\.0\.1:[0-9]+' "$TMP/tor.log" | grep -oE '[0-9]+$' | head -n 1)
        PROXY="http://127.0.0.1:$port"
        if [ "$mode" = bridges ]; then : > "$DATA/tor-data/tunnel-share-uses-bridges"; fi
        return 0
      fi
      sleep 1
      waited=$((waited + 1))
    done
    stop_tor
  done
  fail 'Could not connect to the Tor network.'
}

stop_tor() {
  if [ -n "${TOR_PID:-}" ]; then
    kill "$TOR_PID" 2>/dev/null || true
    wait "$TOR_PID" 2>/dev/null || true
    TOR_PID=''
  fi
}

node_supported() {
  "$1" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)' 2>/dev/null
}

ensure_node() {
  if have node && have npm && node_supported node; then
    NODE=$(command -v node)
    NPM=$(command -v npm)
    return
  fi
  if [ -x "$DATA/node/bin/node" ] && node_supported "$DATA/node/bin/node"; then
    NODE="$DATA/node/bin/node"
    NPM="$DATA/node/bin/npm"
    return
  fi
  case "$ARCH:$LIBC" in
    x64:glibc) sha=$NODE_SHA256_X64 ;;
    arm64:glibc) sha=$NODE_SHA256_ARM64 ;;
    *)
      install_packages nodejs && have node && have npm && node_supported node || fail 'Node.js 22.19 or newer with npm is required.'
      NODE=$(command -v node)
      NPM=$(command -v npm)
      return
      ;;
  esac
  say "Downloading Node.js $NODE_VERSION through Tor…"
  archive="node-v$NODE_VERSION-linux-$ARCH.tar.gz"
  verified_download "https://nodejs.org/dist/v$NODE_VERSION/$archive" "$TMP/$archive" "$sha"
  mkdir -p "$TMP/node"
  tar -xzf "$TMP/$archive" -C "$TMP/node" --strip-components=1
  rm -rf "$DATA/node"
  mv "$TMP/node" "$DATA/node"
  NODE="$DATA/node/bin/node"
  NPM="$DATA/node/bin/npm"
}

install_app() {
  say 'Installing tunnel-share through Tor…'
  mkdir -p "$TMP/app"
  cp -R "$SOURCE/bin" "$SOURCE/src" "$SOURCE/gui" "$SOURCE/package.json" "$SOURCE/package-lock.json" "$SOURCE/LICENSE" "$SOURCE/THIRD_PARTY_NOTICES.md" "$TMP/app/"
  (
    cd "$TMP/app"
    PATH="$(dirname "$NODE"):$PATH"
    export PATH npm_config_proxy="$PROXY" npm_config_https_proxy="$PROXY" npm_config_update_notifier=false
    "$NPM" ci --omit=dev --no-audit --no-fund --loglevel=error
    if [ "$LIBC" = glibc ] && [ "$ARCH" != other ] && [ "${TUNNEL_SHARE_NO_GUI:-}" != 1 ] && [ -f node_modules/electron/install.js ]; then
      say 'Downloading the desktop app through Tor…'
      mkdir -p "$DATA/electron-cache"
      chmod 700 "$DATA/electron-cache"
      electron_config_cache="$DATA/electron-cache" ELECTRON_GET_USE_PROXY=true "$NODE" node_modules/electron/install.js >/dev/null \
        || say 'The desktop app could not be downloaded. The command-line tool still works.'
    else
      rm -rf node_modules/electron
    fi
  )
  rm -rf "$DATA/app"
  mv "$TMP/app" "$DATA/app"

  mkdir -p "$BIN_DIR"
  cat >"$WRAPPER" <<EOF
#!/bin/sh
TUNNEL_SHARE_HOME='$DATA' exec '$NODE' '$DATA/app/bin/tunnel-share.js' "\$@"
EOF
  chmod 755 "$WRAPPER"
}

install_desktop_entry() {
  [ -x "$DATA/app/node_modules/electron/dist/electron" ] || return 0
  mkdir -p "$(dirname "$DESKTOP_FILE")" "$(dirname "$ICON_FILE")"
  cp "$DATA/app/gui/icon.svg" "$ICON_FILE"
  cat >"$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=Tunnel Share
Comment=Send files or a folder with a one-time link through Tor
Exec="$WRAPPER" gui %f
Icon=tunnel-share
Terminal=false
Categories=Network;FileTransfer;
StartupWMClass=tunnel-share
EOF
  if have update-desktop-database; then update-desktop-database "$(dirname "$DESKTOP_FILE")" >/dev/null 2>&1 || true; fi
}

install_context_menu() {
  [ -x "$DATA/app/node_modules/electron/dist/electron" ] || return 0
  mkdir -p "$(dirname "$NAUTILUS_SCRIPT")" "$(dirname "$NEMO_SCRIPT")" "$(dirname "$KDE_SERVICE")"
  for script in "$NAUTILUS_SCRIPT" "$NEMO_SCRIPT"; do
    cat >"$script" <<EOF
#!/bin/sh
exec '$WRAPPER' gui "\$1"
EOF
    chmod 755 "$script"
  done
  cat >"$KDE_SERVICE" <<EOF
[Desktop Entry]
Type=Service
ServiceTypes=KonqPopupMenu/Plugin
MimeType=all/all;
Actions=send;
X-KDE-ServiceTypes=KonqPopupMenu/Plugin
X-KDE-Priority=TopLevel

[Desktop Action send]
Name=Send with Tunnel Share
Icon=tunnel-share
Exec="$WRAPPER" gui %f
EOF
  chmod 644 "$KDE_SERVICE"
}

uninstall() {
  rm -rf "$DATA" "$WRAPPER" "$DESKTOP_FILE" "$ICON_FILE" "$HOME/.config/Tunnel Share" "$CONFIG_DIR"
  rm -f "$NAUTILUS_SCRIPT" "$NEMO_SCRIPT" "$KDE_SERVICE"
  say "Removed $DATA, $WRAPPER, and the app menu entry."
}

case "${1:-}" in
  --uninstall) uninstall; exit 0 ;;
  -h | --help) say 'Usage: ./install.sh [--uninstall]'; exit 0 ;;
  '') ;;
  *) fail "Unknown option: $1" ;;
esac

[ -f "$SOURCE/package.json" ] && [ -d "$SOURCE/src" ] || fail 'Run install.sh from the tunnel-share folder.'
have tar || fail 'tar is required.'

detect_platform
mkdir -p "$DATA"
TMP=$(mktemp -d "$DATA/.install-XXXXXX")
TOR_PID=''
trap 'stop_tor; rm -rf "$TMP"' EXIT
trap 'exit 130' INT TERM

ensure_tor
ensure_isolation
ensure_script
say 'Connecting to Tor…'
start_tor
export https_proxy="$PROXY" HTTPS_PROXY="$PROXY" http_proxy="$PROXY" HTTP_PROXY="$PROXY"
ensure_node
install_app
install_desktop_entry
install_context_menu
stop_tor
unset https_proxy HTTPS_PROXY http_proxy HTTP_PROXY
"$WRAPPER" setup

say ''
say "Installed: $WRAPPER"
case ":$PATH:" in
  *":$BIN_DIR:"*) say 'Open Tunnel Share from the app menu, or run: tunnel-share' ;;
  *) say "Add $BIN_DIR to PATH, then run tunnel-share:"
     say "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.profile" ;;
esac
