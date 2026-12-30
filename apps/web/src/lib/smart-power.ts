import type { ProbeReport, SmartDiskInfo } from '@shared/types'

/**
 * The SMART report with the power states of the cheaper power query, which follows the disks
 * between SMART reads: a disk shown asleep or awake there is so here too. Disks it doesn't know
 * keep what the report says.
 */
export const withPowerStates = (
  disks: SmartDiskInfo[],
  power: ProbeReport | undefined,
): SmartDiskInfo[] => {
  if (!power) return disks
  const states = new Map(power.disks.map((disk) => [disk.name, disk.status]))
  return disks.map((disk) => {
    const state = states.get(disk.name)
    if (state === 'Standby') return disk.standby ? disk : { ...disk, standby: true }
    if (state === 'Active' && disk.standby) {
      const { standby: _, ...awake } = disk
      return awake
    }
    return disk
  })
}

/** The newest reading the values come from, when the engine says when it measured */
export const lastMeasured = (disks: SmartDiskInfo[]): string | undefined =>
  disks
    .map((disk) => disk.measuredAt)
    .filter((time): time is string => !!time)
    .sort()
    .at(-1)
