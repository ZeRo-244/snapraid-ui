import type { SnapRaidStatus } from '@shared/types'

/**
 * Unscrubbed blocks with their share of the array in 0.1 % steps; a share that rounds to 0 but isn't
 * shows as "< 0.1 %", not as nothing left
 */
export const formatUnscrubbed = (
  status: Pick<SnapRaidStatus, 'unscrubbedBlocks' | 'totalBlocks'>,
  locale: string,
): string => {
  const { unscrubbedBlocks: blocks, totalBlocks: total } = status
  if (blocks === undefined || !total) return '–'
  const percent = (blocks / total) * 100
  const share =
    blocks > 0 && percent < 0.05
      ? `< ${(0.1).toLocaleString(locale, { minimumFractionDigits: 1 })} %`
      : `${percent.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`
  return `${blocks.toLocaleString(locale)} (${share})`
}
