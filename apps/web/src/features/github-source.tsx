import { type GithubSource, githubSourceSchema, parseGithubRepo, shortSha } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { GitBranch, Globe, Lock } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { z } from 'zod'
import { AutocompleteInput, type AutocompleteOption } from '@/components/autocomplete-input'
import { Combobox, type ComboItem } from '@/components/combobox'
import { InfoTip } from '@/components/common'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { useDebounced } from '@/hooks/use-debounced'
import { timeAgo } from '@/lib/format'
import { GithubIcon } from '@/lib/icons'
import { mergeRepos, parseRepoQuery, suggestRepos } from '@/lib/repo-suggest'
import { errorCode, errorMessage, trpc } from '@/lib/trpc'

const shape = githubSourceSchema.shape

export const emptyGithubSource = (): GithubSource => ({
  type: 'github',
  repo: '',
  branch: '',
  commit: null,
  rootDir: '',
  dockerfile: 'Dockerfile',
  target: '',
})

export function githubSourceValid(s: GithubSource): boolean {
  return githubSourceSchema.safeParse(s).success
}

function fieldError(schema: z.ZodType, v: unknown): string | null {
  const r = schema.safeParse(v)
  return r.success ? null : (r.error.issues[0]?.message ?? 'Not valid')
}

/**
 * Repository → branch → (optional) pinned commit, plus where the Dockerfile is.
 *
 * The repository is typed (owner/name or a URL) and looked up when the field is left or on Enter, or picked from
 * suggestions, which only help: with a token connected, its repositories (on focus too); once "owner/" is typed,
 * that owner's public repositories as well (`lib/repo-suggest.ts` ranks them). An owner's list is asked for once
 * per owner, 300 ms after the owner part stops changing, and only while the suggestions are open (the field has
 * the focus): typing the name filters it here, and a filled-in field asks GitHub nothing until it is used. A list
 * that fails (rate limit, network) says so in place of the suggestions; typing the repository still works. While
 * the text is no repository yet ("awe", "stasel/") the best suggestion is highlighted, so Enter takes it rather than
 * text that has nothing to look up.
 *
 * `onPinPendingChange` reports "Pin a commit" switched on with no commit chosen yet (the list is still loading,
 * empty or failed): the value then still means the branch head, so the parent must not accept it. `autoFocus` puts
 * the focus in the Repository field when the fields appear.
 */
