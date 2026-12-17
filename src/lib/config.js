import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const DEFAULT_CONFIG = Object.freeze({
  ttlMinutes: 5,
  downloadDirectory: null,
  notifications: true,
})

export function getConfigPath({ configHome = process.env.XDG_CONFIG_HOME, home = homedir() } = {}) {
  const root = configHome && isAbsolute(configHome) ? configHome : join(home, '.config')
  return join(root, 'tunnel-share', 'config.json')
}

export async function loadConfig({ path, ...options } = {}) {
  const file = path ?? getConfigPath(options)
  const raw = await readFile(file, 'utf8').catch(() => null)
  if (!raw) return { ...DEFAULT_CONFIG }

  try {
    return normalizeConfig(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

export function normalizeConfig(value = {}) {
  const config = { ...DEFAULT_CONFIG }
  if (Number.isInteger(value.ttlMinutes) && value.ttlMinutes >= 1 && value.ttlMinutes <= 60) config.ttlMinutes = value.ttlMinutes
  if (typeof value.downloadDirectory === 'string' && isAbsolute(value.downloadDirectory)) config.downloadDirectory = value.downloadDirectory
  if (typeof value.notifications === 'boolean') config.notifications = value.notifications
  return config
}
