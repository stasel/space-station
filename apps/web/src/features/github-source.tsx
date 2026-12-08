import { type GithubSource, githubSourceSchema, parseGithubRepo, shortSha } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { GitBranch, Globe, Lock } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { z } from 'zod'
import { Combobox, type ComboItem } from '@/components/combobox'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { timeAgo } from '@/lib/format'
import { errorMessage, trpc } from '@/lib/trpc'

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
 * Repository → branch → (optional) pinned commit, plus where the Dockerfile is. With a token connected the
 * repositories come from GitHub; without one, any public repository can be typed or pasted.
 *
 * `onPinPendingChange` reports "Pin a commit" switched on with no commit chosen yet (the list is still loading,
 * empty or failed): the value then still means the branch head, so the parent must not accept it.
 */
export function GithubSourceFields({
  value,
  onChange,
  onPinPendingChange,
  idPrefix = 'gh',
}: {
  value: GithubSource
  onChange: (v: GithubSource) => void
  onPinPendingChange?: (pending: boolean) => void
  idPrefix?: string
}) {
  const status = useQuery(trpc.github.status.queryOptions())
  const connected = status.data?.connected ?? false
  const repos = useQuery({ ...trpc.github.repos.queryOptions(), enabled: connected, staleTime: 60_000 })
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
  const [repoText, setRepoText] = useState(value.repo)
  useEffect(() => setRepoText(value.repo), [value.repo])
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

  const setRepo = (r: string) => {
    if (r === value.repo) return
    const known = repos.data?.find((x) => x.fullName === r)
    setPinOn(false)
    onChange({ ...value, repo: r, branch: known?.defaultBranch ?? '', commit: null })
  }

  const repoItems: ComboItem[] = (repos.data ?? []).map((r) => ({
    value: r.fullName,
    keywords: r.description ? [r.description] : undefined,
    label: (
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {r.private ? (
          <Lock className="size-3.5 text-muted-foreground" />
        ) : (
          <Globe className="size-3.5 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{r.fullName}</span>
        {r.pushedAt && <span className="shrink-0 text-muted-foreground text-xs">{timeAgo(r.pushedAt)}</span>}
      </span>
    ),
  }))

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

  const rootDirError = fieldError(shape.rootDir, value.rootDir)
  const dockerfileError = fieldError(shape.dockerfile, value.dockerfile)
  const targetError = fieldError(shape.target, value.target)

  return (
    <FieldGroup className="gap-5">
      <Field data-invalid={!!value.repo && !repoOk}>
        <FieldLabel htmlFor={`${idPrefix}-repo`}>Repository</FieldLabel>
        {connected ? (
          <Combobox
            id={`${idPrefix}-repo`}
            value={value.repo}
            display={<span className="font-mono text-[13px]">{value.repo}</span>}
            placeholder="Choose a repository"
            searchPlaceholder="Search, or paste owner/name or a URL"
            items={repoItems}
            onChange={setRepo}
            custom={parseGithubRepo}
            loading={repos.isFetching}
            empty={
              repos.error ? errorMessage(repos.error) : 'No repository matches. Paste owner/name or a URL.'
            }
          />
        ) : (
          <Input
            id={`${idPrefix}-repo`}
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            placeholder="owner/name or https://github.com/owner/name"
            value={repoText}
            onChange={(e) => setRepoText(e.target.value)}
            // looked up when the field is left, not on every keystroke (GitHub limits anonymous calls)
            onBlur={() => {
              const r = parseGithubRepo(repoText)
              setRepoText(r ?? repoText.trim())
              setRepo(r ?? repoText.trim())
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
        )}
        {value.repo && !repoOk ? (
          <FieldError>Use owner/name, for example caddyserver/caddy</FieldError>
        ) : repo.isFetching ? (
          <FieldDescription className="flex items-center gap-1.5">
            <Spinner className="size-3" /> Looking up the repository…
          </FieldDescription>
        ) : repo.error ? (
          // without the API (rate limit), branches still come from git; only a missing repository blocks
          <FieldError>{errorMessage(repo.error)}</FieldError>
        ) : repo.data ? (
          <FieldDescription className="flex items-center gap-1.5">
            {repo.data.private ? <Lock className="size-3" /> : <Globe className="size-3" />}
            {repo.data.private ? 'Private' : 'Public'}
            {repo.data.description && <span className="truncate">· {repo.data.description}</span>}
          </FieldDescription>
        ) : (
          !connected && (
            <FieldDescription>
              Public repositories work as they are. For private ones,{' '}
              <Link to="/settings" className="text-primary hover:underline">
                connect GitHub in Settings
              </Link>
              .
            </FieldDescription>
          )
        )}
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

      <div className="grid gap-4 sm:grid-cols-3">
        <Field data-invalid={!!rootDirError}>
          <FieldLabel htmlFor={`${idPrefix}-root`}>Root directory</FieldLabel>
          <Input
            id={`${idPrefix}-root`}
            className="font-mono"
            placeholder="(repository root)"
            value={value.rootDir}
            onChange={(e) => onChange({ ...value, rootDir: e.target.value.trim() })}
          />
          {rootDirError && <FieldError>{rootDirError}</FieldError>}
        </Field>
        <Field data-invalid={!!dockerfileError}>
          <FieldLabel htmlFor={`${idPrefix}-dockerfile`}>Dockerfile</FieldLabel>
          <Input
            id={`${idPrefix}-dockerfile`}
            className="font-mono"
            value={value.dockerfile}
            onChange={(e) => onChange({ ...value, dockerfile: e.target.value.trim() })}
          />
          {dockerfileError && <FieldError>{dockerfileError}</FieldError>}
        </Field>
        <Field data-invalid={!!targetError}>
          <FieldLabel htmlFor={`${idPrefix}-target`}>Build target</FieldLabel>
          <Input
            id={`${idPrefix}-target`}
            className="font-mono"
            placeholder="(last stage)"
            value={value.target}
            onChange={(e) => onChange({ ...value, target: e.target.value.trim() })}
          />
          {targetError && <FieldError>Letters, digits, dots, dashes and underscores</FieldError>}
        </Field>
      </div>
      <FieldDescription className="-mt-2">
        The Dockerfile path is relative to the root directory, which is also the build context.
      </FieldDescription>
    </FieldGroup>
  )
}
