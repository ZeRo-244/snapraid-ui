import type { DuplicateCleanupStatus } from '@shared/types'
import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { cancelDuplicateCleanup } from '../lib/api/snapraid'
import { formatBytes, formatRelativeTime } from '../lib/utils'
import * as m from '../paraglide/messages'
import { getLocale } from '../paraglide/runtime'
import { errorMessage, useFeedback } from './Feedback'
import { Button } from './ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog'
import { Progress } from './ui/progress'

/**
 * Progress of a duplicate cleanup running on the server, with Cancel. Closing it doesn't stop the
 * cleanup; the Duplicates page opens it again while one runs.
 */
export function DuplicateCleanupDialog({
  status,
  open,
  onOpenChange,
}: {
  status: DuplicateCleanupStatus | null | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { toast } = useFeedback()
  const [cancelling, setCancelling] = useState<number | null>(null)
  if (!status) return null
  const running = status.phase !== 'done'
  const audit = status.audit

  const cancel = async () => {
    setCancelling(status.id)
    try {
      await cancelDuplicateCleanup()
    } catch (error) {
      setCancelling(null)
      toast.error(errorMessage(error))
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{m.cleanup_title()}</DialogTitle>
          <DialogDescription>
            {running ? m.cleanup_runs_on() : m.cleanup_finished()}
          </DialogDescription>
        </DialogHeader>

        {status.phase === 'dup' && (
          <p className="flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" />
            {m.cleanup_phase_dup()}
          </p>
        )}

        {status.phase === 'positions' && (
          <p className="flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" />
            {m.cleanup_phase_positions()}
          </p>
        )}

        {status.phase === 'audit' && (
          <div className="space-y-2">
            <p className="text-sm">{m.cleanup_phase_audit()}</p>
            <Progress value={audit?.percent ?? 0} />
            <p className="flex flex-wrap justify-between gap-3 text-sm text-muted-foreground tabular-nums">
              <span>
                {formatBytes((audit?.processedMB ?? 0) * 1000 * 1000)} /{' '}
                {formatBytes(status.auditBytes)}
              </span>
              <span>
                {audit?.speedMBs !== undefined &&
                  m.cleanup_speed({ speed: String(audit.speedMBs) })}
                {audit?.etaMinutes !== undefined &&
                  ` · ${m.cleanup_eta({ minutes: String(audit.etaMinutes) })}`}
              </span>
            </p>
          </div>
        )}

        {status.phase === 'deleting' && (
          <div className="space-y-2">
            <Progress value={(status.index / Math.max(1, status.total)) * 100} />
            <p className="text-sm text-muted-foreground tabular-nums">
              {m.cleanup_copy_of({
                index: String(Math.min(status.index + 1, status.total)),
                total: String(status.total),
              })}
            </p>
            {status.current && (
              <p className="font-mono text-xs break-all text-muted-foreground">
                {status.current.disk}/{status.current.path}
              </p>
            )}
          </div>
        )}

        {!running && (
          <div className="space-y-1 text-sm">
            {status.error ? (
              <p className="text-destructive">
                {m.cleanup_failed({ error: status.error })}
              </p>
            ) : (
              <>
                {status.cancelled && <p>{m.cleanup_cancelled()}</p>}
                <p>
                  {m.cleanup_result({
                    deleted: String(status.deleted.length),
                    size: formatBytes(
                      status.deleted.reduce((sum, file) => sum + file.size, 0),
                    ),
                    skipped: String(status.skipped.length),
                  })}
                </p>
                {status.affectedFiles !== undefined && (
                  <p className="text-muted-foreground">
                    {status.affectedDiffAt
                      ? m.cleanup_positions_basis({
                          count: String(status.affectedFiles),
                          when: formatRelativeTime(
                            status.affectedDiffAt,
                            getLocale(),
                          ),
                        })
                      : m.cleanup_positions_basis_no_diff({
                          count: String(status.affectedFiles),
                        })}
                  </p>
                )}
              </>
            )}
          </div>
        )}

        <DialogFooter>
          {running ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {m.cleanup_hide()}
              </Button>
              <Button
                variant="destructive"
                onClick={cancel}
                disabled={cancelling === status.id}
              >
                {cancelling === status.id
                  ? m.cleanup_cancelling()
                  : m.cleanup_cancel()}
              </Button>
            </>
          ) : (
            <Button onClick={() => onOpenChange(false)}>
              {m.common_close()}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
