import type { DiskPowerStatus } from '@shared/types'

/**
 * The disks "Spin down all" sends down: all of the array except those shown asleep. SnapRAID's spin
 * down talks to the drive first, so a sleeping disk would be woken by it (and spun down again) or not
 * answer at all. A disk without a known state is sent, as before.
 */
export const disksToSpinDown = (
  names: readonly string[],
  powerStates: readonly DiskPowerStatus[] | undefined,
): string[] => {
  const asleep = new Set(
    (powerStates ?? [])
      .filter((disk) => disk.status === 'Standby')
      .map((disk) => disk.name),
  )
  return names.filter((name) => !asleep.has(name))
}
