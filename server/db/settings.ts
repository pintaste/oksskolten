import { randomBytes } from 'node:crypto'
import { getDb } from './connection.js'
import { logger } from '../logger.js'

const log = logger.child('db')

export function getSetting(key: string): string | undefined {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

export function getSettings(keys: readonly string[]): Record<string, string | null> {
  const result: Record<string, string | null> = {}
  for (const key of keys) result[key] = null
  if (keys.length === 0) return result
  const placeholders = keys.map(() => '?').join(',')
  const rows = getDb()
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .all(...keys) as { key: string; value: string }[]
  for (const row of rows) result[row.key] = row.value
  return result
}

export function upsertSetting(key: string, value: string): void {
  getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

export function deleteSetting(key: string): void {
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
}

export function getOrCreateJwtSecret(): string {
  const existing = getSetting('system.jwt_secret')
  if (existing) return existing
  const secret = randomBytes(64).toString('base64url')
  upsertSetting('system.jwt_secret', secret)
  log.info('Generated new JWT secret and persisted to database')
  return secret
}
