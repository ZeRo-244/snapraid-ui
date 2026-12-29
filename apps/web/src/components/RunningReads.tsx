import type { ReadKind, RunningRead } from '@shared/types'
import { Loader2, Square } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useAbortRead, useRunningReads } from '../hooks/queries'
import { formatDate, formatDuration, formatRelativeTime, formatTime } from '../lib/utils'
import * as m from '../paraglide/messages'
import { getLocale } from '../paraglide/runtime'
import { errorMessage, useFeedback } from './Feedback'
import { Alert, AlertDescription, AlertTitle } from './ui/alert'
import { Button } from './ui/button'

export const READ_KIND_LABEL: Record<ReadKind, () => string> = {
  diff: m.reads_kind_diff,
  dup: m.reads_kind_dup,
  list: m.reads_kind_list,
}

// Re-renders every second while something runs, for the time it took so far
const useNow = (active: boolean) => {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

const elapsed = (read: RunningRead, now: number) =>
  formatDuration(Math.max(0, now - new Date(read.startedAt).getTime()))

export function StopReadButton({ read }: { read: RunningRead }) {
  const abort = useAbortRead()
  const { toast } = useFeedback()
  const stopping = read.aborting || abort.isPending
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={stopping}
      onClick={() =>
        abort.mutate(read.id, {
          onError: (error) => toast.error(errorMessage(error)),
        })
      }
    >
      {stopping ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <Square className="size-4" />
      )}
      {stopping ? m.reads_aborting() : m.reads_abort()}
    </Button>
  )
}

/**
 * Dashboard: diffs, duplicate searches and file lists running now, with a button to stop each.
 * They are no jobs, but load the whole content file and can take minutes.
 */
export function RunningReads() {
  const { data: reads } = useRunningReads()
  const now = useNow(!!reads?.length)
  if (!reads?.length) return null
  const locale = getLocale()
  return (
    <Alert>
      <Loader2 className="animate-spin" />
      <AlertTitle>{m.reads_running_title()}</AlertTitle>
      <AlertDescription>
        <ul className="mt-1 flex w-full flex-col gap-2">
          {reads.map((read) => (
            <li
              key={read.id}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span>
                {m.reads_running_item({
                  what: READ_KIND_LABEL[read.kind](),
                  array: read.configPath.replace(/^.*[/\\]/, ''),
                  time: formatTime(read.startedAt, locale),
                  elapsed: elapsed(read, now),
                })}
              </span>
              <StopReadButton read={read} />
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}

/**
 * Changes and duplicates pages: how old the result shown is, or the check running now
 */
export function ReadState({
  checkedAt,
  durationMs,
  running,
  lastSync,
}: {
  checkedAt: string | undefined
  durationMs: number | null | undefined
  running: RunningRead | null | undefined
  // When the last sync ran: one after the check changed what it shows
  lastSync?: string | null
}) {
  const now = useNow(!!running)
  const locale = getLocale()
  if (running) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <span className="flex items-center gap-2">
          <Loader2 className="size-4 animate-spin" />
          {m.reads_checking({
            time: formatTime(running.startedAt, locale),
            elapsed: elapsed(running, now),
          })}
        </span>
        <StopReadButton read={running} />
      </div>
    )
  }
  if (!checkedAt) return null
  const when = formatDate(checkedAt)
  const ago = formatRelativeTime(checkedAt, locale)
  const outdated =
    !!lastSync && new Date(lastSync).getTime() > new Date(checkedAt).getTime()
  return (
    <div className="flex flex-col gap-1 text-sm text-muted-foreground">
      <p>
        {durationMs != null
          ? m.reads_checked({ when, ago, duration: formatDuration(durationMs) })
          : m.reads_checked_no_duration({ when, ago })}
      </p>
      {outdated && lastSync && (
        <p className="text-amber-600 dark:text-amber-400">
          {m.reads_outdated({ when: formatDate(lastSync) })}
        </p>
      )}
    </div>
  )
}
