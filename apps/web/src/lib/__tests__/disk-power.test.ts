import { describe, expect, it } from 'vitest'
import { disksToSpinDown } from '../disk-power'

const state = (name: string, status: 'Active' | 'Standby' | 'Idle' | 'Unknown') => ({
  name,
  device: `/dev/${name}`,
  status,
})

describe('disksToSpinDown', () => {
  it('leaves out disks shown asleep', () => {
    expect(
      disksToSpinDown(
        ['d1', 'd2', 'parity'],
        [state('d1', 'Standby'), state('d2', 'Active'), state('parity', 'Idle')],
      ),
    ).toEqual(['d2', 'parity'])
  })

  it('sends disks without a known state', () => {
    expect(disksToSpinDown(['d1', 'd2'], [state('d1', 'Unknown')])).toEqual(['d1', 'd2'])
    expect(disksToSpinDown(['d1'], undefined)).toEqual(['d1'])
  })

  it('is empty when all are asleep', () => {
    expect(disksToSpinDown(['d1'], [state('d1', 'Standby')])).toEqual([])
  })
})
