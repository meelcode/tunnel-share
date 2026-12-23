import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isWindows, roamingAppData } from './platform.js'

export const DEFAULT_CONFIG = Object.freeze({
  ttlMinutes: 5,
  downloadDirectory: null,
  notifications: true,
})

export function getConfigPath({
  configHome = process.env.XDG_CONFIG_HOME,
  appData = process.env.APPDATA,
  home = homedir(),
  platform = process.platform,
} = {}) {
  if (configHome && isAbsolute(configHome)) return join(configHome, 'tunnel-share', 'config.json')
  if (isWindows(platform)) {
    const root = appData && isAbsolute(appData) ? appData : roamingAppData({ home, platform })
    return join(root, 'tunnel-share', 'config.json')
  }
  return join(home, '.config', 'tunnel-share', 'config.json')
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
  if (typeof value.checkForUpdates === 'boolean') config.checkForUpdates = value.checkForUpdates
  return config
}
