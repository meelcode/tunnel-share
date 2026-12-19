import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isWindows } from '../lib/platform.js'

export const NOT_ISOLATED_EXIT_CODE = 97
export const WINDOWS_FIREWALL_RULE = 'TunnelShareCloudflaredIsolation'

const BWRAP = ['--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']

// HNetCfg.FwPolicy2 works without elevation, unlike Get-NetFirewallRule;
// enum values are numeric so the check is independent of Windows locale.
const WINDOWS_RULE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$fw = New-Object -ComObject HNetCfg.FwPolicy2',
  '$rules = @($fw.Rules | Where-Object { $_.Name -eq $env:TUNNEL_SHARE_FIREWALL_RULE })',
  'if ($rules.Count -eq 0) { exit 1 }',
  '$expected = $env:TUNNEL_SHARE_CLOUDFLARED_PATH',
  'foreach ($rule in $rules) {',
  '  if (-not $rule.Enabled) { continue }',
  '  if ($rule.Direction -ne 2) { continue }',
  '  if ($rule.Action -ne 0) { continue }',
  '  $program = [string]$rule.ApplicationName',
  '  if (-not $program) { continue }',
  '  if ($expected -and ($program.ToLowerInvariant() -ne $expected.ToLowerInvariant())) { continue }',
  '  if (-not $expected -and ($program.ToLowerInvariant() -notlike "*\\cloudflared.exe")) { continue }',
  '  exit 0',
  '}',
  'exit 1',
].join('\n')

export function detectSandbox({ run = spawnSync, platform = process.platform, cloudflaredPath, ...options } = {}) {
  if (isWindows(platform)) {
    return windowsFirewallRule({ run, platform, cloudflaredPath })
      ? {
          name: 'windows-firewall',
          wrap: (runDirectory, command, args) => [command, args],
          verify: async (binary) => {
            if (windowsFirewallRule({ run, platform, cloudflaredPath: binary })) return
            const error = new Error('cloudflared cannot be isolated from the network: the Tunnel Share Windows Firewall rule does not cover this executable.')
            error.code = 'NOT_ISOLATED'
            throw error
          },
        }
      : null
  }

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

function windowsFirewallRule({ run, platform = process.platform, cloudflaredPath } = {}) {
  if (!isWindows(platform)) return false
  const env = { ...process.env, TUNNEL_SHARE_FIREWALL_RULE: WINDOWS_FIREWALL_RULE }
  if (cloudflaredPath) env.TUNNEL_SHARE_CLOUDFLARED_PATH = cloudflaredPath
  try {
    const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const result = run(powershell, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WINDOWS_RULE_SCRIPT,
    ], { stdio: 'ignore', timeout: 15_000, windowsHide: true, env })
    return result?.status === 0
  } catch {
    return false
  }
}

function appArmorRestricted({ read = (path) => readFileSync(path, 'utf8') } = {}) {
  try {
    return String(read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') ?? '').trim() === '1'
  } catch {
    return false
  }
}

export function sandboxHint(options = {}) {
  const platform = options.platform ?? process.platform
  if (isWindows(platform)) {
    return 'Windows sharing needs the Tunnel Share firewall rule that blocks cloudflared.exe from non-loopback connections. '
      + 'Install Tunnel Share with the Windows installer again (it creates the rule), or add the rule in an elevated PowerShell.'
  }
  if (appArmorRestricted(options)) {
    return 'Ubuntu 24.04 AppArmor restricts unprivileged user namespaces. Install bubblewrap and allow user namespaces for /usr/bin/bwrap '
      + '(for example with the scoped bwrap AppArmor profile), then try again. '
      + 'Keep the global restriction enabled; do not set kernel.apparmor_restrict_unprivileged_userns=0.'
  }
  return 'Install bubblewrap (for example: sudo apt install bubblewrap, or use your distribution\'s package manager) and try again.'
}

export function diagnoseSandbox(options = {}) {
  const platform = options.platform ?? process.platform
  const sandbox = detectSandbox(options)
  const sharing = sandbox !== null
  const hint = sharing ? null : sandboxHint(options)
  if (isWindows(platform)) {
    const cloudflaredPath = options.cloudflaredPath
    return {
      sharing,
      name: sandbox?.name ?? null,
      appArmorRestricted: false,
      hint,
      platform,
      command: sharing ? null : windowsFirewallCommand(cloudflaredPath),
    }
  }
  return {
    sharing,
    name: sandbox?.name ?? null,
    appArmorRestricted: appArmorRestricted(options),
    hint,
  }
}

function windowsFirewallCommand(cloudflaredPath) {
  if (!cloudflaredPath) return ''
  const quoted = cloudflaredPath.replaceAll("'", "''")
  return `New-NetFirewallRule -DisplayName '${WINDOWS_FIREWALL_RULE}' -Direction Outbound -Action Block -Program '${quoted}' -Profile Any -Enabled True`
}

export function requireSandbox(options) {
  const sandbox = detectSandbox(options)
  if (sandbox) return sandbox
  throw new Error(`cloudflared cannot be isolated from the network on this system, so sharing is disabled to prevent leaks. ${sandboxHint(options)}`)
}
