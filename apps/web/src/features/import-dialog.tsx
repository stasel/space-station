import { formatShellWords, slugify } from '@space-station/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  ArrowLeftRight,
  Braces,
  CircleSlash,
  FileUp,
  Folder,
  Gauge,
  HardDrive,
  HeartPulse,
  Info,
  KeyRound,
  Link2,
  Network,
  Plus,
  ShieldAlert,
  SquareTerminal,
  TriangleAlert,
} from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BlockedButton, InfoTip, LabelInfo } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useDebounced } from '@/hooks/use-debounced'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { guessIcon, ServiceIcon } from '@/lib/icons'
import {
  emptiedProjectProblem,
  isEnvFile,
  limitsText,
  placeholderCount,
  portText,
  sourceText,
  stageBlocked,
  stageLabel,
  variablesText,
} from '@/lib/import'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterInputs, type RouterOutputs, trpc, trpcClient } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Plan = RouterOutputs['imports']['preview']
type PlanService = Plan['services'][number]
type Note = PlanService['notes'][number]
type ImportInput = RouterInputs['imports']['preview']

const PLACEHOLDER = `services:
  web:
    image: nginx:1.27
    ports: ["8080:80"]

or a docker run command:

docker run -d -p 8080:80 nginx:1.27`

/**
 * Import a Compose file or `docker run` commands as staged services, into a new project or the one given. The text
 * is previewed as it is typed or pasted (`imports.preview`, a quarter of a second after the last change): each
 * service with what it maps, mounts and sets, and what is done another way or left out, warnings and what is left
 * out in view, the rest behind its info button. Stage waits for the preview of what is on screen and sends the same
 * input (`imports.stage`), and the server plans it again, so what was shown is what is staged. Nothing deploys: a new
 * project opens with its staged services, an existing one shows them on its canvas, to review and deploy as usual.
 */
