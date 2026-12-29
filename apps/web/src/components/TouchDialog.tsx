import * as m from '../paraglide/messages'
import { Button } from './ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog'

interface TouchDialogProps {
  onClose: () => void
  onConfirm: () => void
}

/**
 * Asks before touch: it changes the modification time of files on the data disks, which other
 * tools (backups, rsync, media servers) can read as a change
 */
export const TouchDialog = ({ onClose, onConfirm }: TouchDialogProps) => (
  <Dialog
    open
    onOpenChange={(open) => {
      if (!open) onClose()
    }}
  >
    <DialogContent
      className="flex max-h-[90vh] flex-col gap-0 p-0 sm:max-w-xl"
      onInteractOutside={(e) => e.preventDefault()}
    >
      <DialogHeader className="p-6 pr-12 pb-4">
        <DialogTitle>{m.touch_dialog_title()}</DialogTitle>
        <DialogDescription>{m.touch_dialog_intro()}</DialogDescription>
      </DialogHeader>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 pb-2">
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
          {m.touch_dialog_effect()}
        </p>
        <p className="text-sm text-muted-foreground">
          {m.touch_dialog_job_hint()}
        </p>
        <p className="break-all rounded-md bg-muted px-2.5 py-2 font-mono text-xs text-muted-foreground">
          snapraid touch
        </p>
      </div>

      <DialogFooter className="p-6 pt-4">
        <Button variant="outline" onClick={onClose}>
          {m.common_cancel()}
        </Button>
        <Button variant="destructive" onClick={onConfirm}>
          {m.touch_dialog_start()}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
)
