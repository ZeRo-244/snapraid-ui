import type { DuplicateDeletion, DuplicateSkip } from '@shared/types'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  AlertTriangle,
  CircleCheck,
  Copy,
  History,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ConfigBar } from '../components/ConfigBar'
import { DuplicateCleanupDialog } from '../components/DuplicateCleanupDialog'
import { errorMessage, useFeedback } from '../components/Feedback'
import { FilePreview } from '../components/FilePreview'
import { FinderLink } from '../components/FinderLink'
import { PageLayout } from '../components/PageLayout'
import { ReadState } from '../components/RunningReads'
import { SegmentedControl } from '../components/SegmentedControl'
import { LoadingHint } from '../components/Skeleton'
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Checkbox } from '../components/ui/checkbox'
import { Input } from '../components/ui/input'
import { RadioGroup, RadioGroupItem } from '../components/ui/radio-group'
import {
  useCheckRead,
  useLastRead,
  useLastRuns,
  useSyncApprovals,
} from '../hooks/queries'
import { queryKeys } from '../hooks/queries/keys'
import { useJob } from '../hooks/useJob'
import { useSelectedConfig } from '../hooks/useSelectedConfig'
import { useStoredText } from '../hooks/useStoredText'
import { Select } from '../components/Select'
import {
  getDuplicateCleanup,
  ReadStoppedError,
  startDuplicateCleanup,
} from '../lib/api/snapraid'
import {
  copyMatcher,
  deletedCopies,
  deletionsOf,
  type DuplicateCopy,
  type DuplicateGroup,
  duplicateGroups,
  isCandidate,
  type KeepRule,
  keptCopy,
  matchesGroup,
  minSizeOf,
  touchedGroups,
} from '../lib/duplicates'
import { cn, formatBytes } from '../lib/utils'
import * as m from '../paraglide/messages'

export const Route = createFileRoute('/duplicates')({
  component: DuplicatesPage,
})

// A long list stays usable, the search narrows it down
const MAX_GROUPS = 100
// The backend deletes at most this many copies at once (MAX_DUPLICATE_DELETIONS)
const MAX_DELETIONS = 5000
// Approvals an array may have at most (MAX_APPROVALS): each deleted copy is one until the next sync
const MAX_APPROVALS = 100_000
// Choices of the minimum size, in bytes (0 = every size)
const MIN_SIZES = [0, 1024, 4096, 65_536, 1_048_576, 104_857_600]

const SKIP_REASON: Record<DuplicateSkip['reason'], () => string> = {
  changed_since_sync: m.duplicates_reason_changed,
  missing: m.duplicates_reason_missing,
  size_differs: m.duplicates_reason_size,
  content_differs: m.duplicates_reason_content,
  not_duplicate: m.duplicates_reason_not_duplicate,
  kept_copy_deleted: m.duplicates_reason_kept,
  outside_disk: m.duplicates_reason_outside,
  unknown_disk: m.duplicates_reason_unknown_disk,
  failed: m.duplicates_reason_failed,
  parity_overlap: m.duplicates_reason_overlap,
}

interface CleanupResult {
  deleted: DuplicateDeletion[]
  skipped: DuplicateSkip[]
  approved?: number
}

function DuplicatesPage() {
  const { selectedConfig } = useSelectedConfig()
  const job = useJob()
  // dup reads only the content file, but all of it: only on request. The page shows the last
  // search until the next; the server checks which copies are still there.
  const last = useLastRead('dup', selectedConfig || undefined)
  const check = useCheckRead('dup', selectedConfig || undefined)
  const { toast } = useFeedback()
  const runCheck = () =>
    check.mutate(undefined, {
      onError: (error) =>
        error instanceof ReadStoppedError
          ? toast.info(m.reads_stopped())
          : toast.error(m.duplicates_error({ error: errorMessage(error) })),
    })
  const running = last.data?.running ?? null
  const checking = check.isPending || !!running
  const result = last.data?.result
  const { data: lastRuns } = useLastRuns(selectedConfig || undefined)

  return (
    <PageLayout
      title={m.dup_title()}
      description={<p className="max-w-3xl">{m.duplicates_intro()}</p>}
      actions={
        selectedConfig && (
          <Button
            variant="outline"
            onClick={runCheck}
            disabled={checking || job.isRunning}
          >
            <RefreshCw className={cn('size-4', checking && 'animate-spin')} />
            {m.recovery_refresh()}
          </Button>
        )
      }
    >
      <ConfigBar>
        <ReadState
          checkedAt={result?.timestamp}
          durationMs={last.data?.durationMs}
          running={running}
          lastSync={lastRuns?.sync?.timestamp}
        />
        {last.isLoading || (checking && !result) ? (
          <LoadingHint>{m.duplicates_loading()}</LoadingHint>
        ) : last.error ? (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertDescription>
              {m.duplicates_error({ error: errorMessage(last.error) })}
            </AlertDescription>
          </Alert>
        ) : !result ? (
          <Card className="flex flex-col items-start gap-3 p-6">
            <p className="text-sm text-muted-foreground">
              {m.reads_never_checked_dup()}
            </p>
            <Button onClick={runCheck} disabled={job.isRunning}>
              <Search className="size-4" />
              {m.reads_check_now()}
            </Button>
          </Card>
        ) : (
          <DuplicatesContent
            key={selectedConfig}
            configPath={selectedConfig}
            groups={duplicateGroups(result.duplicates)}
            deletedCount={deletedCopies(result.duplicates)}
            refetch={() => last.refetch()}
          />
        )}
      </ConfigBar>
    </PageLayout>
  )
}

