import { describe, expect, it } from 'vitest'
import { formatUnscrubbed } from '../scrub-blocks'

describe('formatUnscrubbed', () => {
  it('shows the count and the share in 0.1 % steps', () => {
    expect(formatUnscrubbed({ unscrubbedBlocks: 2_500, totalBlocks: 10_000 }, 'en')).toBe('2,500 (25.0 %)')
    expect(formatUnscrubbed({ unscrubbedBlocks: 1_234, totalBlocks: 10_000 }, 'en')).toBe('1,234 (12.3 %)')
    expect(formatUnscrubbed({ unscrubbedBlocks: 0, totalBlocks: 10_000 }, 'en')).toBe('0 (0.0 %)')
  })

  it('does not round a few blocks down to nothing', () => {
    expect(formatUnscrubbed({ unscrubbedBlocks: 16_890, totalBlocks: 61_000_000 }, 'en')).toBe('16,890 (< 0.1 %)')
  })

  it('uses the locale', () => {
    expect(formatUnscrubbed({ unscrubbedBlocks: 1_234, totalBlocks: 10_000 }, 'de')).toBe('1.234 (12,3 %)')
  })

  it('shows a dash without block counts', () => {
    expect(formatUnscrubbed({}, 'en')).toBe('–')
    expect(formatUnscrubbed({ unscrubbedBlocks: 0, totalBlocks: 0 }, 'en')).toBe('–')
  })
})
