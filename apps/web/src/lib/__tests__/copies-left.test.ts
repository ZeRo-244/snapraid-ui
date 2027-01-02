import type { DiffReport, DupReport } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { copiesKey, copiesLeft, dupCurrent } from '../copies-left'

const dup = (pairs: [string, string, string, string][]): DupReport => ({
  duplicates: pairs.map(([disk, name, originalDisk, originalName]) => ({
    disk,
    name,
    originalDisk,
    originalName,
    size: 10,
  })),
  totalDuplicates: pairs.length,
  totalSize: 0,
  timestamp: '2027-01-01T12:00:00Z',
  rawOutput: '',
})

const diff = (removed: [string, string][]): DiffReport => ({
  files: removed.map(([disk, name]) => ({ status: 'removed', disk, name })),
  totalFiles: 0,
  equalFiles: 0,
  newFiles: 0,
  modifiedFiles: 0,
  deletedFiles: removed.length,
  movedFiles: 0,
  copiedFiles: 0,
  restoredFiles: 0,
  timestamp: '2027-01-01T13:00:00Z',
  rawOutput: '',
})

// a.jpg on d1, d2 and d3 (d3 names d2 as its original: one group over the chain)
const group = dup([
  ['d2', 'b/a.jpg', 'd1', 'a.jpg'],
  ['d3', 'c/a.jpg', 'd2', 'b/a.jpg'],
])

describe('copies left', () => {
  it('counts the other copies not deleted, confirmed by the diff', () => {
    const file = { disk: 'd1', path: 'a.jpg' }
    const result = copiesLeft(
      [file],
      group,
      diff([['d1', 'a.jpg']]),
      [],
      true,
    ).get(copiesKey(file))
    expect(result).toEqual({
      left: [
        { disk: 'd2', path: 'b/a.jpg' },
        { disk: 'd3', path: 'c/a.jpg' },
      ],
      deleted: 0,
      confirmed: true,
    })
  })

  it('a file dup does not name has no other copy', () => {
    const file = { disk: 'd4', path: 'unique.bin' }
    const result = copiesLeft([file], group, diff([['d4', 'unique.bin']]), [], true)
    expect(result.get(copiesKey(file))).toEqual({
      left: [],
      deleted: 0,
      confirmed: true,
    })
  })

  it('all copies deleted: none left', () => {
    const files = [
      { disk: 'd1', path: 'a.jpg' },
      { disk: 'd2', path: 'b/a.jpg' },
      { disk: 'd3', path: 'c/a.jpg' },
    ]
    const result = copiesLeft(
      files,
      group,
      diff([
        ['d1', 'a.jpg'],
        ['d2', 'b/a.jpg'],
        ['d3', 'c/a.jpg'],
      ]),
      [],
      true,
    )
    for (const file of files) {
      expect(result.get(copiesKey(file))).toMatchObject({
        left: [],
        deleted: 2,
        confirmed: true,
      })
    }
  })

  it('a copy only approved (deleted after the diff) counts as deleted, not confirmed', () => {
    const file = { disk: 'd1', path: 'a.jpg' }
    const result = copiesLeft(
      [file],
      group,
      diff([['d1', 'a.jpg']]),
      [{ disk: 'd2', path: 'b/a.jpg' }],
      true,
    ).get(copiesKey(file))
    expect(result).toEqual({
      left: [{ disk: 'd3', path: 'c/a.jpg' }],
      deleted: 1,
      confirmed: false,
    })
  })

  it('a file only approved is not confirmed', () => {
    const file = { disk: 'd1', path: 'a.jpg' }
    const result = copiesLeft([file], group, diff([]), [file], true)
    expect(result.get(copiesKey(file))?.confirmed).toBe(false)
  })

  it('a diff from before the last sync confirms nothing and marks nothing', () => {
    const file = { disk: 'd1', path: 'a.jpg' }
    const result = copiesLeft(
      [file],
      group,
      diff([
        ['d1', 'a.jpg'],
        ['d2', 'b/a.jpg'],
      ]),
      [file],
      false,
    ).get(copiesKey(file))
    expect(result).toMatchObject({ deleted: 0, confirmed: false })
    expect(result?.left).toHaveLength(2)
  })
})

describe('dup current', () => {
  it('needs a duplicate search from after the last sync', () => {
    expect(dupCurrent(undefined, undefined)).toBe(false)
    expect(dupCurrent('2027-01-01T12:00:00Z', undefined)).toBe(true)
    expect(dupCurrent('2027-01-01T12:00:00Z', '2027-01-01T11:00:00Z')).toBe(true)
    expect(dupCurrent('2027-01-01T12:00:00Z', '2027-01-01T13:00:00Z')).toBe(false)
  })
})