export function GithubSourceFields({
  value,
  onChange,
  onPinPendingChange,
  idPrefix = 'gh',
  autoFocus = false,
}: {
  value: GithubSource
  onChange: (v: GithubSource) => void
  onPinPendingChange?: (pending: boolean) => void
  idPrefix?: string
  autoFocus?: boolean
}) {
  const status = useQuery(trpc.github.status.queryOptions())
  const connected = status.data?.connected ?? false
  const repos = useQuery({ ...trpc.github.repos.queryOptions(), enabled: connected, staleTime: 60_000 })
  const [repoText, setRepoText] = useState(value.repo)
  useEffect(() => setRepoText(value.repo), [value.repo])
  /** The suggestions are open: the field has the focus and was typed in (or focused, with a token). */
  const [listOpen, setListOpen] = useState(false)
  const typed = parseRepoQuery(repoText)
  // GitHub ignores case in owner names: one list (and one cached answer) per owner
  const typedOwner = typed ? typed.owner.toLowerCase() : null
  const owner = useDebounced(typedOwner, 300)
  const ownerRepos = useQuery({
    ...trpc.github.ownerRepos.queryOptions({ owner: owner ?? '' }),
    enabled: owner !== null && owner === typedOwner && listOpen,
    retry: false,
    staleTime: 5 * 60_000,
  })
  const repoOk = shape.repo.safeParse(value.repo).success
  const repo = useQuery({
    ...trpc.github.repo.queryOptions({ repo: value.repo }),
    enabled: repoOk,
    retry: false,
    staleTime: 60_000,
  })
  const branches = useQuery({
    ...trpc.github.branches.queryOptions({ repo: value.repo }),
    enabled: repoOk,
    retry: false,
    staleTime: 30_000,
  })
  const branchOk = shape.branch.safeParse(value.branch).success
  const [pinOn, setPinOn] = useState(false)
  const pinned = value.commit !== null || pinOn
  const commits = useQuery({
    ...trpc.github.commits.queryOptions({ repo: value.repo, branch: value.branch }),
    enabled: repoOk && branchOk && pinned,
    retry: false,
    staleTime: 30_000,
  })

  // switching the pin on picks the newest commit, also when the list only arrives afterwards
  const newest = commits.data?.[0]?.sha
  useEffect(() => {
    if (pinOn && value.commit === null && newest) onChange({ ...value, commit: newest })
  }, [pinOn, newest, value, onChange])
  // pinOn only bridges "switched on, no commit yet": once a commit is set the value itself is pinned, so a parent
  // that clears it (Reset to an unpinned source) turns the switch off instead of getting the newest commit again
  useEffect(() => {
    if (value.commit !== null) setPinOn(false)
  }, [value.commit])

  const pinPending = pinOn && value.commit === null
  useEffect(() => {
    onPinPendingChange?.(pinPending)
    return () => onPinPendingChange?.(false)
  }, [pinPending, onPinPendingChange])

  // a typed repository: start from its default branch once GitHub says which one that is
  const defaultBranch = repo.data?.defaultBranch
  useEffect(() => {
    if (defaultBranch && !value.branch) onChange({ ...value, branch: defaultBranch })
  }, [defaultBranch, value, onChange])

  // the token's repositories first: they also know the private ones
  const withOwner = typed !== null
  const known = useMemo(
    () => (withOwner ? mergeRepos(repos.data ?? [], ownerRepos.data ?? []) : (repos.data ?? [])),
    [withOwner, repos.data, ownerRepos.data],
  )
  const setRepo = (r: string) => {
    if (r === value.repo) return
    const found = known.find((x) => x.fullName === r)
    setPinOn(false)
    onChange({ ...value, repo: r, branch: found?.defaultBranch ?? '', commit: null })
  }
  /** Takes what is typed as the repository: owner/name from a URL, or the text as it is (then flagged). */
  const takeTyped = () => {
    const r = parseGithubRepo(repoText) ?? repoText.trim()
    setRepoText(r)
    setRepo(r)
    return r
  }

  const suggestions = suggestRepos(repoText, known)
  const repoOptions: AutocompleteOption[] = suggestions.map((r) => ({
    value: r.fullName,
    content: (
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {r.private ? (
          <Lock className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <Globe className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
          {r.fullName}
          {r.private && <span className="sr-only">, private</span>}
        </span>
        {r.pushedAt && (
          <span className="shrink-0 text-muted-foreground text-xs">
            <span className="sr-only">, pushed </span>
            {timeAgo(r.pushedAt)}
          </span>
        )}
      </span>
    ),
  }))
  const ownerPending = typedOwner !== null && (owner !== typedOwner || ownerRepos.isFetching)
  /** The line shown in place of suggestions: why there are none. */
  const noSuggestions = typed
    ? ownerRepos.error
      ? errorMessage(ownerRepos.error)
      : ownerPending
        ? `Looking up the repositories of ${typed.owner}…`
        : `No repository of ${typed.owner} matches. Type the whole name, or paste a URL.`
    : connected && repos.error
      ? errorMessage(repos.error)
      : connected && repos.isPending
        ? 'Loading your repositories…'
        : connected
          ? "None of your repositories matches. Type owner/ to see anyone's repositories."
          : 'Type the owner and a slash, such as caddyserver/, to see their repositories.'

  const branchItems: ComboItem[] = (branches.data ?? [])
    .slice()
    .sort((a, b) =>
      a.name === defaultBranch ? -1 : b.name === defaultBranch ? 1 : a.name.localeCompare(b.name),
    )
    .map((b) => ({
      value: b.name,
      label: (
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{b.name}</span>
          {b.name === defaultBranch && <span className="text-muted-foreground text-xs">default</span>}
          <span className="font-mono text-muted-foreground text-xs">{shortSha(b.sha)}</span>
        </span>
      ),
    }))

  const commitItems: ComboItem[] = (commits.data ?? []).map((c) => ({
    value: c.sha,
    keywords: [c.message, c.author],
    label: (
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="shrink-0 font-mono text-muted-foreground text-xs">{shortSha(c.sha)}</span>
        <span className="min-w-0 flex-1 truncate">{c.message}</span>
        <span className="shrink-0 text-muted-foreground text-xs">
          {c.author}
          {c.date ? ` · ${timeAgo(c.date)}` : ''}
        </span>
      </span>
    ),
  }))
  const pinnedCommit = commits.data?.find((c) => c.sha === value.commit)

  // what the field says about the repository under it, also read out with the field
  const repoHintId = `${idPrefix}-repo-hint`
  const repoInvalid = !!value.repo && (!repoOk || errorCode(repo.error) === 'NOT_FOUND')
  const repoHint =
    value.repo && !repoOk ? (
      <FieldError id={repoHintId}>Use owner/name, for example caddyserver/caddy</FieldError>
    ) : repo.isFetching ? (
      <FieldDescription id={repoHintId} className="flex items-center gap-1.5">
        <Spinner className="size-3" /> Looking up the repository…
      </FieldDescription>
    ) : repo.error ? (
      // without the API (rate limit), branches still come from git; only a missing repository blocks
      <FieldError id={repoHintId}>{errorMessage(repo.error)}</FieldError>
    ) : repo.data ? (
      <FieldDescription id={repoHintId} className="flex items-center gap-1.5">
        {repo.data.private ? <Lock className="size-3" /> : <Globe className="size-3" />}
        {repo.data.private ? 'Private' : 'Public'}
        {repo.data.description && <span className="truncate">· {repo.data.description}</span>}
      </FieldDescription>
    ) : !connected ? (
      <FieldDescription id={repoHintId}>
        Public repositories work as they are. For private ones,{' '}
        <Link to="/settings" className="text-primary hover:underline">
          connect GitHub in Settings
        </Link>
        .
      </FieldDescription>
    ) : null

  const rootDirError = fieldError(shape.rootDir, value.rootDir)
  const dockerfileError = fieldError(shape.dockerfile, value.dockerfile)
  const targetError = fieldError(shape.target, value.target)

  return (
    <FieldGroup className="gap-5">
      <Field data-invalid={repoInvalid}>
        <FieldLabel htmlFor={`${idPrefix}-repo`}>Repository</FieldLabel>
        <AutocompleteInput
          id={`${idPrefix}-repo`}
          value={repoText}
          onValueChange={setRepoText}
          options={repoOptions}
          // a suggestion is taken at once
          onPick={(r) => {
            setRepoText(r)
            setRepo(r)
          }}
          listLabel="GitHub repositories"
          // the token's repositories are there to choose from before anything is typed
          openOnFocus={connected}
          // text that is no repository has nothing to look up: Enter takes the best suggestion instead; a
          // repository typed in full is taken as typed
          autoHighlight={parseGithubRepo(repoText) === null}
          empty={noSuggestions}
          loading={(connected && repos.isFetching) || (ownerPending && listOpen)}
          startAddon={<GithubIcon />}
          onOpenChange={setListOpen}
          // typed text is looked up on Enter, unless it changes nothing: then Enter submits the form as usual
          onEnter={(e) => {
            const r = parseGithubRepo(repoText) ?? repoText.trim()
            if (r === value.repo) return
            e.preventDefault()
            takeTyped()
          }}
          inputProps={{
            autoFocus,
            className: 'font-mono',
            placeholder: 'owner/name or https://github.com/owner/name',
            'aria-describedby': repoHint ? repoHintId : undefined,
            'aria-invalid': repoInvalid,
            // looked up when the field is left, not on every keystroke (GitHub limits anonymous calls)
            onBlur: takeTyped,
          }}
        />
        {repoHint}
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={!!value.branch && !branchOk}>
          <FieldLabel htmlFor={`${idPrefix}-branch`}>Branch</FieldLabel>
          <Combobox
            id={`${idPrefix}-branch`}
            value={value.branch}
            display={
              <span className="flex items-center gap-1.5 font-mono text-[13px]">
                <GitBranch className="size-3.5 text-muted-foreground" />
                {value.branch}
              </span>
            }
            placeholder={repoOk ? 'Choose a branch' : 'Choose a repository first'}
            searchPlaceholder="Search, or type a branch name"
            items={branchItems}
            disabled={!repoOk}
            onChange={(b) => {
              if (b === value.branch) return
              setPinOn(false)
              onChange({ ...value, branch: b, commit: null })
            }}
            custom={(t) => (shape.branch.safeParse(t).success ? t : null)}
            loading={branches.isFetching}
            empty={branches.error ? errorMessage(branches.error) : 'No branch matches'}
          />
        </Field>

        <Field>
          <div className="flex items-center justify-between gap-2">
            <FieldLabel htmlFor={`${idPrefix}-commit`}>Commit</FieldLabel>
            <label className="flex items-center gap-1.5 text-muted-foreground text-xs">
              Pin a commit
              <Switch
                size="sm"
                checked={pinned}
                disabled={!repoOk || !branchOk}
                onCheckedChange={(on) => {
                  setPinOn(on)
                  if (!on) onChange({ ...value, commit: null })
                }}
              />
            </label>
          </div>
          {pinned ? (
            <Combobox
              id={`${idPrefix}-commit`}
              value={value.commit ?? ''}
              display={
                <span className="flex min-w-0 items-center gap-2">
                  <span className="font-mono text-[13px]">{shortSha(value.commit)}</span>
                  {pinnedCommit && (
                    <span className="truncate text-muted-foreground">{pinnedCommit.message}</span>
                  )}
                </span>
              }
              placeholder="Choose a commit"
              searchPlaceholder="Search messages, or paste a full SHA"
              items={commitItems}
              onChange={(sha) => onChange({ ...value, commit: sha })}
              custom={(t) => (/^[0-9a-f]{40}$/.test(t.toLowerCase()) ? t.toLowerCase() : null)}
              loading={commits.isFetching}
              empty={
                commits.error
                  ? errorMessage(commits.error)
                  : 'Paste the full 40-character SHA of an older commit'
              }
              invalid={pinPending}
            />
          ) : (
            <div className="flex h-9 items-center rounded-md border border-dashed px-3 text-muted-foreground text-sm">
              Newest on {value.branch || 'the branch'} at each deploy
            </div>
          )}
        </Field>
      </div>

      {/* one per row, full width: paths can be long */}
      <Field data-invalid={!!rootDirError}>
        <FieldLabel htmlFor={`${idPrefix}-root`}>Root directory</FieldLabel>
        <Input
          id={`${idPrefix}-root`}
          className="font-mono"
          placeholder="(repository root)"
          aria-describedby={`${idPrefix}-root-hint`}
          aria-invalid={!!rootDirError}
          value={value.rootDir}
          onChange={(e) => onChange({ ...value, rootDir: e.target.value.trim() })}
        />
        <FieldDescription id={`${idPrefix}-root-hint`}>
          The folder to build, which is also the build context. Empty for the whole repository.
        </FieldDescription>
        {rootDirError && <FieldError>{rootDirError}</FieldError>}
      </Field>
      <Field data-invalid={!!dockerfileError}>
        <FieldLabel htmlFor={`${idPrefix}-dockerfile`}>Dockerfile</FieldLabel>
        <Input
          id={`${idPrefix}-dockerfile`}
          className="font-mono"
          aria-describedby={`${idPrefix}-dockerfile-hint`}
          aria-invalid={!!dockerfileError}
          value={value.dockerfile}
          onChange={(e) => onChange({ ...value, dockerfile: e.target.value.trim() })}
        />
        <FieldDescription id={`${idPrefix}-dockerfile-hint`}>
          The path of the Dockerfile, relative to the root directory.
        </FieldDescription>
        {dockerfileError && <FieldError>{dockerfileError}</FieldError>}
      </Field>
      <Field data-invalid={!!targetError}>
        <div className="flex items-center gap-1">
          <FieldLabel htmlFor={`${idPrefix}-target`}>Build target</FieldLabel>
          <InfoTip
            label="About Build target"
            text="Only for a Dockerfile with several stages (`FROM … AS name`): the stage to build, as with `docker build --target`. Leave it empty to build the last stage."
          />
        </div>
        <Input
          id={`${idPrefix}-target`}
          className="font-mono"
          placeholder="(last stage)"
          aria-describedby={`${idPrefix}-target-hint`}
          aria-invalid={!!targetError}
          value={value.target}
          onChange={(e) => onChange({ ...value, target: e.target.value.trim() })}
        />
        <FieldDescription id={`${idPrefix}-target-hint`}>
          The stage of a multi-stage Dockerfile to build. Empty for the last stage.
        </FieldDescription>
        {targetError && <FieldError>Letters, digits, dots, dashes and underscores</FieldError>}
      </Field>
    </FieldGroup>
  )
}
