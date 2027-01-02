import type { DuplicateFile } from '@shared/types'
import { describe, expect, it } from 'vitest'
import {
  copyMatcher,
  deletedCopies,
  deletionsOf,
  duplicateGroups,
  isCandidate,
  keptCopy,
  matchesGroup,
  minSizeOf,
  touchedGroups,
} from '../duplicates'

const dup = (
  disk: string,
  name: string,
  originalDisk: string,
  originalName: string,
  size: number,
  extra: Partial<DuplicateFile> = {},
): DuplicateFile => ({ disk, name, originalDisk, originalName, size, ...extra })

describe('duplicateGroups', () => {
  it('groups copies by content, the first found leads, most space first', () => {
    const groups = duplicateGroups([
      dup('d2', 'backup/a.mkv', 'd1', 'movies/a.mkv', 100),
      dup('d1', 'old/a.mkv', 'd1', 'movies/a.mkv', 100),
      dup('d2', 'b.jpg', 'd1', 'photos/b.jpg', 500),
    ])
    expect(groups.map((group) => group.copies.map((c) => c.path))).toEqual([
      ['photos/b.jpg', 'b.jpg'],
      ['movies/a.mkv', 'old/a.mkv', 'backup/a.mkv'],
    ])
    expect(groups.map((group) => [group.size, group.wasted])).toEqual([
      [500, 500],
      [100, 200],
    ])
  })

  it('follows a duplicate of a duplicate to the first file', () => {
    const groups = duplicateGroups([
      dup('d1', 'b', 'd1', 'a', 10),
      dup('d1', 'c', 'd1', 'b', 10),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].copies.map((c) => c.path)).toEqual(['a', 'b', 'c'])
  })

  it('keeps deleted copies aside; a group with one copy left shows only because of them', () => {
    const files = [
      dup('d1', 'b', 'd1', 'a', 10, { gone: true }),
      dup('d1', 'y', 'd1', 'x', 10, { originalGone: true }),
      dup('d1', 'z', 'd1', 'x', 10, { originalGone: true }),
    ]
    const groups = duplicateGroups(files)
    expect(groups.map((group) => group.copies.map((c) => c.path))).toEqual([
      ['y', 'z'],
      ['a'],
    ])
    expect(groups.map((group) => group.deleted.map((c) => c.path))).toEqual([
      ['x'],
      ['b'],
    ])
    expect(groups.map(isCandidate)).toEqual([true, false])
    expect(groups.map((group) => group.wasted)).toEqual([10, 0])
    // The search finds a group by a deleted copy too
    expect(matchesGroup(groups[1], 'b')).toBe(true)
    expect(deletedCopies(files)).toBe(2)
  })
})

describe('keptCopy and deletionsOf', () => {
  const [group] = duplicateGroups([
    dup('d2', 'backup/2024/movies/a.mkv', 'd1', 'movies/long-name/a.mkv', 7),
    dup('d1', 'a.mkv', 'd1', 'movies/long-name/a.mkv', 7),
  ])

  it('keeps the first found, the shortest path, or the preferred one', () => {
    expect(keptCopy(group, 'first')?.path).toBe('movies/long-name/a.mkv')
    expect(keptCopy(group, 'shortest')?.path).toBe('a.mkv')
    expect(keptCopy(group, 'shortest', 'BACKUP/')?.path).toBe(
      'backup/2024/movies/a.mkv',
    )
    // Also matches the disk
    expect(keptCopy(group, 'first', 'd2/')?.disk).toBe('d2')
    // No match: no copy stays, nothing of the group is deleted
    expect(keptCopy(group, 'first', 'nowhere')).toBeUndefined()
  })

  it('deletes every other copy, naming the one that stays', () => {
    expect(deletionsOf(group, keptCopy(group, 'shortest') ?? null)).toEqual([
      {
        disk: 'd1',
        path: 'movies/long-name/a.mkv',
        keepDisk: 'd1',
        keepPath: 'a.mkv',
        size: 7,
      },
      {
        disk: 'd2',
        path: 'backup/2024/movies/a.mkv',
        keepDisk: 'd1',
        keepPath: 'a.mkv',
        size: 7,
      },
    ])
  })

  it('matches a search in any copy path or a disk name', () => {
    expect(matchesGroup(group, 'backup')).toBe(true)
    expect(matchesGroup(group, 'D2')).toBe(true)
    expect(matchesGroup(group, 'd')).toBe(false)
    expect(matchesGroup(group, '')).toBe(true)
  })
})

