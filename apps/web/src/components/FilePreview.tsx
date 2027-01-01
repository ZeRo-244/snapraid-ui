import { useQuery } from '@tanstack/react-query'
import { Eye, ExternalLink } from 'lucide-react'
import { useState } from 'react'
import { useSelectedConfig } from '../hooks/useSelectedConfig'
import {
  filePreviewUrl,
  getFilePreviewInfo,
  getFileText,
} from '../lib/api/snapraid'
import { formatBytes } from '../lib/utils'
import * as m from '../paraglide/messages'
import { errorMessage } from './Feedback'
import { FinderLink } from './FinderLink'
import { LoadingHint } from './Skeleton'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog'

// Text previews show the start of the file
const TEXT_PREVIEW_BYTES = 256 * 1024

function PreviewBody({
  configPath,
  disk,
  path,
}: {
  configPath: string
  disk: string
  path: string
}) {
  const [failed, setFailed] = useState(false)
  const info = useQuery({
    queryKey: ['file-preview', configPath, disk, path],
    queryFn: () => getFilePreviewInfo(configPath, disk, path),
    retry: false,
  })
  const kind = info.data?.kind
  const text = useQuery({
    queryKey: ['file-preview-text', configPath, disk, path],
    queryFn: () => getFileText(configPath, disk, path, TEXT_PREVIEW_BYTES),
    enabled: kind === 'text',
    retry: false,
  })
  const url = filePreviewUrl(configPath, disk, path)

  if (info.isPending) return <LoadingHint>{m.preview_loading()}</LoadingHint>
  if (info.isError)
    return (
      <p className="text-sm text-destructive">{errorMessage(info.error)}</p>
    )
  if (failed)
    return (
      <p className="text-sm text-muted-foreground">
        {m.preview_unsupported_format({ mime: info.data.mime })}
      </p>
    )

  switch (kind) {
    case 'image':
      return (
        <img
          src={url}
          alt={path}
          onError={() => setFailed(true)}
          className="mx-auto max-h-[70vh] w-auto max-w-full object-contain"
        />
      )
    case 'video':
      return (
        // biome-ignore lint/a11y/useMediaCaption: files of the array have no captions
        <video
          src={url}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
          className="max-h-[70vh] w-full bg-black"
        />
      )
    case 'audio':
      return (
        // biome-ignore lint/a11y/useMediaCaption: files of the array have no captions
        <audio
          src={url}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
          className="w-full"
        />
      )
    case 'text':
      if (text.isPending)
        return <LoadingHint>{m.preview_loading()}</LoadingHint>
      if (text.isError)
        return (
          <p className="text-sm text-destructive">
            {errorMessage(text.error)}
          </p>
        )
      return (
        <div className="space-y-2">
          <pre className="max-h-[65vh] overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
            {text.data}
          </pre>
          {info.data.size > TEXT_PREVIEW_BYTES && (
            <p className="text-xs text-muted-foreground">
              {m.preview_text_cut({
                shown: formatBytes(TEXT_PREVIEW_BYTES),
                size: formatBytes(info.data.size),
              })}
            </p>
          )}
        </div>
      )
    default:
      return (
        <p className="text-sm text-muted-foreground">{m.preview_none()}</p>
      )
  }
}

/**
 * An eye icon that shows a file of the array in a dialog: images, videos and audio the browser can
 * play, the start of text files. Reading it spins up its disk like any access.
 */
export function FilePreview({ disk, path }: { disk?: string; path: string }) {
  const { selectedConfig } = useSelectedConfig()
  const [open, setOpen] = useState(false)
  if (!disk || !selectedConfig) return null
  const name = path.replace(/^.*\//, '')
  return (
    <>
      <button
        type="button"
        title={m.preview_open()}
        aria-label={m.preview_open()}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          setOpen(true)
        }}
        className="ml-1.5 inline-flex shrink-0 align-middle text-muted-foreground hover:text-foreground"
      >
        <Eye className="size-3.5" />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle className="pr-6 break-all">{name}</DialogTitle>
            <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs break-all">
              <span>
                {disk}/{path.replace(/^\/+/, '')}
              </span>
              <FinderLink disk={disk} path={path} />
              <a
                href={filePreviewUrl(selectedConfig, disk, path)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-sans hover:text-foreground"
              >
                <ExternalLink className="size-3.5" />
                {m.preview_new_tab()}
              </a>
            </DialogDescription>
          </DialogHeader>
          {open && (
            <PreviewBody configPath={selectedConfig} disk={disk} path={path} />
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
