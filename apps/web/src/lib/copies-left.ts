import type { DiffReport, DupReport } from '@shared/types'

export interface CopyRef {
  disk: string
  path: string
}

// What is left of a deleted file's content: copies with the same content SnapRAID knows from
// the last sync (dup reads the content file) that are not deleted
export interface CopiesLeft {
  left: CopyRef[] // Other copies still there, as far as the last check knows
  deleted: number // Other copies deleted too
  // The last check agrees: it lists this file and every other deleted copy as removed. Copies it
  // doesn't list count as still there, as of the time it ran.
  confirmed: boolean
}

const keyOf = (disk: string, path: string) =>
  `${disk}\u0000${path.replace(/^\/+/, '')}`

/**
 * Copies left of each deleted file. `dup` must be from after the last sync (the content file is
 * the same until the next sync); a file it doesn't name has no other copy (or is empty, or
 * without complete hashes: dup leaves those out). A copy counts as deleted when the last diff
 * lists it as removed or its deletion is approved; `diffCurrent` false = the diff is from before
 * the last sync and confirms nothing.
 */
export const copiesLeft = (
  files: ReadonlyArray<CopyRef>,
  dup: DupReport,
  diff: DiffReport | undefined,
  approvedDeleted: ReadonlyArray<CopyRef>,
  diffCurrent: boolean,
): Map<string, CopiesLeft> => {
  const parent = new Map<string, string>()
  const refs = new Map<string, CopyRef>()
  const find = (key: string): string => {
    let root = key
    while (parent.has(root) && parent.get(root) !== root)
      root = parent.get(root) as string
    // Shorten the path for the next lookup
    let current = key
    while (current !== root) {
      const next = parent.get(current) as string
      parent.set(current, root)
      current = next
    }
    return root
  }
  const add = (disk: string, path: string) => {
    const key = keyOf(disk, path)
    if (!refs.has(key)) {
      refs.set(key, { disk, path: path.replace(/^\/+/, '') })
      parent.set(key, key)
    }
    return key
  }
  for (const file of dup.duplicates) {
    const a = find(add(file.disk, file.name))
    const b = find(add(file.originalDisk, file.originalName))
    if (a !== b) parent.set(a, b)
  }
  const members = new Map<string, string[]>()
  for (const key of refs.keys()) {
    const root = find(key)
    const list = members.get(root) ?? []
    list.push(key)
    members.set(root, list)
  }

  const removed = new Set(
    diffCurrent
      ? (diff?.files ?? [])
          .filter((file) => file.status === 'removed' && file.disk)
          .map((file) => keyOf(file.disk as string, file.name))
      : [],
  )
  const approved = new Set(approvedDeleted.map((a) => keyOf(a.disk, a.path)))
  const isDeleted = (key: string) => removed.has(key) || approved.has(key)

  const result = new Map<string, CopiesLeft>()
  for (const file of files) {
    const key = keyOf(file.disk, file.path)
    const others = refs.has(key)
      ? (members.get(find(key)) ?? []).filter((other) => other !== key)
      : []
    const gone = others.filter(isDeleted)
    result.set(key, {
      left: others
        .filter((other) => !isDeleted(other))
        .map((other) => refs.get(other) as CopyRef)
        .sort(
          (a, b) => a.disk.localeCompare(b.disk) || a.path.localeCompare(b.path),
        ),
      deleted: gone.length,
      confirmed: removed.has(key) && gone.every((other) => removed.has(other)),
    })
  }
  return result
}

export const copiesKey = (file: CopyRef) => keyOf(file.disk, file.path)

/**
 * The duplicate search can tell copies only when it ran after the last sync: a sync changes the
 * content file it reads
 */
export const dupCurrent = (
  dupTimestamp: string | undefined,
  lastSync: string | undefined,
) =>
  !!dupTimestamp &&
  (!lastSync || new Date(dupTimestamp).getTime() >= new Date(lastSync).getTime())
