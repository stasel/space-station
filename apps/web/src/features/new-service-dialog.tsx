import {
  type GithubSource,
  groupExposedPorts,
  type Mount,
  parseDotenv,
  RESERVED_SERVICE_SLUGS,
  SLUG_HINT,
  SLUG_RE,
  shortSha,
  slugify,
  splitImageRef,
} from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Box, CircleCheck, Container, FolderGit2, GitBranch, Lock, Search, Star } from 'lucide-react'
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Combobox, type ComboItem } from '@/components/combobox'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { emptyGithubSource, GithubSourceFields, githubSourceValid } from '@/features/github-source'
import { MountsEditor, mountsValid } from '@/features/mounts-editor'
import { type DraftPort, PortsEditor, portsValid, withoutIpMode } from '@/features/ports-editor'
import { IconPicker } from '@/features/service-settings'
import { plural, timeAgo } from '@/lib/format'
import { guessIcon } from '@/lib/icons'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Inspected = RouterOutputs['images']['inspect']
type Exposed = ReturnType<typeof groupExposedPorts>

/** Single ports of the image that become rows; ranges and the rest are only named, so a big EXPOSE stays usable. */
const PREFILL_PORTS = 16
/** Ranges named in the note under Ports before the rest is only counted. */
const NAMED_RANGES = 6

/** e.g. "8 ports + 2 ranges" */
function portSummary(e: Exposed): string {
  if (e.ranges.length === 0) return plural(e.ports.length, 'port')
  if (e.ports.length === 0) return plural(e.ranges.length, 'port range')
  return `${plural(e.ports.length, 'port')} + ${plural(e.ranges.length, 'range')}`
}

/** The exposed ports that were not prefilled as rows, e.g. "49152-65535/udp and 3 more ports"; null if none. */
function notPrefilled(e: Exposed): string | null {
  const parts = e.ranges.slice(0, NAMED_RANGES).map((r) => `${r.start}-${r.end}/${r.protocol}`)
  if (e.ranges.length > NAMED_RANGES) parts.push(plural(e.ranges.length - NAMED_RANGES, 'more range'))
  if (e.ports.length > PREFILL_PORTS) parts.push(plural(e.ports.length - PREFILL_PORTS, 'more port'))
  const last = parts.pop()
  return last === undefined ? null : parts.length > 0 ? `${parts.join(', ')} and ${last}` : last
}

const SECRET_KEY = /pass|secret|token|key|salt|private|credential/i

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

/** A tag as Docker's reference grammar allows it: what the tag picker takes when typed. */
const TAG_RE = /^\w[\w.-]{0,127}$/
const SUGGESTIONS_ID = 'ns-image-suggestions'
const suggestionId = (i: number) => `ns-image-suggestion-${i}`

/** The image with another tag; a digest goes with the old tag. */
function withTag(image: string, tag: string): string {
  return `${splitImageRef(image.trim()).repository}:${tag}`
}

/** One page of Docker Hub tags; the picker asks for them when it opens (or when a search result is chosen). */
const tagsQuery = (image: string) => ({
  ...trpc.images.tags.queryOptions({ image }, UNBATCHED),
  staleTime: 5 * 60_000,
})

/**
 * The image of a new service: a combobox that suggests Docker Hub repositories while typing, and a tag picker
 * with the newest tags of the repository. Both only help: typing image:tag by hand always works. The suggestions
 * are a popover in a portal, so the scrolling dialog body cannot clip them, and as the topmost layer they take the
 * first Escape (the dialog closes on the next one).
 */