describe('deletionsOf with no copy staying', () => {
  it('deletes every copy, with an empty copy to keep', () => {
    const [group] = duplicateGroups([dup('d1', 'b', 'd1', 'a', 5)])
    expect(deletionsOf(group, null)).toEqual([
      { disk: 'd1', path: 'a', keepDisk: '', keepPath: '', size: 5 },
      { disk: 'd1', path: 'b', keepDisk: '', keepPath: '', size: 5 },
    ])
  })
})

describe('copyMatcher', () => {
  const copy = (disk: string, path: string) => ({ disk, path })

  it('matches plain text in the path, or the disk name', () => {
    expect(copyMatcher('')(copy('d1', 'x'))).toBe(true)
    expect(copyMatcher('CAMERA')(copy('d4', 'rsync_phone/DCIM/Camera/a.jpg'))).toBe(true)
    expect(copyMatcher('d4')(copy('d4', 'x'))).toBe(true)
    expect(copyMatcher('d4')(copy('d1', 'x'))).toBe(false)
  })

  it('takes * and ? as wildcards anywhere in disk/path', () => {
    const matches = copyMatcher('rsync_phone*jpg')
    expect(matches(copy('d4', 'rsync_phone/DCIM/Camera/IMG_1.JPG'))).toBe(true)
    expect(matches(copy('d4', 'rsync_phone/DCIM/Camera/VID_1.mp4'))).toBe(false)
    expect(matches(copy('d4', 'poco f1/DCIM/a.jpg'))).toBe(false)
    expect(copyMatcher('d4/*.mp4')(copy('d4', 'a/b.mp4'))).toBe(true)
    expect(copyMatcher('IMG_000?.jpg')(copy('d1', 'x/IMG_0007.jpg'))).toBe(true)
    expect(copyMatcher('IMG_000?.jpg')(copy('d1', 'x/IMG_00077.jpg'))).toBe(false)
  })

  it('takes other characters literally', () => {
    expect(copyMatcher('*(1).jpg')(copy('d1', 'a (1).jpg'))).toBe(true)
    expect(copyMatcher('*(1).jpg')(copy('d1', 'a 1xjpg'))).toBe(false)
    expect(copyMatcher('a+b*')(copy('d1', 'a+b.txt'))).toBe(true)
  })
})

describe('touched groups', () => {
  it('finds the groups of deleted, skipped and kept copies, not the others', () => {
    const groups = duplicateGroups([
      dup('d2', 'a', 'd1', 'a', 1),
      dup('d2', 'b', 'd1', 'b', 2),
      dup('d2', 'c', 'd1', 'c', 3),
    ])
    const id = (path: string) =>
      groups.find((group) => group.copies.some((copy) => copy.path === path))
        ?.id as string
    const touched = touchedGroups(groups, [
      { disk: 'd2', path: '/a', keepDisk: 'd1', keepPath: 'a' }, // deleted
      { disk: 'd9', path: 'x', keepDisk: 'd1', keepPath: 'b' }, // its kept copy is in b's group
    ])
    expect([...touched].sort()).toEqual([id('a'), id('b')].sort())
    expect(touched.has(id('c'))).toBe(false)
  })
})

describe('preferred copy without a match', () => {
  it('keeps no copy, so nothing of the group is deleted', () => {
    const [group] = duplicateGroups([dup('d2', 'poco/a.jpg', 'd1', 'old/a.jpg', 9)])
    expect(keptCopy(group, 'first', 'rsync_phone/DCIM')).toBeUndefined()
    expect(keptCopy(group, 'first', 'POCO')?.path).toBe('poco/a.jpg')
    expect(keptCopy(group, 'first', '  ')?.path).toBe('old/a.jpg')
  })
})

describe('minimum size', () => {
  it('defaults to 4 KiB, 0 shows every size', () => {
    expect(minSizeOf('')).toBe(4096)
    expect(minSizeOf('0')).toBe(0)
    expect(minSizeOf('1048576')).toBe(1048576)
    expect(minSizeOf('x')).toBe(4096)
  })
})
