/**
 * The history of a file on the Files page: the versions Space station kept of it (core/file-history.ts on the
 * server: what each save wrote, and what the file held before it when something else had changed it), newest first,
 * with who saved it and when. A version is compared with what the file holds now, and can be opened in the editor,
 * where it is an unsaved edit like any other: a save writes it, and Discard takes it out again.
 */
import { diffLines, type FileVersion, formatBytes, splitLineEndings } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { BlockedButton, EmptyHint, LoadError, Loading } from '@/components/common'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { DiffStat, TextDiffView } from '@/features/text-diff'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { versionLabel } from '@/lib/files'
import { dateTime, timeAgo } from '@/lib/format'
import { trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export function FileHistoryDialog({
  open,
  onOpenChange,
  volume,
  path,
  name,
  current,
  currentSha256,
  buffer,
  onOpenVersion,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  volume: string
  path: string
  name: string
  /** What the file holds on the server now, as the editor holds text (line feeds only), and its SHA-256. */
  current: string
  currentSha256: string
  /** The editor's text. */
  buffer: string
  /** Puts a version's text in the editor. */
  onOpenVersion: (text: string) => void
}) {
  const returnFocus = useReturnFocus()
  const history = useQuery({ ...trpc.files.history.queryOptions({ volume, path }), enabled: open })
  const versions = history.data
  /** The version the user picked; null: the newest that differs from the file now, else the newest. */
  const [picked, setPicked] = useState<number | null>(null)
  const shown: FileVersion | undefined =
    versions?.find((v) => v.id === picked) ??
    versions?.find((v) => v.sha256 !== currentSha256) ??
    versions?.[0]
  // the newest version with the file's content is the file now: an older one that reads the same is not marked too
  const now = versions?.find((v) => v.sha256 === currentSha256)?.id
  const version = useQuery({
    ...trpc.files.version.queryOptions({ volume, path, id: shown?.id ?? 0 }),
    enabled: open && !!shown,
    // a version never changes
    staleTime: Number.POSITIVE_INFINITY,
  })
  const text = version.data && shown && version.data.version.id === shown.id ? version.data.text.text : null
  const lines = useMemo(() => (text === null ? null : splitLineEndings(text).text), [text])
  const diff = useMemo(
    () => (open && lines !== null ? diffLines(lines, current) : null),
    [open, lines, current],
  )
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-y-auto sm:max-w-5xl"
        {...returnFocus}
      >
        <DialogHeader>
          <DialogTitle>History of {name}</DialogTitle>
          <DialogDescription>Each save keeps the file as it was before, and as saved.</DialogDescription>
        </DialogHeader>
        {history.error && !versions ? (
          <LoadError
            error={history.error}
            onRetry={() => void history.refetch()}
            retrying={history.isFetching}
          />
        ) : !versions ? (
          <Loading />
        ) : versions.length === 0 ? (
          <EmptyHint>No versions yet: the first save keeps this one.</EmptyHint>
        ) : (
          <div className="grid min-h-0 gap-4 md:grid-cols-[17rem_minmax(0,1fr)]">
            <ul
              aria-label="Versions"
              className="grid max-h-48 content-start gap-1 overflow-y-auto md:max-h-[60dvh]"
            >
              {versions.map((v) => (
                <li key={v.id}>
                  <button
                    type="button"
                    aria-current={v.id === shown?.id}
                    className={cn(
                      'grid w-full gap-0.5 rounded-lg border px-3 py-2 text-left outline-none transition-colors',
                      'hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50',
                      v.id === shown?.id ? 'border-primary/50 bg-accent' : 'border-transparent',
                    )}
                    onClick={() => setPicked(v.id)}
                  >
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 break-words font-medium text-sm">{versionLabel(v)}</span>
                      {v.id === now && <TonePill tone="success">The file now</TonePill>}
                    </span>
                    <span className="flex items-center gap-2 text-muted-foreground text-xs">
                      <time dateTime={new Date(v.at).toISOString()} title={dateTime(v.at)}>
                        {/* when the save came upon it: when it was written, nobody knows */}
                        {v.kind === 'found' && 'found '}
                        {timeAgo(v.at)}
                      </time>
                      <span aria-hidden>·</span>
                      <span>{formatBytes(v.size)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="grid min-h-0 min-w-0 content-start gap-2">
              {version.error ? (
                <LoadError
                  error={version.error}
                  onRetry={() => void version.refetch()}
                  retrying={version.isFetching}
                />
              ) : !diff || !shown ? (
                <Loading />
              ) : (
                <>
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-sm">
                    From this version to the file now
                    <DiffStat diff={diff} />
                  </p>
                  <TextDiffView
                    diff={diff}
                    label={`From the version of ${dateTime(shown.at)} to ${name} now`}
                    className="max-h-[50dvh]"
                  />
                </>
              )}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          {versions && versions.length > 0 && (
            <BlockedButton
              type="button"
              blocked={
                lines === null
                  ? 'The version is still loading'
                  : lines === buffer
                    ? 'The editor holds this text already'
                    : null
              }
              onClick={() => {
                if (lines === null) return
                onOpenVersion(lines)
                onOpenChange(false)
              }}
            >
              Open in the editor
            </BlockedButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
