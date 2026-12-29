import type { DiffReport, DupReport, LastRead } from '@shared/types'
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  abortRead,
  getDiff,
  getDup,
  getLastRead,
  getRunningReads,
} from '../../lib/api/snapraid'
import { queryKeys } from './keys'

// Often enough to see a read start and end, it only asks the server's memory
const RUNNING_POLL_MS = 3000

/**
 * Diffs, duplicate searches and file lists running now, wherever they were started
 */
export const useRunningReads = () =>
  useQuery({
    queryKey: queryKeys.runningReads,
    queryFn: getRunningReads,
    refetchInterval: RUNNING_POLL_MS,
  })

type Kept = { diff: DiffReport; dup: DupReport }

/**
 * The last diff or duplicate search; nothing runs for it. Kept until the next check, and
 * followed while one runs (also one started elsewhere), so its result shows up when it ends.
 */
export const useLastRead = <K extends keyof Kept>(
  kind: K,
  configPath: string | undefined,
) =>
  useQuery({
    queryKey: queryKeys.lastRead(kind, configPath ?? ''),
    queryFn: configPath
      ? () => getLastRead(kind, configPath) as Promise<LastRead<Kept[K]>>
      : skipToken,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.running ? RUNNING_POLL_MS : false,
  })

/**
 * Run the diff or duplicate search now; its result comes in through useLastRead
 */
export const useCheckRead = (kind: keyof Kept, configPath: string | undefined) => {
  const queryClient = useQueryClient()
  const refresh = () => {
    queryClient.invalidateQueries({
      queryKey: queryKeys.lastRead(kind, configPath ?? ''),
    })
    queryClient.invalidateQueries({ queryKey: queryKeys.runningReads })
  }
  return useMutation({
    mutationFn: async () => {
      if (!configPath) return
      const run = kind === 'diff' ? getDiff(configPath) : getDup(configPath)
      // The read shows as running at once, on this page and the dashboard
      setTimeout(refresh, 300)
      await run
    },
    onSettled: refresh,
  })
}

export const useAbortRead = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: abortRead,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.runningReads })
      queryClient.invalidateQueries({ queryKey: ['last-read'] })
    },
  })
}
