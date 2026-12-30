import type { ProbeReport, SmartDiskInfo } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { isOldReading, lastMeasured, withPowerStates } from '../smart-power'

const disks: SmartDiskInfo[] = [
  { name: 'd1', device: '/dev/sda', status: 'OK', standby: true, measuredAt: '2026-12-30T13:25:39.000Z' },
  { name: 'd2', device: '/dev/sdb', status: 'OK', measuredAt: '2026-12-30T13:25:40.000Z' },
  { name: 'd3', device: '/dev/sdc', status: 'OK', standby: true },
]

const power: ProbeReport = {
  disks: [
    { name: 'd1', device: '/dev/sda', status: 'Active' },
    { name: 'd2', device: '/dev/sdb', status: 'Standby' },
  ],
  timestamp: '2026-12-30T13:30:00.000Z',
  rawOutput: '',
}

describe('SMART page power states', () => {
  it('follow the power query, disks it does not know keep the report', () => {
    expect(withPowerStates(disks, power).map((disk) => [disk.name, disk.standby ?? false])).toEqual([
      ['d1', false],
      ['d2', true],
      ['d3', true],
    ])
    expect(withPowerStates(disks, undefined)).toBe(disks)
  })

  it('show the newest reading time, none without one', () => {
    expect(lastMeasured(disks)).toBe('2026-12-30T13:25:40.000Z')
    expect(lastMeasured([disks[2]])).toBeUndefined()
  })
})

describe('old readings', () => {
  it('are older than 90 s; without a reading time none is old', () => {
    const now = Date.parse('2026-12-30T13:30:00.000Z')
    expect(isOldReading('2026-12-30T13:28:31.000Z', now)).toBe(false)
    expect(isOldReading('2026-12-30T13:28:29.000Z', now)).toBe(true)
    expect(isOldReading(undefined, now)).toBe(false)
  })
})
