import type { DuplicateDeletion, DuplicateFile } from '@shared/types'

export interface DuplicateCopy {
  disk: string
  path: string
  key: string
}

// Files with the same content, the one SnapRAID found first leads
export interface DuplicateGroup {
  id: string
  size: number // Of each copy
  copies: DuplicateCopy[]
  wasted: number // What deleting all but one copy frees
  deleted: DuplicateCopy[] // Copies deleted since the last sync, shown only on request, never deleted again
}

// Which copy stays: the one found first, or the one with the shortest path
export type KeepRule = 'first' | 'shortest'

const keyOf = (disk: string, path: string) => `${disk}\u0000${path}`

/**
 * Group dup's report by content. Each duplicate names an earlier file with the same content,
 * followed to the first one; copies deleted since the last sync go to `deleted` (never kept or
 * deleted). Groups with a single copy left are only kept when copies of them were deleted
 * (`isCandidate` tells the ones with something to clean up).
 */
export const duplicateGroups = (
  files: DuplicateFile[] | undefined,
): DuplicateGroup[] => {
  const parent = new Map<string, string>()
  const copies = new Map<string, DuplicateCopy & { gone: boolean }>()
  const add = (disk: string, path: string, gone: boolean) => {
    const key = keyOf(disk, path)
    const known = copies.get(key)
    if (known) known.gone ||= gone
    else copies.set(key, { disk, path, key, gone })
    return key
  }
  const sizes = new Map<string, number>()
  for (const file of files ?? []) {
    const key = add(file.disk, file.name, !!file.gone)
    const original = add(
      file.originalDisk,
      file.originalName,
      !!file.originalGone,
    )
    if (key !== original) parent.set(key, original)
    sizes.set(key, file.size)
  }
  const root = (key: string) => {
    const seen = new Set<string>()
    let current = key
    while (parent.has(current) && !seen.has(current)) {
      seen.add(current)
      current = parent.get(current) as string
    }
    return current
  }

  const groups = new Map<string, DuplicateGroup>()
  for (const copy of copies.values()) {
    const id = root(copy.key)
    const group = groups.get(id) ?? {
      id,
      size: 0,
      copies: [],
      wasted: 0,
      deleted: [],
    }
    groups.set(id, group)
    group.size = Math.max(group.size, sizes.get(copy.key) ?? 0)
    const entry = { disk: copy.disk, path: copy.path, key: copy.key }
    if (copy.gone) group.deleted.push(entry)
    else group.copies.push(entry)
  }
  return [...groups.values()]
    // Cleanup candidates have two copies left; one left with deleted ones is shown on request
    .filter(
      (group) =>
        group.copies.length > 1 ||
        (group.copies.length === 1 && group.deleted.length > 0),
    )
    .map((group) => {
      // The first one found leads, the others by disk and path
      const sorted = group.copies.sort(
        (a, b) =>
          Number(b.key === group.id) - Number(a.key === group.id) ||
          a.disk.localeCompare(b.disk) ||
          a.path.localeCompare(b.path),
      )
      return {
        ...group,
        copies: sorted,
        wasted: group.size * (sorted.length - 1),
        deleted: group.deleted.sort(
          (a, b) => a.disk.localeCompare(b.disk) || a.path.localeCompare(b.path),
        ),
      }
    })
    .sort((a, b) => b.wasted - a.wasted || a.id.localeCompare(b.id))
}

/** A group with something to clean up: at least two copies still there */
export const isCandidate = (group: DuplicateGroup) => group.copies.length > 1

/**
 * How many copies are left out because they were deleted since the last sync
 */
export const deletedCopies = (files: DuplicateFile[] | undefined): number => {
  const keys = new Set<string>()
  for (const file of files ?? []) {
    if (file.gone) keys.add(keyOf(file.disk, file.name))
    if (file.originalGone) keys.add(keyOf(file.originalDisk, file.originalName))
  }
  return keys.size
}

/**
 * The copy that stays: with a preferred text, the first copy whose path contains it, and none
 * (undefined: nothing of the group is deleted) when no copy does; without one, by the rule
 */
export const keptCopy = (
  group: DuplicateGroup,
  rule: KeepRule,
  prefer = '',
): DuplicateCopy | undefined => {
  const needle = prefer.trim().toLowerCase()
  if (needle) {
    return group.copies.find((copy) =>
      `${copy.disk}/${copy.path}`.toLowerCase().includes(needle),
    )
  }
  if (rule === 'shortest') {
    return group.copies.reduce((best, copy) =>
      copy.path.length < best.path.length ? copy : best,
    )
  }
  return group.copies[0]
}

/**
 * Every copy of the group but the one that stays; with none staying (null), every copy
 */
export const deletionsOf = (
  group: DuplicateGroup,
  keep: DuplicateCopy | null,
): DuplicateDeletion[] =>
  group.copies
    .filter((copy) => copy.key !== keep?.key)
    .map((copy) => ({
      disk: copy.disk,
      path: copy.path,
      keepDisk: keep?.disk ?? '',
      keepPath: keep?.path ?? '',
      size: group.size,
    }))

export type CopyMatcher = (copy: { disk: string; path: string }) => boolean

/**
 * What the search field matches, case-insensitive: plain text anywhere in the path (or exactly the disk
 * name); with * (any text, also across folders) or ? (one character) a pattern anywhere in
 * "disk/path", e.g. "rsync_phone*jpg"
 */
export const copyMatcher = (search: string): CopyMatcher => {
  const needle = search.trim().toLowerCase()
  if (!needle) return () => true
  if (/[*?]/.test(needle)) {
    const pattern = new RegExp(
      needle
        .split('')
        .map((char) =>
          char === '*'
            ? '.*'
            : char === '?'
              ? '.'
              : char.replace(/[.+^${}()|[\]\\]/g, '\\$&'),
        )
        .join(''),
      'i',
    )
    return (copy) => pattern.test(`${copy.disk}/${copy.path}`)
  }
  return (copy) =>
    copy.path.toLowerCase().includes(needle) ||
    copy.disk.toLowerCase() === needle
}

export const matchesGroup = (
  group: DuplicateGroup,
  search: string | CopyMatcher,
) => {
  const matches = typeof search === 'string' ? copyMatcher(search) : search
  return [...group.copies, ...group.deleted].some(matches)
}

/**
 * The groups a finished cleanup touched: those with a copy it deleted or skipped, or a copy that
 * stayed for one of them. Only their selections are reset, the others stay for the next batch.
 */
export const touchedGroups = (
  groups: DuplicateGroup[],
  files: ReadonlyArray<{
    disk: string
    path: string
    keepDisk?: string
    keepPath?: string
  }>,
): Set<string> => {
  const keys = new Set<string>()
  for (const file of files) {
    keys.add(keyOf(file.disk, file.path.replace(/^\/+/, '')))
    if (file.keepDisk || file.keepPath)
      keys.add(keyOf(file.keepDisk ?? '', (file.keepPath ?? '').replace(/^\/+/, '')))
  }
  return new Set(
    groups
      .filter((group) =>
        [...group.copies, ...group.deleted].some((copy) => keys.has(copy.key)),
      )
      .map((group) => group.id),
  )
}

// Smallest copy size the page shows by default: tiny identical files (single bytes, markers) are
// rarely real duplicates, they just share a trivial content
export const DEFAULT_MIN_SIZE = 4096

/** The minimum size as stored in the browser ('' = the default), in bytes */
export const minSizeOf = (stored: string): number => {
  const value = Number(stored)
  return stored !== '' && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_MIN_SIZE
}
