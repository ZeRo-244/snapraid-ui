/**
 * Links that open a file of the array in the Mac's Finder: smb://<host>/<disk>/<path>. This needs
 * Samba shares named like the SnapRAID data disks on the host SnapRAID UI runs on.
 */

// A desktop Mac: only its browsers hand smb:// links to the system (iPadOS also says Macintosh)
export const isMacDesktop = (userAgent: string, maxTouchPoints: number): boolean =>
  /Macintosh|Mac OS X/.test(userAgent) && !/iPhone|iPad/.test(userAgent) && maxTouchPoints <= 1

export const smbUrl = (host: string, disk: string, path: string): string => {
  const server = host.includes(':') ? `[${host}]` : host
  const parts = path
    .replace(/^\/+/, '')
    .split('/')
    .filter((part) => part !== '')
    .map(encodeURIComponent)
  return `smb://${server}/${encodeURIComponent(disk)}/${parts.join('/')}`
}

/** The link for this browser, or null where it can't be opened */
export const finderUrl = (disk: string | undefined, path: string): string | null => {
  if (!disk || typeof window === 'undefined') return null
  if (!isMacDesktop(navigator.userAgent, navigator.maxTouchPoints ?? 0)) return null
  return smbUrl(window.location.hostname, disk, path)
}