export function ImportDialog({
  open,
  onOpenChange,
  project,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Import into this project; a new one when there is none. */
  project?: { id: string; slug: string; name: string }
}) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const returnFocus = useReturnFocus()
  const [text, setText] = useState('')
  const [env, setEnv] = useState('')
  const [showEnv, setShowEnv] = useState(false)
  const [name, setName] = useState<string | null>(null)
  const [slug, setSlug] = useState<string | null>(null)
  const [exclude, setExclude] = useState<string[]>([])
  const [generateSecrets, setGenerateSecrets] = useState(true)
  /** The latest preview, and the input it is for (as JSON). It stays on screen while the next one loads. */
  const [preview, setPreview] = useState<{ for: string; plan: Plan } | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  const target: ImportInput['target'] = project
    ? { kind: 'existing', projectId: project.id }
    : { kind: 'new', name: name ?? '', slug: slug ?? '' }
  const input: ImportInput = { text, env, target, exclude, generateSecrets }
  const settled = useDebounced(JSON.stringify(input), 250)
  // the answer to the latest preview only: one that comes back after a newer one was sent is dropped
  const sent = useRef(0)
  useEffect(() => {
    if (!open) return
    const body = JSON.parse(settled) as ImportInput
    const n = ++sent.current
    if (!body.text.trim()) {
      setPreview(null)
      setPreviewError(null)
      setPreviewing(false)
      return
    }
    setPreviewing(true)
    trpcClient.imports.preview
      .mutate(body)
      .then((p) => {
        if (n !== sent.current) return
        setPreview({ for: settled, plan: p })
        setPreviewError(null)
      })
      .catch((err: unknown) => {
        if (n === sent.current) setPreviewError(errorMessage(err))
      })
      .finally(() => {
        if (n === sent.current) setPreviewing(false)
      })
  }, [settled, open])

  const plan = preview?.plan ?? null
  // the preview of what is on screen: an older one while the text changes, or while the next preview is on its way,
  // would offer to stage what it no longer says
  const current = preview?.for === JSON.stringify(input) ? preview.plan : null
  const shownName = name ?? plan?.project.name ?? ''
  const shownSlug = slug ?? (name === null ? (plan?.project.slug ?? '') : slugify(shownName))
  // an emptied field is said here (the server reads it as one not typed); the rest is the server's to say
  const emptied = project || !text.trim() ? null : emptiedProjectProblem(name, slug)
  const nameEmptied = !!emptied && name !== null && !name.trim()
  const projectProblem = emptied ?? (text.trim() ? plan?.project.problem : null)
  const blocked = previewError ?? emptied ?? stageBlocked(text, current)
  // the server's rule, applied here too: a box that waited for the next preview would still look ticked to a second
  // click made before it, which then unticks it again
  const included = (s: PlanService) => !!s.spec && !exclude.includes(s.key)
  const placeholders = plan ? placeholderCount(plan) : 0

  const reset = () => {
    setText('')
    setEnv('')
    setShowEnv(false)
    setName(null)
    setSlug(null)
    setExclude([])
    setGenerateSecrets(true)
    setPreview(null)
  }

  const stage = useMutation(
    trpc.imports.stage.mutationOptions({
      onSuccess: async (r) => {
        const n = r.services.length
        toast.success(
          `Staged ${n} service${n === 1 ? '' : 's'}${r.generated ? `, ${r.generated} secret${r.generated === 1 ? '' : 's'} generated` : ''}`,
        )
        onOpenChange(false)
        reset()
        await qc.invalidateQueries({ queryKey: trpc.projects.get.queryKey({ slug: r.projectSlug }) })
        if (!project) await navigate({ to: '/projects/$projectSlug', params: { projectSlug: r.projectSlug } })
      },
      onError: (err) => toastError(err),
    }),
  )

  const readFile = async (file: File) => {
    let content: string
    try {
      content = await file.text()
    } catch {
      // a folder dropped on the text, or a file that is gone or not readable
      toastError(new Error(`Could not read ${file.name}`))
      return
    }
    if (isEnvFile(file.name)) {
      setEnv(content)
      setShowEnv(true)
      return
    }
    setText(content)
    // what was unticked belongs to the file before: a service of the same name in this one is another
    setExclude([])
  }

  const icons = Object.fromEntries(
    (plan?.services ?? []).map((s) => [s.key, s.spec ? guessIcon(sourceText(s.spec.source)) : 'box']),
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex h-[min(820px,92vh)] flex-col gap-0 p-0 sm:max-w-6xl"
        aria-describedby="import-description"
        {...returnFocus}
      >
        <DialogHeader className="border-b p-5">
          <DialogTitle>{project ? `Import into ${project.name}` : 'Import'}</DialogTitle>
          <DialogDescription id="import-description" className="sr-only">
            Paste a Compose file or docker run commands. The services are staged, not deployed.
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] md:grid-rows-[minmax(0,1fr)]">
          {/* the text */}
          <div className="flex min-h-0 flex-col gap-3 border-b p-5 md:border-r md:border-b-0">
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="import-text">
                {plan?.format === 'docker-run'
                  ? 'docker run'
                  : plan?.format === 'compose'
                    ? 'Compose file'
                    : 'Compose file or docker run'}
              </FieldLabel>
              <Button type="button" size="xs" variant="ghost" onClick={() => fileInput.current?.click()}>
                <FileUp />
                Open file
              </Button>
              <input
                ref={fileInput}
                type="file"
                className="hidden"
                accept=".yml,.yaml,.env,.txt,text/*"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file) void readFile(file)
                  e.target.value = ''
                }}
              />
            </div>
            <Textarea
              id="import-text"
              autoFocus
              spellCheck={false}
              value={text}
              onChange={(e) => setText(e.target.value)}
              // a file dropped here is read, a .env into the .env field
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('Files')) e.preventDefault()
              }}
              onDrop={(e) => {
                const file = e.dataTransfer.files[0]
                if (!file) return
                e.preventDefault()
                void readFile(file)
              }}
              placeholder={PLACEHOLDER}
              aria-invalid={!!plan?.error}
              aria-describedby={plan?.error ? 'import-error' : undefined}
              className="min-h-40 flex-1 resize-none font-mono text-xs leading-relaxed [field-sizing:fixed]"
            />
            {plan?.error && (
              <FieldError id="import-error">
                {plan.error.line ? `Line ${plan.error.line}: ` : ''}
                {plan.error.message}
              </FieldError>
            )}
            {showEnv ? (
              <Field>
                <LabelInfo
                  htmlFor="import-env"
                  label=".env"
                  info="Values for `${…}` in the file, and the variables of an `env_file` or `--env-file`."
                  descriptionId="import-env-info"
                />
                <Textarea
                  id="import-env"
                  spellCheck={false}
                  value={env}
                  onChange={(e) => setEnv(e.target.value)}
                  placeholder="DB_PASSWORD=…"
                  aria-describedby="import-env-info"
                  className="h-28 resize-none font-mono text-xs [field-sizing:fixed]"
                />
              </Field>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="self-start"
                onClick={() => setShowEnv(true)}
              >
                <Plus />
                Add .env
              </Button>
            )}
          </div>

          {/* the preview */}
          <div className="flex min-h-0 flex-col overflow-y-auto p-5">
            {!project && (
              <div className="mb-5 grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-3">
                <Field data-invalid={nameEmptied}>
                  <FieldLabel htmlFor="import-name">Project</FieldLabel>
                  <Input
                    id="import-name"
                    value={shownName}
                    placeholder="Name"
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
                <Field data-invalid={!!projectProblem && !nameEmptied}>
                  <LabelInfo
                    htmlFor="import-slug"
                    label="Slug"
                    info={`Used in container, network and DNS names (\`service.${shownSlug || 'slug'}.internal\`). It cannot change later.`}
                    descriptionId="import-slug-info"
                  />
                  <Input
                    id="import-slug"
                    className="font-mono"
                    value={shownSlug}
                    aria-describedby="import-slug-info"
                    onChange={(e) => setSlug(e.target.value)}
                  />
                </Field>
                {projectProblem && <FieldError className="col-span-2 -mt-1">{projectProblem}</FieldError>}
              </div>
            )}

            {/* a file that cannot be read has no services: its error shows under the text */}
            {!plan || plan.services.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-8 text-center text-muted-foreground text-sm">
                {previewing ? <Spinner /> : <FileUp className="size-5" />}
                <span>
                  {previewError ??
                    (plan?.error ? 'Fix the file to see its services' : 'The services show here')}
                </span>
              </div>
            ) : (
              <>
                <div className="mb-2 flex items-center gap-2">
                  <h3 className="font-medium text-sm">Services</h3>
                  <span className="text-muted-foreground text-sm">
                    {plan.services.filter(included).length} of {plan.services.length}
                  </span>
                  {previewing && <Spinner className="size-3.5 text-muted-foreground" />}
                </div>
                <div className="flex flex-col gap-2">
                  {plan.services.map((s) => (
                    <ServiceRow
                      key={s.key}
                      service={s}
                      included={included(s)}
                      icon={icons[s.key] ?? 'box'}
                      generateSecrets={generateSecrets}
                      onToggle={(on) =>
                        setExclude((prev) => (on ? prev.filter((k) => k !== s.key) : [...prev, s.key]))
                      }
                    />
                  ))}
                </div>
                {plan.shared.length > 0 && (
                  <div className="mt-5">
                    <div className="mb-2 flex items-center gap-1">
                      <h3 className="font-medium text-sm">Shared variables</h3>
                      <InfoTip
                        label="About Shared variables"
                        text="The file's `${…}` in variables: services use them as `${{shared.KEY}}`, set in one place."
                      />
                    </div>
                    <div className="divide-y rounded-lg border">
                      {plan.shared.map((v) => (
                        <div key={v.key} className="flex items-center gap-3 px-3 py-1.5 text-xs">
                          <span className="w-44 shrink-0 truncate font-mono">{v.key}</span>
                          <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                            {v.origin === 'existing' ? (
                              'the project’s own, kept'
                            ) : v.placeholder && generateSecrets ? (
                              <SecretChip>generated</SecretChip>
                            ) : v.secret && v.origin !== 'missing' ? (
                              '••••••••'
                            ) : v.origin === 'missing' ? (
                              <span className="text-warning">no value</span>
                            ) : (
                              v.value || '""'
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {plan.notes.length > 0 && (
                  <div className="mt-5 flex flex-col gap-1">
                    {plan.notes.map((n) => (
                      <NoteLine key={`${n.level}:${n.text}`} note={n} />
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
        <DialogFooter className="m-0 items-center border-t p-4 sm:justify-between">
          <div className="flex min-h-8 items-center gap-2 text-sm">
            {placeholders > 0 && (
              <>
                <Switch id="import-generate" checked={generateSecrets} onCheckedChange={setGenerateSecrets} />
                <label htmlFor="import-generate">
                  Generate {placeholders} placeholder secret{placeholders === 1 ? '' : 's'}
                </label>
                <InfoTip
                  label="About placeholder secrets"
                  text="Secrets like `changeme` or `example` get a random value, the same one wherever the file repeats it."
                />
              </>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <BlockedButton
              blocked={stage.isPending ? 'Staging…' : blocked}
              onClick={() => stage.mutate({ ...input, icons })}
            >
              {stage.isPending && <Spinner />}
              {stageLabel(current ?? plan)}
            </BlockedButton>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function SecretChip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 font-sans text-[11px] text-primary">
      <KeyRound className="size-3" />
      {children}
    </span>
  )
}

/** One fact of a service: its ports, a volume, its variables. */
function Fact({ icon, children, title }: { icon: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground text-xs [&>svg]:size-3 [&>svg]:shrink-0"
    >
      {icon}
      <span className="truncate">{children}</span>
    </span>
  )
}

/** A warning, or something left out, in a line; what is done another way stays behind the service's info button. */
function NoteLine({ note }: { note: Note | { level: 'error'; text: string } }) {
  const Icon = note.level === 'skip' ? CircleSlash : note.level === 'info' ? Info : TriangleAlert
  return (
    <p
      className={cn(
        'flex items-start gap-1.5 text-xs [&>svg]:mt-0.5 [&>svg]:size-3 [&>svg]:shrink-0',
        note.level === 'warn' && 'text-warning',
        note.level === 'error' && 'text-destructive',
        (note.level === 'skip' || note.level === 'info') && 'text-muted-foreground',
      )}
    >
      <Icon />
      <span>{note.text}</span>
    </p>
  )
}

function ServiceRow({
  service: s,
  included,
  icon,
  generateSecrets,
  onToggle,
}: {
  service: PlanService
  /** Ticked now; the plan's own `included` is from the last preview. */
  included: boolean
  icon: string
  generateSecrets: boolean
  onToggle: (on: boolean) => void
}) {
  const spec = s.spec
  const info = s.notes.filter((n) => n.level === 'info')
  const shown = s.notes.filter((n) => n.level !== 'info')
  const binds = spec?.mounts.filter((m) => m.type === 'bind') ?? []
  const vars = spec ? variablesText(spec.variables) : ''
  const limits = spec ? limitsText(spec.resources) : ''
  const command = spec?.deploy.command ? formatShellWords(spec.deploy.command) : ''
  const health =
    spec?.deploy.healthcheck.type === 'command' ? formatShellWords(spec.deploy.healthcheck.command) : ''
  const facts: ReactNode[] = spec
    ? [
        spec.ports.length > 0 && (
          <Fact key="ports" icon={<ArrowLeftRight />} title="Port mappings">
            {spec.ports.map(portText).join(', ')}
          </Fact>
        ),
        ...s.volumes.map((v) => (
          <Fact
            key={`volume:${v.name}:${v.target}`}
            icon={<HardDrive />}
            title={v.isNew ? 'A new volume' : 'A volume this server has'}
          >
            <span className="text-foreground">{v.name}</span> → {v.target}
            {v.readOnly ? ' (read-only)' : ''}
          </Fact>
        )),
        ...binds.map((m) => (
          <Fact key={`bind:${m.source}:${m.target}`} icon={<Folder />} title="A folder of the server">
            {m.source} → {m.target}
            {m.readOnly ? ' (read-only)' : ''}
          </Fact>
        )),
        vars && (
          <Fact key="vars" icon={<Braces />}>
            {vars}
          </Fact>
        ),
        limits && (
          <Fact key="limits" icon={<Gauge />} title="Resource limits">
            {limits}
          </Fact>
        ),
        command && (
          <Fact key="command" icon={<SquareTerminal />} title={`Command: ${command}`}>
            <span className="font-mono">{command}</span>
          </Fact>
        ),
        health && (
          <Fact key="health" icon={<HeartPulse />} title={`Health check: ${health}`}>
            <span className="font-mono">{health}</span>
          </Fact>
        ),
        ...s.linked.map((l) => (
          <Fact
            key={`link:${l.key}`}
            icon={<Link2 />}
            title="Copied from a service it depends on: one value, set in one place"
          >
            {l.key} = {l.to}
          </Fact>
        )),
        generateSecrets && included && s.placeholders.length > 0 && (
          <SecretChip key="generated">{s.placeholders.join(', ')} generated</SecretChip>
        ),
      ].filter(Boolean)
    : []
  return (
    <div className={cn('rounded-lg border bg-card/40 p-3', !included && 'opacity-60')}>
      <div className="flex items-center gap-3">
        <Checkbox
          checked={included}
          disabled={!spec}
          onCheckedChange={(on) => onToggle(on === true)}
          aria-label={`Import ${s.key}`}
        />
        <ServiceIcon icon={icon} seed={s.slug} size="sm" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="truncate font-medium text-sm">{s.key}</span>
            {s.slug !== s.key && <span className="font-mono text-muted-foreground text-xs">{s.slug}</span>}
          </div>
          {spec && (
            <div className="truncate font-mono text-muted-foreground text-xs">{sourceText(spec.source)}</div>
          )}
        </div>
        {spec?.networking.mode === 'host' && <Fact icon={<Network />}>host network</Fact>}
        {spec?.advanced.privileged && <Fact icon={<ShieldAlert />}>privileged</Fact>}
        {info.length > 0 && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Details of ${s.key}`}
                className="text-muted-foreground"
              >
                <Info />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm" aria-label={info.map((n) => n.text).join('. ')}>
              <ul className="flex list-disc flex-col gap-1 pl-4">
                {info.map((n) => (
                  <li key={n.text}>{n.text}</li>
                ))}
              </ul>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
      {facts.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5 pl-[3.25rem]">{facts}</div>}
      {(shown.length > 0 || s.errors.length > 0 || (!generateSecrets && s.placeholders.length > 0)) && (
        <div className="mt-2 flex flex-col gap-1 pl-[3.25rem]">
          {s.errors.map((e) => (
            <NoteLine key={e} note={{ level: 'error', text: e }} />
          ))}
          {!generateSecrets &&
            s.placeholders.map((k) => (
              <NoteLine
                key={k}
                note={{ level: 'warn', text: `${k} is a placeholder: change it before you deploy` }}
              />
            ))}
          {shown.map((n) => (
            <NoteLine key={`${n.level}:${n.text}`} note={n} />
          ))}
        </div>
      )}
    </div>
  )
}
