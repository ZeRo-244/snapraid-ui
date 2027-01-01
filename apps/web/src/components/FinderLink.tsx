import { FolderOpen } from 'lucide-react'
import { useEffect, useState } from 'react'
import { finderUrl } from '../lib/finder-link'
import * as m from '../paraglide/messages'

/**
 * A small icon that opens the file in the Mac's Finder through the Samba share of its disk; nothing
 * on other systems. Worked out in the browser, the server can't know which system it is.
 */
export function FinderLink({ disk, path }: { disk?: string; path: string }) {
  const [href, setHref] = useState<string | null>(null)
  useEffect(() => setHref(finderUrl(disk, path)), [disk, path])
  if (!href) return null
  return (
    <a
      href={href}
      title={m.finder_link_title({ url: href })}
      aria-label={m.finder_link_label()}
      onClick={(event) => event.stopPropagation()}
      className="ml-1.5 inline-flex shrink-0 align-middle text-muted-foreground hover:text-foreground"
    >
      <FolderOpen className="size-3.5" />
    </a>
  )
}
