import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, release as osRelease, type as osType, version as osVersion } from 'node:os'
import { join } from 'node:path'

const SHARE_LINK = /https?:\/\/[^\s"'<>]+\/(?:share|download)\/[a-f0-9]{64}/gi
const ONION_LINK = /http:\/\/[a-z2-7]{56}\.onion\/[^\s"'<>]*/gi
const ONION_HOST = /\b[a-z2-7]{56}\.onion\b/gi
const MAX_LOG_MESSAGE = 700

function pathVariants(root) {
  if (!root || root.length < 3) return []
  return [...new Set([
    root,
    root.replaceAll('\\', '/'),
    root.replaceAll('/', '\\'),
    root.replaceAll('\\', '\\\\'),
  ])]
}

function isWindowsPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\')
}

export function redactDiagnosticText(value, { env = process.env, home = homedir() } = {}) {
  let text = String(value ?? '')
  const replacements = [
    [env.APPDATA, '%APPDATA%'],
    [env.LOCALAPPDATA, '%LOCALAPPDATA%'],
    [env.XDG_DATA_HOME, '$XDG_DATA_HOME'],
    [env.XDG_CONFIG_HOME, '$XDG_CONFIG_HOME'],
    [env.TEMP, '%TEMP%'],
    [env.TMP, '%TEMP%'],
    [env.TMPDIR, '%TEMP%'],
    [env.USERPROFILE, '%USERPROFILE%'],
    [env.HOME, '~'],
    [home, '~'],
  ]
  const pairs = []
  const seen = new Set()
  for (const [root, replacement] of replacements) {
    for (const variant of pathVariants(root)) {
      const ignoreCase = isWindowsPath(root)
      const key = `${ignoreCase ? variant.toLowerCase() : variant}\0${ignoreCase ? 'i' : 's'}`
      if (seen.has(key)) continue
      seen.add(key)
      pairs.push([variant, replacement, ignoreCase])
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length)
  for (const [variant, replacement, ignoreCase] of pairs) {
    const pattern = new RegExp(variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'gi' : 'g')
    text = text.replace(pattern, () => replacement)
  }
  return text
    .replace(ONION_LINK, '<onion-link>')
    .replace(SHARE_LINK, '<share-link>')
    .replace(ONION_HOST, '<onion-host>')
    .replace(/\/share\/[a-f0-9]{64}/gi, '/share/<token>')
    .replace(/\/download\/[a-f0-9]{64}/gi, '/download/<token>')
    .replace(/\/ack\/[a-f0-9]{64}/gi, '/ack/<token>')
}

export function redactDiagnosticValue(value, redact) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map((entry) => redactDiagnosticValue(entry, redact))
  if (value && typeof value === 'object') {
    const result = {}
    for (const [key, entry] of Object.entries(value)) {
      result[redact(key)] = redactDiagnosticValue(entry, redact)
    }
    return result
  }
  return value
}

export function createDiagnosticsLog({ limit = 300, now = () => new Date(), env = process.env, home = homedir() } = {}) {
  const entries = []
  let lastShareProgress = -1
  let lastReceiveProgress = -1
  let lastEventMessage
  const redact = (value) => redactDiagnosticText(value, { env, home })
  const push = (level, message) => {
    entries.push({
      at: now().toISOString(),
      level,
      message: redact(message).slice(0, MAX_LOG_MESSAGE),
    })
    while (entries.length > limit) entries.shift()
  }
  const summarizeEvent = (event) => {
    switch (event.type) {
      case 'progress':
      case 'receive-progress': {
        const ratio = Number(event.ratio) || 0
        const last = event.type === 'progress' ? lastShareProgress : lastReceiveProgress
        if (ratio < 1 && ratio >= last && ratio - last < 0.1) return null
        if (event.type === 'progress') lastShareProgress = ratio
        else lastReceiveProgress = ratio
        return { type: event.type, ratio: Math.round(ratio * 100) / 100 }
      }
      case 'packets':
      case 'receive-packets':
        return null
      case 'ready': {
        lastShareProgress = -1
        const link = String(event.link ?? '')
        const linkKind = /^http:\/\/[a-z2-7]{56}\.onion\//i.test(link)
          ? 'tor-onion'
          : /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\//i.test(link)
            ? 'cloudflare'
            : 'other'
        return {
          type: 'ready',
          name: event.name,
          encrypted: Boolean(event.encrypted),
          transport: event.transport ?? (linkKind === 'tor-onion' ? 'tor' : linkKind === 'cloudflare' ? 'cloudflare' : 'unknown'),
          linkKind,
          expiresAt: event.expiresAt,
        }
      }
      case 'started':
        return { type: 'started', ...(event.packets ? { totalPackets: event.packets.total } : {}) }
      case 'step':
      case 'receive-step':
        return { type: event.type, step: event.step, state: event.state, detail: event.detail || undefined }
      case 'receive-file':
        lastReceiveProgress = -1
        return { type: 'receive-file', name: event.name, sizeText: event.sizeText, encrypted: Boolean(event.encrypted) }
      case 'received':
        return {
          type: 'received',
          name: event.name,
          sizeText: event.sizeText,
          verified: Boolean(event.verified),
          encrypted: Boolean(event.encrypted),
          path: event.path,
        }
      case 'receive-password':
        lastReceiveProgress = -1
        return { type: 'receive-password', name: event.name, sizeText: event.sizeText }
      case 'finished':
        return { type: 'finished', outcome: event.outcome }
      case 'error':
      case 'receive-error':
        return { type: event.type, message: event.message, keptPath: event.keptPath }
      case 'cancelled':
      case 'receive-cancelled':
        return { type: event.type, keptPath: event.keptPath, encrypted: event.encrypted }
      default:
        return { type: event.type }
    }
  }
  return {
    add(level, message) {
      push(level, message)
    },
    addEvent(event) {
      if (!event?.type) return
      const summary = summarizeEvent(event)
      if (!summary) return
      const message = JSON.stringify(redactDiagnosticValue(summary, redact))
      if (message === lastEventMessage) return
      lastEventMessage = message
      push('event', message)
    },
    entries() {
      return entries.map((entry) => ({ ...entry }))
    },
  }
}

export function buildDiagnosticsReport({
  appVersion = 'unknown',
  platform = process.platform,
  arch = process.arch,
  os = { type: osType(), release: osRelease(), version: osVersion() },
  versions = process.versions,
  config = {},
  sandbox = {},
  tools = {},
  tor = {},
  logs = [],
  generatedAt = new Date(),
  env = process.env,
  home = homedir(),
} = {}) {
  const redact = (value) => redactDiagnosticText(value, { env, home })
  const safe = (value) => {
    if (value === undefined || value === null) return 'unknown'
    if (typeof value === 'object') return JSON.stringify(redactDiagnosticValue(value, redact))
    return redact(value)
  }
  const lines = [
    'Tunnel Share diagnostics',
    `Generated: ${generatedAt.toISOString()}`,
    `App version: ${safe(appVersion)}`,
    `Platform: ${safe(platform)} ${safe(arch)}`,
    `OS: ${safe(os.type)} ${safe(os.release)} (${safe(os.version)})`,
    `Runtime: Electron ${safe(versions.electron)} · Chrome ${safe(versions.chrome)} · Node ${safe(versions.node)} · V8 ${safe(versions.v8)}`,
    '',
    '[Config]',
    `ttlMinutes: ${safe(config.ttlMinutes)}`,
    `notifications: ${safe(config.notifications)}`,
    `checkForUpdates: ${safe(config.checkForUpdates !== false)}`,
    `downloadDirectory: ${safe(config.downloadDirectory)}`,
    `TUNNEL_SHARE_BRIDGES: ${env.TUNNEL_SHARE_BRIDGES ? 'set' : 'not set'}`,
    `DISPLAY: ${env.DISPLAY ? 'set' : 'not set'}`,
    `WAYLAND_DISPLAY: ${env.WAYLAND_DISPLAY ? 'set' : 'not set'}`,
    '',
    '[Tor]',
    `state: ${safe(tor.state)}`,
    `bridges: ${safe(tor.bridges)}`,
    `controlPort: ${safe(tor.controlPort)}`,
    '',
    '[Sharing diagnostics]',
    `cloudflareAvailable: ${safe(sandbox.sharing)}`,
    `sandbox: ${safe(sandbox.name)}`,
    `appArmorRestricted: ${safe(sandbox.appArmorRestricted)}`,
    `hint: ${safe(sandbox.hint)}`,
    `command: ${safe(sandbox.command)}`,
    '',
    '[Tools]',
  ]
  for (const [name, info] of Object.entries(tools)) {
    if (info?.found) {
      const version = info.version ? `${safe(info.version)} · ` : ''
      lines.push(`${name}: found · ${version}${safe(info.path)} (${safe(info.size)} bytes)`)
    } else {
      lines.push(`${name}: not found${info?.error ? ` · ${safe(info.error)}` : ''}`)
    }
  }
  lines.push('', '[Recent log]')
  if (!logs.length) lines.push('(empty)')
  for (const entry of logs) {
    if (typeof entry === 'string') lines.push(redact(entry))
    else lines.push(`${entry.at ?? ''} [${entry.level ?? 'info'}] ${redact(entry.message ?? '')}`)
  }
  return `${lines.join('\n')}\n`
}

export async function writeDiagnosticsFile({
  directory,
  report,
  now = new Date(),
  mkdirImpl = mkdir,
  writeFileImpl = writeFile,
} = {}) {
  if (!directory) throw new Error('A diagnostics directory is required.')
  await mkdirImpl(directory, { recursive: true, mode: 0o700 })
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  for (let index = 0; index < 100; index += 1) {
    const suffix = index === 0 ? '' : `-${index + 1}`
    const path = join(directory, `tunnel-share-diagnostics-${stamp}${suffix}.txt`)
    try {
      await writeFileImpl(path, report, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      return path
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  throw new Error('Could not allocate a unique diagnostics file name.')
}