function DuplicatesContent({
  configPath,
  groups,
  deletedCount,
  refetch,
}: {
  configPath: string
  groups: DuplicateGroup[]
  deletedCount: number
  refetch: () => void
}) {
  const { confirm, toast } = useFeedback()
  const job = useJob()
  const [rule, setRule] = useState<KeepRule>('first')
  // Remembered in the browser, still there after leaving the page
  const [prefer, setPrefer] = useStoredText('snapraid:duplicates-prefer')
  const [search, setSearch] = useStoredText('snapraid:duplicates-search')
  const [minSizeText, setMinSizeText] = useStoredText(
    'snapraid:duplicates-min-size',
  )
  const minSize = minSizeOf(minSizeText)
  // Copies picked by hand win over the rule, by group; "" = none stays, every copy goes
  const [picked, setPicked] = useState<Map<string, string>>(new Map())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)
  const approvals = useSyncApprovals(configPath)
  const [result, setResult] = useState<CleanupResult | null>(null)
  const queryClient = useQueryClient()
  // The cleanup runs on the server; followed here while it runs, also one started before the page opened
  const cleanupQuery = useQuery({
    queryKey: ['duplicate-cleanup'],
    queryFn: getDuplicateCleanup,
    refetchInterval: (query) =>
      query.state.data && query.state.data.phase !== 'done' ? 1000 : false,
  })
  const cleanup = cleanupQuery.data
  const cleanupRunning = !!cleanup && cleanup.phase !== 'done'
  const [followed, setFollowed] = useState<number | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const handled = useRef<number | null>(null)
  useEffect(() => {
    if (cleanup && cleanup.phase !== 'done' && followed === null) {
      setFollowed(cleanup.id)
      setDialogOpen(true)
    }
  }, [cleanup, followed])
  useEffect(() => {
    if (
      !cleanup ||
      cleanup.id !== followed ||
      cleanup.phase !== 'done' ||
      handled.current === cleanup.id
    )
      return
    handled.current = cleanup.id
    setResult({
      deleted: cleanup.deleted,
      skipped: cleanup.skipped,
      approved: cleanup.approved,
    })
    // Only the groups it touched start over; what was picked elsewhere meanwhile stays
    const touched = touchedGroups(groups, [...cleanup.deleted, ...cleanup.skipped])
    setSelected((prev) => new Set([...prev].filter((id) => !touched.has(id))))
    setPicked(
      (prev) => new Map([...prev].filter(([id]) => !touched.has(id))),
    )
    // They show as approved on the Changes page, and drop out of the groups here
    queryClient.invalidateQueries({
      queryKey: queryKeys.syncApprovals(configPath),
    })
    refetch()
  }, [cleanup, followed, configPath, queryClient, refetch, groups])
  // Copies deleted since the last sync (approved for the next one, or removed in the last diff)
  const [hideDeleted, setHideDeleted] = useState(true)

  // null: none stays, every copy goes (picked so); undefined: no copy matches the preferred text,
  // nothing of the group is deleted until one is picked by hand
  const keepOf = (group: DuplicateGroup): DuplicateCopy | null | undefined =>
    picked.get(group.id) === ''
      ? null
      : (group.copies.find((copy) => copy.key === picked.get(group.id)) ??
        keptCopy(group, rule, prefer))
  const deletable = (group: DuplicateGroup) =>
    isCandidate(group) && keepOf(group) !== undefined

  // Groups of copies below the minimum size aren't shown at all
  const sized = useMemo(
    () => groups.filter((group) => group.size >= minSize),
    [groups, minSize],
  )
  const tooSmall = groups.filter(isCandidate).length -
    sized.filter(isCandidate).length
  // Only groups with something to clean up, unless deleted copies are shown too
  const candidates = useMemo(() => sized.filter(isCandidate), [sized])
  const shown = hideDeleted ? candidates : sized
  const visible = useMemo(() => {
    const matches = copyMatcher(search)
    return shown.filter((group) => matchesGroup(group, matches))
  }, [shown, search])
  const chosen = candidates.filter(
    (group) => selected.has(group.id) && deletable(group),
  )
  // Only deletable groups are chosen: their copy that stays is known, or none stays (null)
  const deletions = chosen.flatMap((group) =>
    deletionsOf(group, keepOf(group) ?? null),
  )
  const freed = deletions.reduce((sum, file) => sum + file.size, 0)
  const totalCopies = candidates.reduce(
    (sum, g) => sum + g.copies.length - 1,
    0,
  )
  const totalWasted = candidates.reduce((sum, g) => sum + g.wasted, 0)
  const visibleCandidates = visible.filter(deletable)
  const allVisibleSelected =
    visibleCandidates.length > 0 &&
    visibleCandidates.every((group) => selected.has(group.id))

  const toggle = (id: string, checked: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  const toggleVisible = (checked: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      for (const group of visibleCandidates) {
        if (checked) next.add(group.id)
        else next.delete(group.id)
      }
      return next
    })

  const handleDelete = async () => {
    if (deletions.length > MAX_DELETIONS) {
      toast.error(m.duplicates_too_many({ max: String(MAX_DELETIONS) }))
      return
    }
    // Copies deleted since the sync are never offered again, so each one is a new approval
    const approvalsNow = approvals.data?.length ?? 0
    if (approvalsNow + deletions.length > MAX_APPROVALS) {
      toast.error(
        m.server_error_too_many_approvals({
          count: String(approvalsNow),
          adding: String(deletions.length),
          max: String(MAX_APPROVALS),
        }),
      )
      return
    }
    // Groups where no copy stays lose their content for good after the next sync
    const noneStays = chosen.filter((group) => !keepOf(group)).length
    const confirmed = await confirm({
      title: m.duplicates_confirm_title(),
      message: [
        m.duplicates_confirm({
          count: String(deletions.length),
          size: formatBytes(freed),
        }),
        noneStays > 0 &&
          m.duplicates_confirm_none_stays({ count: String(noneStays) }),
      ]
        .filter(Boolean)
        .join(' '),
      confirmLabel: m.duplicates_delete({ count: String(deletions.length) }),
      danger: true,
    })
    if (!confirmed) return
    setDeleting(true)
    try {
      const started = await startDuplicateCleanup(configPath, deletions)
      queryClient.setQueryData(['duplicate-cleanup'], started)
      setResult(null)
      setFollowed(started.id)
      setDialogOpen(true)
    } catch (error) {
      toast.error(errorMessage(error))
    } finally {
      setDeleting(false)
    }
  }

  const deletedBytes =
    result?.deleted.reduce((sum, file) => sum + file.size, 0) ?? 0

  return (
    <>
      {result && result.deleted.length > 0 && (
        <Alert variant="success">
          <CircleCheck />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3 text-inherit">
            <span>
              {m.duplicates_deleted({
                count: String(result.deleted.length),
                size: formatBytes(deletedBytes),
              })}
              {(result.approved ?? 0) > 0 && ` ${m.duplicates_approved()}`}
            </span>
            <Button asChild variant="outline" size="sm">
              <Link to="/changes" search={{ tab: 'deleted' }}>
                <History />
                {m.duplicates_open_changes()}
              </Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {result && result.skipped.length > 0 && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertTitle>
            {m.duplicates_skipped({ count: String(result.skipped.length) })}
          </AlertTitle>
          <AlertDescription className="text-inherit">
            <ul className="mt-1 flex flex-col gap-1">
              {result.skipped.slice(0, 20).map((skip) => (
                <li key={`${skip.disk}|${skip.path}`}>
                  <span className="font-mono text-xs break-all">
                    {skip.disk}/{skip.path}
                  </span>
                  {' – '}
                  {SKIP_REASON[skip.reason]()}
                  {skip.error && `: ${skip.error}`}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {groups.length === 0 ? (
        <Card className="items-center px-8 py-10 text-center shadow-none">
          <Copy className="size-8 text-muted-foreground" />
          <p className="max-w-lg text-muted-foreground">{m.dup_none()}</p>
          <p className="max-w-lg text-sm text-muted-foreground">
            {m.dup_hint()}
          </p>
        </Card>
      ) : (
        <>
          <Card className="gap-1 px-5 py-4">
            <p className="font-medium">
              {m.duplicates_summary({
                groups: String(candidates.length),
                copies: String(totalCopies),
                size: formatBytes(totalWasted),
              })}
            </p>
            <p className="text-sm text-muted-foreground">{m.dup_hint()}</p>
            {tooSmall > 0 && (
              <p className="text-sm text-muted-foreground">
                {m.duplicates_too_small({
                  count: String(tooSmall),
                  size: formatBytes(minSize),
                })}
              </p>
            )}
            {hideDeleted && deletedCount > 0 && (
              <p className="text-sm text-muted-foreground">
                {m.duplicates_left_out({ count: String(deletedCount) })}
              </p>
            )}
          </Card>

          <Card className="gap-0 overflow-hidden py-0">
            <div className="flex flex-wrap items-end gap-x-6 gap-y-3 px-5 py-4">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {m.duplicates_rule_label()}
                </span>
                <SegmentedControl<KeepRule>
                  value={rule}
                  onChange={(value) => {
                    setRule(value)
                    setPicked(new Map())
                  }}
                  options={[
                    { value: 'first', label: m.duplicates_rule_first() },
                    { value: 'shortest', label: m.duplicates_rule_shortest() },
                  ]}
                />
              </div>
              <div className="flex min-w-56 flex-1 flex-col gap-1.5">
                <label
                  htmlFor="duplicates-prefer"
                  className="text-xs font-medium text-muted-foreground"
                >
                  {m.duplicates_prefer()}
                </label>
                <Input
                  id="duplicates-prefer"
                  value={prefer}
                  onChange={(e) => {
                    setPrefer(e.target.value)
                    setPicked(new Map())
                  }}
                  placeholder={m.duplicates_prefer_placeholder()}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="duplicates-min-size"
                  className="text-xs font-medium text-muted-foreground"
                >
                  {m.duplicates_min_size()}
                </label>
                <Select<number>
                  id="duplicates-min-size"
                  value={minSize}
                  onChange={(value) => {
                    setMinSizeText(String(value))
                    setSelected(new Set())
                  }}
                  options={MIN_SIZES.map((value) => ({
                    value,
                    label: value === 0 ? m.duplicates_min_size_any() : formatBytes(value),
                  }))}
                />
              </div>
              <div className="flex w-full max-w-xs flex-col gap-1.5">
                <label
                  htmlFor="duplicates-search"
                  className="text-xs font-medium text-muted-foreground"
                >
                  {m.duplicates_search_short()}
                </label>
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    id="duplicates-search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={m.duplicates_search()}
                    title={m.duplicates_search_hint()}
                    className="pl-8"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center gap-3 border-t bg-muted/40 px-5 py-2.5 text-sm">
              <Checkbox
                id="duplicates-select-all"
                checked={allVisibleSelected}
                onCheckedChange={(value) => toggleVisible(value === true)}
              />
              <label htmlFor="duplicates-select-all">
                {m.duplicates_select_all()}
              </label>
              <Checkbox
                id="duplicates-hide-deleted"
                className="ml-auto"
                checked={hideDeleted}
                onCheckedChange={(value) => setHideDeleted(value === true)}
              />
              <label htmlFor="duplicates-hide-deleted">
                {m.duplicates_hide_deleted()}
              </label>
            </div>

            {visible.length === 0 ? (
              <p className="border-t px-5 py-6 text-sm text-muted-foreground">
                {m.duplicates_no_match()}
              </p>
            ) : (
              visible
                .slice(0, MAX_GROUPS)
                .map((group) => (
                  <GroupRow
                    key={group.id}
                    group={group}
                    keep={keepOf(group)}
                    prefer={prefer}
                    selected={selected.has(group.id)}
                    showDeleted={!hideDeleted}
                    onSelect={(checked) => toggle(group.id, checked)}
                    onKeep={(key) =>
                      setPicked((prev) => new Map(prev).set(group.id, key ?? ''))
                    }
                  />
                ))
            )}
            {visible.length > MAX_GROUPS && (
              <p className="border-t px-5 py-3 text-sm text-muted-foreground">
                {m.recovery_more({
                  count: String(visible.length - MAX_GROUPS),
                })}
              </p>
            )}

            <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-3 border-t bg-card px-5 py-3">
              <span className="text-sm text-muted-foreground">
                {m.duplicates_selected({
                  count: String(deletions.length),
                  size: formatBytes(freed),
                })}
              </span>
              {cleanupRunning && !dialogOpen && (
                <Button variant="outline" onClick={() => setDialogOpen(true)}>
                  {m.cleanup_show()}
                </Button>
              )}
              <Button
                variant="destructive"
                onClick={handleDelete}
                disabled={
                  deletions.length === 0 ||
                  deleting ||
                  cleanupRunning ||
                  job.isRunning
                }
              >
                <Trash2 />
                {m.duplicates_delete({ count: String(deletions.length) })}
              </Button>
            </div>
          </Card>
        </>
      )}
      <DuplicateCleanupDialog
        status={cleanup}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
      />
    </>
  )
}

function GroupRow({
  group,
  keep,
  prefer,
  selected,
  showDeleted,
  onSelect,
  onKeep,
}: {
  group: DuplicateGroup
  keep: DuplicateCopy | null | undefined
  prefer: string
  selected: boolean
  showDeleted: boolean
  onSelect: (checked: boolean) => void
  onKeep: (key: string | null) => void
}) {
  const name = (keep ?? group.copies[0]).path.replace(/^.*\//, '')
  const id = useId()
  const unmatched = keep === undefined
  const deletable = isCandidate(group) && !unmatched
  return (
    <div
      data-testid="duplicate-group"
      className={cn('border-t px-5 py-3', selected && 'bg-muted/30')}
    >
      <div className="flex flex-wrap items-center gap-3">
        <Checkbox
          checked={selected && deletable}
          disabled={!deletable}
          onCheckedChange={(value) => onSelect(value === true)}
          aria-label={m.duplicates_select_group({ name })}
        />
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        <span className="text-sm text-muted-foreground tabular-nums">
          {m.duplicates_group_info({
            count: String(group.copies.length),
            size: formatBytes(group.size),
            freed: formatBytes(group.wasted),
          })}
        </span>
      </div>
      {unmatched && isCandidate(group) && (
        <p className="mt-2 ml-7 text-sm text-muted-foreground">
          {m.duplicates_prefer_no_match({ text: prefer.trim() })}
        </p>
      )}
      {keep === null && (
        <p className="mt-2 ml-7 text-sm text-destructive">
          {m.duplicates_none_stays({ count: String(group.copies.length) })}
        </p>
      )}
      <RadioGroup
        value={keep?.key ?? ''}
        onValueChange={onKeep}
        className="mt-2 gap-1.5 pl-7"
        aria-label={m.duplicates_keep_label({ name })}
      >
        {group.copies.map((copy, index) => {
          const kept = copy.key === keep?.key
          return (
            <div key={copy.key} className="flex items-start gap-2.5 text-sm">
              <RadioGroupItem
                id={`${id}-${index}`}
                value={copy.key}
                className="mt-0.5"
                // Clicking the copy that stays again: none stays, every copy goes
                onClick={() => kept && onKeep(null)}
              />
              <label
                htmlFor={`${id}-${index}`}
                className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5"
              >
                <Badge variant="outline" className="font-mono">
                  {copy.disk}
                </Badge>
                <span
                  className={cn(
                    'min-w-0 flex-1 font-mono text-[13px] break-all',
                    selected && deletable && !kept &&
                      'text-muted-foreground line-through',
                  )}
                >
                  {copy.path}
                </span>
              </label>
              <FilePreview disk={copy.disk} path={copy.path} />
              <FinderLink disk={copy.disk} path={copy.path} />
              {kept ? (
                <Badge variant="success">{m.duplicates_keeps()}</Badge>
              ) : (
                selected &&
                deletable && (
                  <Badge variant="destructive">{m.duplicates_deletes()}</Badge>
                )
              )}
            </div>
          )
        })}
      </RadioGroup>
      {showDeleted && group.deleted.length > 0 && (
        <div className="mt-1.5 flex flex-col gap-1.5 pl-7">
          {group.deleted.map((copy) => (
            <div
              key={copy.key}
              className="flex items-start gap-2.5 pl-6 text-sm text-muted-foreground"
            >
              <Badge variant="outline" className="font-mono">
                {copy.disk}
              </Badge>
              <span className="min-w-0 flex-1 font-mono text-[13px] break-all line-through">
                {copy.path}
              </span>
              <Badge variant="secondary">{m.duplicates_deleted_badge()}</Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
