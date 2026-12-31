import type { LogFile, RunResult } from '@shared/types'
import {
  Ban,
  CircleCheck,
  CircleDashed,
  CircleX,
  type LucideIcon,
  TriangleAlert,
} from 'lucide-react'
import * as m from '../paraglide/messages'

export const RESULT_ICONS: Record<RunResult, LucideIcon> = {
  ok: CircleCheck,
  warning: TriangleAlert,
  error: CircleX,
  aborted: Ban,
  incomplete: CircleDashed,
}

export const getResultLabel = (result: RunResult): string => {
  switch (result) {
    case 'ok':
      return m.run_result_ok()
    case 'warning':
      return m.run_result_warning()
    case 'error':
      return m.run_result_error()
    case 'aborted':
      return m.run_result_aborted()
    case 'incomplete':
      return m.run_result_incomplete()
  }
}

// A log without a final result that was written to this recently is probably still being written
const LIVE_LOG_MS = 2 * 60_000

/**
 * Still being written, as far as the list can tell: a job or a read (a diff from the Changes page or
 * the sync preview isn't a job) writes it, or it lacks its last lines for a moment after the end
 */
export const isLiveLog = (log: LogFile, now = Date.now()): boolean =>
  log.result === 'incomplete' &&
  !!log.modified &&
  now - Date.parse(log.modified) < LIVE_LOG_MS
