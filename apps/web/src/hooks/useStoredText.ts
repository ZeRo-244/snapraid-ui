import { useState } from 'react'

/**
 * A text field's value remembered in this browser, so it is still there after leaving the page or
 * reloading; storage may be unavailable (private mode, blocked site data), then it only lasts the visit
 */
export const useStoredText = (
  key: string,
): [string, (value: string) => void] => {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(key) ?? ''
    } catch {
      return ''
    }
  })
  const update = (next: string) => {
    setValue(next)
    try {
      if (next) localStorage.setItem(key, next)
      else localStorage.removeItem(key)
    } catch {
      // Only a convenience
    }
  }
  return [value, update]
}