function ImageField({ value, onChange }: { value: string; onChange: (image: string) => void }) {
  const qc = useQueryClient()
  const anchor = useRef<HTMLDivElement>(null)
  const [listOpen, setListOpen] = useState(false)
  /** The suggestion that Enter picks, -1 for none; the input keeps the focus (aria-activedescendant). */
  const [highlight, setHighlight] = useState(-1)
  const [tagsOpen, setTagsOpen] = useState(false)
  const term = useDebounced(value.trim(), 300)
  const search = useQuery({
    ...trpc.images.search.queryOptions({ term }),
    enabled: listOpen && term.length >= 2 && !term.includes(':') && !term.includes('.'),
    staleTime: 60_000,
  })
  const results = search.data ?? []
  // results that arrive after the tag picker opened stay hidden behind it
  const shown = listOpen && !tagsOpen && results.length > 0
  const { repository, tag, digest } = splitImageRef(value.trim())
  const tags = useQuery({ ...tagsQuery(repository), enabled: tagsOpen && repository !== '' })
  const tagItems = useMemo<ComboItem[]>(
    () =>
      (tags.data?.tags ?? []).map((t) => ({
        value: t.name,
        label: (
          <span className="flex w-full min-w-0 items-center gap-3">
            <span className="truncate font-mono text-[13px]">{t.name}</span>
            {t.updatedAt && (
              <span className="ml-auto shrink-0 text-muted-foreground text-xs">
                <span className="sr-only">, pushed </span>
                {timeAgo(t.updatedAt)}
              </span>
            )}
          </span>
        ),
      })),
    [tags.data],
  )

  useEffect(() => {
    if (shown && highlight >= 0)
      document.getElementById(suggestionId(highlight))?.scrollIntoView({ block: 'nearest' })
  }, [shown, highlight])

  const close = () => {
    setListOpen(false)
    setHighlight(-1)
  }
  const pick = (name: string) => {
    onChange(name)
    close()
    void qc.prefetchQuery(tagsQuery(name))
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const n = results.length
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && n > 0) {
      e.preventDefault()
      const down = e.key === 'ArrowDown'
      setListOpen(true)
      setHighlight((h) => (!shown || h < 0 ? (down ? 0 : n - 1) : (h + (down ? 1 : -1) + n) % n))
    } else if (e.key === 'Enter' && shown && highlight >= 0) {
      // picks the suggestion instead of submitting the form
      e.preventDefault()
      const r = results[highlight]
      if (r) pick(r.name)
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3">
        <Field className="min-w-0 flex-1">
          <FieldLabel htmlFor="ns-image">Docker image</FieldLabel>
          <Popover open={shown} onOpenChange={(o) => !o && close()}>
            <PopoverAnchor asChild>
              <InputGroup ref={anchor}>
                <InputGroupAddon>
                  <Container />
                </InputGroupAddon>
                <InputGroupInput
                  id="ns-image"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={shown}
                  aria-controls={shown ? SUGGESTIONS_ID : undefined}
                  aria-activedescendant={shown && highlight >= 0 ? suggestionId(highlight) : undefined}
                  aria-describedby="ns-image-hint"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                  placeholder="postgres:17, ghcr.io/owner/app:1.0"
                  value={value}
                  onChange={(e) => {
                    onChange(e.target.value)
                    setListOpen(true)
                    setHighlight(-1)
                  }}
                  onKeyDown={onKeyDown}
                />
                <InputGroupAddon align="inline-end">{search.isFetching && <Spinner />}</InputGroupAddon>
              </InputGroup>
            </PopoverAnchor>
            <PopoverContent
              align="start"
              className="max-h-[min(18rem,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) gap-0 overflow-y-auto p-1"
              // the input keeps the focus while the list is open
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              onInteractOutside={(e) => {
                if (anchor.current?.contains(e.target as Node)) e.preventDefault()
              }}
            >
              <div id={SUGGESTIONS_ID} role="listbox" aria-label="Docker Hub images">
                {results.map((r, i) => (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the input handles the keys (aria-activedescendant)
                  <div
                    key={r.name}
                    id={suggestionId(i)}
                    role="option"
                    aria-selected={i === highlight}
                    tabIndex={-1}
                    className={cn(
                      'flex cursor-default items-start gap-2.5 rounded-md px-2 py-1.5',
                      i === highlight && 'bg-accent',
                    )}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => setHighlight(i)}
                    onClick={() => pick(r.name)}
                  >
                    <Search className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 font-mono text-sm">
                        {r.name}
                        {r.official && (
                          <>
                            <CircleCheck className="size-3.5 text-sky-400" />
                            <span className="sr-only">, official image</span>
                          </>
                        )}
                      </span>
                      {r.description && (
                        <span className="block truncate text-muted-foreground text-xs">{r.description}</span>
                      )}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground text-xs">
                      <Star className="size-3" />
                      {r.stars >= 1000 ? `${Math.round(r.stars / 100) / 10}k` : r.stars}
                      <span className="sr-only"> stars</span>
                    </span>
                  </div>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        </Field>
        <Field className="w-44 shrink-0">
          <FieldLabel htmlFor="ns-tag">Tag</FieldLabel>
          <Combobox
            id="ns-tag"
            value={tag ?? ''}
            display={<span className="font-mono text-[13px]">{tag}</span>}
            placeholder={digest ? 'digest' : 'latest'}
            searchPlaceholder="Search, or type a tag"
            items={tagItems}
            onChange={(t) => onChange(withTag(value, t))}
            custom={(t) => (TAG_RE.test(t) ? t : null)}
            onOpenChange={(o) => {
              setTagsOpen(o)
              if (o) close()
            }}
            loading={tags.isFetching}
            empty={tags.error ? errorMessage(tags.error) : 'No tag matches'}
            disabled={repository === ''}
          />
        </Field>
      </div>
      <FieldDescription id="ns-image-hint">
        Without a tag, :latest is used. Pinning a version tag makes upgrades a deliberate change.
      </FieldDescription>
    </div>
  )
}

function nameFromImage(ref: string): string {
  const repo = splitImageRef(ref.trim()).repository
  return repo.split('/').pop() ?? repo
}

/** A mount of the dialog; `auto` is the image folder's name while the volume keeps its default name. */
interface MountRow {
  mount: Mount
  auto: string | null
}

/**
 * Default volume name for a folder the image declares. Volumes are named per project, and many images keep their
 * data in /data, so the name includes the service's slug: two services never share a volume by accident.
 */
function defaultVolume(serviceSlug: string, folder: string): string {
  const base = slugify(folder, 20) || 'data'
  const prefix = slugify(serviceSlug, 31 - base.length)
  return prefix ? `${prefix}-${base}` : base
}

export function NewServiceDialog({
  projectId,
  projectSlug,
  existingSlugs,
  open,
  onOpenChange,
  onCreated,
}: {
  projectId: string
  projectSlug: string
  existingSlugs: string[]
  open: boolean
  onOpenChange: (o: boolean) => void
  onCreated: (slug: string) => void
}) {
  const [step, setStep] = useState<'source' | 'configure'>('source')
  const [kind, setKind] = useState<'image' | 'github'>('image')
  const [gh, setGh] = useState<GithubSource>(emptyGithubSource)
  const [image, setImage] = useState('')
  const [inspected, setInspected] = useState<Inspected | null>(null)
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [icon, setIcon] = useState('box')
  const [ports, setPorts] = useState<DraftPort[]>([])
  const [mountRows, setMountRows] = useState<MountRow[]>([])
  const [envText, setEnvText] = useState('')
  /** "Pin a commit" is on in the GitHub fields but no commit is chosen yet. */
  const [ghPinPending, setGhPinPending] = useState(false)

  const domains = useQuery({ ...trpc.domains.list.queryOptions(), enabled: open })
  const settings = useQuery({ ...trpc.settings.get.queryOptions(), enabled: open })
  const volumes = useQuery({ ...trpc.volumes.list.queryOptions(), enabled: open && step === 'configure' })

  /** A repository has no image to inspect before its first build: ports are entered by hand. */
  const configureGithub = () => {
    const repoName = gh.repo.split('/')[1] ?? gh.repo
    setInspected(null)
    setName(repoName)
    setIcon(guessIcon(gh.repo))
    setPorts([])
    setMountRows([])
    setStep('configure')
  }

  const configure = (ref: string, info: Inspected | null) => {
    // "Skip the check" passes null: nothing may remain from an image checked earlier
    setInspected(info)
    const base = nameFromImage(ref)
    setName(base)
    setIcon(guessIcon(ref))
    setPorts(
      groupExposedPorts(info?.exposedPorts ?? [])
        .ports.slice(0, PREFILL_PORTS)
        .map((p) => ({ containerPort: p.port, protocol: p.protocol, name: '', proxy: [], host: null })),
    )
    setMountRows(
      (info?.volumes ?? []).map((target): MountRow => {
        const folder = slugify(target.split('/').filter(Boolean).pop() ?? 'data') || 'data'
        return { mount: { type: 'volume', volume: folder, target, readOnly: false }, auto: folder }
      }),
    )
    setStep('configure')
  }

  // results are handled per call: reset() then drops a pull that was abandoned (source switched, dialog reopened)
  const inspect = useMutation(trpc.images.inspect.mutationOptions())
  const { reset: resetInspect } = inspect
  const pull = () => {
    const ref = image.trim()
    if (!ref || inspect.isPending) return
    inspect.mutate(
      { ref },
      {
        onSuccess: (info) => {
          setImage(info.ref)
          configure(info.ref, info)
        },
      },
    )
  }
  const exposed = useMemo(() => (inspected ? groupExposedPorts(inspected.exposedPorts) : null), [inspected])
  const moreExposed = exposed && notPrefilled(exposed)

  const env = parseDotenv(envText)
  const effectiveSlug = slugTouched ? slug : slugify(name)
  const slugReserved = RESERVED_SERVICE_SLUGS.has(effectiveSlug)
  const slugOk = SLUG_RE.test(effectiveSlug) && !existingSlugs.includes(effectiveSlug) && !slugReserved
  // default volume names follow the slug until the user edits them
  const mounts = mountRows.map((r) =>
    r.auto !== null && r.mount.type === 'volume'
      ? { ...r.mount, volume: defaultVolume(effectiveSlug, r.auto) }
      : r.mount,
  )
  const setMounts = (next: Mount[]) =>
    setMountRows(
      next.map((m, i) => {
        const kept = mounts.indexOf(m)
        if (kept >= 0) return mountRows[kept] ?? { mount: m, auto: null }
        // changed in place (target, read-only): still the default name unless the name itself changed
        const row = next.length === mounts.length ? mountRows[i] : undefined
        const old = mounts[i]
        const sameName = m.type === 'volume' && old?.type === 'volume' && m.volume === old.volume
        return { mount: m, auto: row && row.auto !== null && sameName ? row.auto : null }
      }),
    )
  const volumeUsers = new Map((volumes.data ?? []).map((v) => [v.name, v.services]))
  const create = useMutation(trpc.services.create.mutationOptions())
  const { reset: resetCreate } = create

  useEffect(() => {
    // a pull from an earlier session must not land in this one (per-call callbacks end with reset())
    resetInspect()
    if (!open) return
    resetCreate()
    setStep('source')
    setKind('image')
    setGh(emptyGithubSource())
    setImage('')
    setInspected(null)
    setName('')
    setSlug('')
    setSlugTouched(false)
    setIcon('box')
    setPorts([])
    setMountRows([])
    setEnvText('')
  }, [open, resetInspect, resetCreate])

  const ghOk = githubSourceValid(gh) && !ghPinPending
  const sourceOk = kind === 'github' ? ghOk : image.trim() !== ''
  const valid =
    sourceOk && name.trim() && slugOk && portsValid(ports) && mountsValid(mounts) && env.errors.length === 0
  const submit = () => {
    if (!valid || !portsValid(ports) || create.isPending) return
    const staged = name.trim()
    create.mutate(
      {
        projectId,
        name: staged,
        slug: effectiveSlug,
        icon,
        source: kind === 'github' ? gh : { type: 'image', image: image.trim() },
        ports: withoutIpMode(ports),
        mounts,
        variables: env.entries.map((e) => ({ key: e.key, value: e.value, secret: SECRET_KEY.test(e.key) })),
      },
      {
        onSuccess: (r) => {
          toast.success(`${staged} staged`, { description: 'Deploy the staged changes to start it.' })
          onOpenChange(false)
          onCreated(r.slug)
        },
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(900px,94vh)] flex-col gap-0 p-0 sm:max-w-2xl">
        <DialogHeader className="border-b p-5">
          <DialogTitle>New service</DialogTitle>
          <DialogDescription>
            {step === 'configure'
              ? 'Nothing runs yet: the service is staged until you deploy.'
              : kind === 'image'
                ? 'Start from a public Docker image. Space station pulls it to read its ports and volumes.'
                : 'Build a Dockerfile from a GitHub repository. Each deploy builds a commit into an image.'}
          </DialogDescription>
        </DialogHeader>

        {step === 'source' && (
          <div className="border-b px-5 pt-4 pb-3">
            <Tabs
              value={kind}
              onValueChange={(v) => {
                setKind(v as 'image' | 'github')
                resetInspect()
                resetCreate()
              }}
            >
              <TabsList>
                <TabsTrigger value="image">
                  <Container />
                  Docker image
                </TabsTrigger>
                <TabsTrigger value="github">
                  <FolderGit2 />
                  GitHub repository
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
        )}
        {step === 'source' && kind === 'github' ? (
          <form
            className="min-h-0 flex-1 overflow-y-auto p-5"
            onSubmit={(e) => {
              e.preventDefault()
              if (ghOk) configureGithub()
            }}
          >
            <GithubSourceFields
              value={gh}
              onChange={setGh}
              onPinPendingChange={setGhPinPending}
              idPrefix="ns-gh"
            />
            <button type="submit" className="hidden" />
          </form>
        ) : step === 'source' ? (
          <form
            className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5"
            onSubmit={(e) => {
              e.preventDefault()
              pull()
            }}
          >
            <ImageField value={image} onChange={setImage} />
            {inspect.error && (
              <Alert variant="destructive">
                <Box />
                <AlertDescription className="whitespace-pre-line">
                  {errorMessage(inspect.error)}
                </AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap gap-2">
              {[
                'postgres:17-alpine',
                'redis:8-alpine',
                'nginx:alpine',
                'ghcr.io/home-assistant/home-assistant:stable',
                'vaultwarden/server:latest',
              ].map((ex) => (
                <button
                  key={ex}
                  type="button"
                  className="rounded-full border px-2.5 py-1 font-mono text-muted-foreground text-xs hover:bg-muted hover:text-foreground"
                  onClick={() => setImage(ex)}
                >
                  {ex}
                </button>
              ))}
            </div>
            <button type="submit" className="hidden" />
          </form>
        ) : (
          <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5">
            <div className="flex items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm">
              {kind === 'github' ? (
                <>
                  <FolderGit2 className="size-4 text-muted-foreground" />
                  <span className="font-mono">{gh.repo}</span>
                  <span className="inline-flex items-center gap-1 font-mono text-muted-foreground text-xs">
                    <GitBranch className="size-3" />
                    {gh.branch}
                    {gh.commit && ` @ ${shortSha(gh.commit)}`}
                  </span>
                </>
              ) : (
                <>
                  <Container className="size-4 text-muted-foreground" />
                  <span className="font-mono">{image}</span>
                </>
              )}
              {inspected && exposed && (
                <span className="ml-auto text-muted-foreground text-xs">
                  {portSummary(exposed)} · {plural(inspected.volumes.length, 'volume')}
                  {inspected.hasHealthcheck && ' · health check'}
                </span>
              )}
              <Button
                size="xs"
                variant="ghost"
                className={cn(!inspected && 'ml-auto')}
                onClick={() => setStep('source')}
              >
                Change
              </Button>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <IconPicker value={icon} seed={effectiveSlug || 'new'} onChange={setIcon} />
              <Field className="w-56">
                <FieldLabel htmlFor="ns-name">Name</FieldLabel>
                <Input id="ns-name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field className="w-56" data-invalid={!!effectiveSlug && !slugOk}>
                <FieldLabel htmlFor="ns-slug">Slug</FieldLabel>
                <Input
                  id="ns-slug"
                  className="font-mono"
                  aria-invalid={!!effectiveSlug && !slugOk}
                  aria-describedby="ns-slug-hint"
                  value={effectiveSlug}
                  onChange={(e) => {
                    setSlugTouched(true)
                    setSlug(e.target.value)
                  }}
                />
              </Field>
            </div>
            <p id="ns-slug-hint" className="-mt-3 text-muted-foreground text-xs">
              {existingSlugs.includes(effectiveSlug) ? (
                <span className="text-destructive">
                  This project already has a service called {effectiveSlug}.
                </span>
              ) : slugReserved ? (
                <span className="text-destructive">
                  "{effectiveSlug}" is reserved: {'${{shared.KEY}}'} means a shared variable. Choose another
                  slug.
                </span>
              ) : (
                <>
                  Other services reach it as <span className="font-mono">{effectiveSlug || '…'}</span> or{' '}
                  <span className="font-mono">
                    {effectiveSlug || '…'}.{projectSlug}.internal
                  </span>
                  . {SLUG_HINT}.
                </>
              )}
            </p>

            <section className="space-y-2">
              <h3 className="font-medium text-sm">Ports</h3>
              {kind === 'github' && ports.length === 0 && (
                <p className="text-muted-foreground text-xs">
                  The image doesn't exist before the first build, so its ports aren't known yet: add the port
                  your app listens on (its EXPOSE line, or the PORT it reads).
                </p>
              )}
              {moreExposed && (
                <p className="text-muted-foreground text-xs">
                  The image also exposes {moreExposed}. Add the ones you need.
                </p>
              )}
              <PortsEditor
                ports={ports}
                onChange={setPorts}
                domains={(domains.data ?? []).map((d) => ({ id: d.id, name: d.name, scheme: d.scheme }))}
                privateHost={`${effectiveSlug || 'service'}.${projectSlug}.internal`}
                serverLanIp={settings.data?.serverLanIp ?? ''}
                // the image's EXPOSE list (more than the rows prefilled) for the proxy port suggestion
                knownPorts={inspected?.exposedPorts}
              />
            </section>

            <section className="space-y-2">
              <h3 className="font-medium text-sm">Volumes</h3>
              {inspected && inspected.volumes.length > 0 && (
                <p className="text-muted-foreground text-xs">
                  The image declares these data folders; each gets a named volume of this service so data
                  survives deploys.
                </p>
              )}
              <MountsEditor
                mounts={mounts}
                onChange={setMounts}
                projectSlug={projectSlug}
                volumeUsers={volumeUsers}
              />
            </section>

            <section className="space-y-2">
              <h3 id="ns-env-label" className="font-medium text-sm">
                Variables
              </h3>
              <Textarea
                aria-labelledby="ns-env-label"
                aria-describedby={env.errors.length > 0 || env.entries.length > 0 ? 'ns-env-hint' : undefined}
                aria-invalid={env.errors.length > 0}
                rows={4}
                spellCheck={false}
                className="font-mono text-[13px]"
                placeholder={
                  '# optional: paste a .env file\nPOSTGRES_PASSWORD=change-me\nTZ=Europe/Amsterdam'
                }
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
              />
              {env.errors.length > 0 ? (
                <FieldError id="ns-env-hint">
                  Line {env.errors[0]?.line}: {env.errors[0]?.message}
                </FieldError>
              ) : (
                env.entries.length > 0 && (
                  <p
                    id="ns-env-hint"
                    className="flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs"
                  >
                    {plural(env.entries.length, 'variable')}
                    {env.entries.some((e) => SECRET_KEY.test(e.key)) && (
                      <>
                        · stored as secrets:
                        {env.entries
                          .filter((e) => SECRET_KEY.test(e.key))
                          .map((e) => (
                            <span key={e.key} className="inline-flex items-center gap-0.5 font-mono">
                              <Lock className="size-3" />
                              {e.key}
                            </span>
                          ))}
                      </>
                    )}
                  </p>
                )
              )}
            </section>
            {create.error && (
              <Alert variant="destructive">
                <AlertDescription className="whitespace-pre-line">
                  {errorMessage(create.error)}
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}

        <DialogFooter className="m-0 border-t p-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {step === 'source' && kind === 'github' ? (
            <Button disabled={!ghOk} onClick={configureGithub}>
              Continue
            </Button>
          ) : step === 'source' ? (
            <>
              <Button
                variant="ghost"
                disabled={!image.trim() || inspect.isPending}
                onClick={() => configure(image.trim(), null)}
              >
                Skip the check
              </Button>
              <Button disabled={!image.trim() || inspect.isPending} onClick={pull}>
                {inspect.isPending && <Spinner />}
                {inspect.isPending ? 'Pulling…' : 'Continue'}
              </Button>
            </>
          ) : (
            <Button disabled={!valid || create.isPending} onClick={submit}>
              {create.isPending && <Spinner />}
              Stage service
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
