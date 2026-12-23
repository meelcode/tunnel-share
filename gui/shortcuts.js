/**
 * Tab shortcuts, as in a browser. Physical key codes keep them working with
 * non-Latin keyboard layouts.
 */
export function shortcutFor({ ctrlKey, altKey, metaKey, shiftKey, code }) {
  if (!ctrlKey || altKey || metaKey) return null
  if (code === 'Tab') return shiftKey ? 'previous' : 'next'
  if (shiftKey) return null
  if (code === 'KeyT') return 'new'
  if (code === 'KeyW') return 'close'
  if (code === 'PageDown') return 'next'
  if (code === 'PageUp') return 'previous'
  return /^Digit[1-9]$/.test(code) ? Number(code.slice(5)) : null
}
