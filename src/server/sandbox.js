import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

export const NOT_ISOLATED_EXIT_CODE = 97

const BWRAP = ['--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']

export function detectSandbox({ run = spawnSync } = {}) {
  const works = (command, args) => run(command, args, { stdio: 'ignore', timeout: 10_000 }).status === 0

  if (works('bwrap', [...BWRAP, 'true'])) {
    return {
      name: 'bubblewrap',
      wrap: (runDirectory, command, args) => ['bwrap', [...BWRAP, '--bind', runDirectory, runDirectory, '--', command, ...args]],
    }
  }
  if (works('unshare', ['--user', '--map-root-user', '--net', 'ip', 'link', 'set', 'lo', 'up'])) {
    return {
      name: 'unshare',
      wrap: (runDirectory, command, args) => ['unshare', ['--user', '--map-root-user', '--net', 'sh', '-c', 'ip link set lo up && exec "$0" "$@"', command, ...args]],
    }
  }
  return null
}

function appArmorRestricted({ read = (path) => readFileSync(path, 'utf8') } = {}) {
  try {
    return String(read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') ?? '').trim() === '1'
  } catch {
    return false
  }
}

export function sandboxHint(options) {
  if (appArmorRestricted(options)) {
    return 'Ubuntu 24.04 AppArmor restricts unprivileged user namespaces. Install bubblewrap and allow user namespaces for /usr/bin/bwrap '
      + '(for example with the scoped bwrap AppArmor profile), then try again. '
      + 'Keep the global restriction enabled; do not set kernel.apparmor_restrict_unprivileged_userns=0.'
  }
  return 'Install bubblewrap (for example: sudo apt install bubblewrap, or use your distribution\'s package manager) and try again.'
}

export function diagnoseSandbox(options) {
  const sandbox = detectSandbox(options)
  const sharing = sandbox !== null
  return {
    sharing,
    name: sandbox?.name ?? null,
    appArmorRestricted: appArmorRestricted(options),
    hint: sharing ? null : sandboxHint(options),
  }
}

export function requireSandbox(options) {
  const sandbox = detectSandbox(options)
  if (sandbox) return sandbox
  throw new Error(`cloudflared cannot be isolated from the network on this system, so sharing is disabled to prevent leaks. ${sandboxHint(options)}`)
}
