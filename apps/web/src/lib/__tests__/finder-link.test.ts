import { describe, expect, it } from 'vitest'
import { isMacDesktop, smbUrl } from '../finder-link'

const MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

describe('smbUrl', () => {
  it('builds the share path from the disk name, each part encoded', () => {
    expect(smbUrl('192.168.1.7', 'd4', 'poco f1/Download/DSC07015.JPG')).toBe(
      'smb://192.168.1.7/d4/poco%20f1/Download/DSC07015.JPG',
    )
    expect(smbUrl('ds437', 'd1', '/a#b/c?d.txt')).toBe('smb://ds437/d1/a%23b/c%3Fd.txt')
  })

  it('puts an IPv6 host in brackets', () => {
    expect(smbUrl('fe80::1', 'd1', 'x')).toBe('smb://[fe80::1]/d1/x')
  })
})

describe('isMacDesktop', () => {
  it('is a Mac with a mouse, not an iPad or other systems', () => {
    expect(isMacDesktop(MAC, 0)).toBe(true)
    expect(isMacDesktop(MAC, 5)).toBe(false) // iPadOS reports Macintosh, but has touch
    expect(isMacDesktop('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0)).toBe(false)
    expect(isMacDesktop('Mozilla/5.0 (Linux; Android 14)', 5)).toBe(false)
  })
})
