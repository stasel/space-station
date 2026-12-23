/**
 * Text with `${{…}}` references where it is shown and not edited: each reference replaced by what it resolves to with
 * everything staged, as the next deploy gets it, and the reference as written on hover (or focus). From
 * variables.resolve, which never sends a value that reaches a secret ("secret" instead). `useResolvedReferences` asks
 * for every reference of a table or a field at once. The text as written shows only in the field that edits it.
 *
 * A setting that holds references (the image name, a mount's paths and volume name) has a line under its field with
 * what it resolves to (`ResolvedLine`), from the same query: each reference is resolved on its own and put in place
 * (resolvedTextView), so typing around them asks nothing again.
 */

import { hasReferences } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { Lock, TriangleAlert } from 'lucide-react'
import { useMemo } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  type ResolvedTextView,
  referenceNames,
  referenceText,
  resolvedTextView,
  splitReferences,
} from '@/lib/resolved-references'
import { errorMessage, type RouterInputs, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export type ResolveTarget = RouterInputs['variables']['resolve']['target']
export type Resolution = RouterOutputs['variables']['resolve'][number]
/** Resolutions by the name inside the reference (`global.TZ`). */
export type Resolutions = ReadonlyMap<string, Resolution>

/** The longest value a tooltip shows; the rest is cut. */
const SHOWN_MAX = 300

/** What the references in `values` resolve to, by name, or why that is not known: the query failed. */
function useResolutions(
  target: ResolveTarget | null,
  values: readonly (string | null | undefined)[],
): { resolved: Resolutions | undefined; error: string | null } {
  const names = referenceNames(values)
  const texts = names.map(referenceText)
  const q = useQuery({
    ...trpc.variables.resolve.queryOptions({
      target: target ?? { kind: 'global' },
      texts,
    }),
    enabled: target !== null && texts.length > 0,
  })
  const key = names.join('\n')
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `names`, a new array each render
  const resolved = useMemo(
    () => (q.data ? new Map(names.map((n, i) => [n, q.data[i] as Resolution])) : undefined),
    [q.data, key],
  )
  return { resolved, error: q.error ? errorMessage(q.error) : null }
}

/**
 * What the references in `values` resolve to, by name; undefined until known. `target` null: nothing to ask (the
 * editor is not shown).
 */
export function useResolvedReferences(
  target: ResolveTarget | null,
  values: readonly (string | null | undefined)[],
): Resolutions | undefined {
  return useResolutions(target, values).resolved
}

/** A resolution in words: the value (cut when long), "empty", "Secret", or why it does not resolve. */
export function ResolutionText({ r, className }: { r: Resolution; className?: string }) {
  if (r.errors.length > 0)
    return (
      <span className={cn('inline-flex items-start gap-1 whitespace-pre-line', className)}>
        <TriangleAlert className="mt-0.5 size-3 shrink-0" />
        {r.errors.join('\n')}
      </span>
    )
  if (r.secret)
    return (
      <span className={cn('inline-flex items-center gap-1', className)}>
        <Lock className="size-3 shrink-0" />
        Secret
      </span>
    )
  if (r.value === '') return <span className={cn('italic', className)}>empty</span>
  const v = r.value ?? ''
  return (
    <span className={cn('whitespace-pre-wrap break-all font-mono', className)}>
      {v.length > SHOWN_MAX ? `${v.slice(0, SHOWN_MAX)}…` : v}
    </span>
  )
}

/** A reference as written, for a tooltip: "From ${{shared.TAG}}". */
function WrittenAs({ reference }: { reference: string }) {
  return (
    <span>
      <span className="opacity-70">From </span>
      <span className="font-mono">{reference}</span>
    </span>
  )
}

/**
 * `value` as it resolves, for where it is shown and not edited (a row of a variables table): each reference that
 * `resolved` knows is replaced by its value, underlined, with the reference as written on hover and focus. One that
 * reaches a secret shows as a lock, one that does not resolve stays as written in the error colour with why on hover,
 * and one not known yet (loading) stays as written. The written text belongs to the field that edits it.
 */
export function ReferenceText({ value, resolved }: { value: string; resolved?: Resolutions }) {
  return (
    <>
      {splitReferences(value).map(({ text, name }, i) => {
        if (name === null) return text
        const r = resolved?.get(name)
        if (!r)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: static split of one value
            <span key={i} className="rounded bg-primary/15 px-0.5 text-primary">
              {text}
            </span>
          )
        const focusable = 'cursor-help outline-none focus-visible:ring-2'
        const shown =
          r.errors.length > 0 ? (
            <span className={cn(focusable, 'rounded bg-destructive/10 px-0.5 text-destructive')}>{text}</span>
          ) : r.secret ? (
            <span
              className={cn(
                focusable,
                'inline-flex items-center gap-0.5 rounded bg-muted px-1 align-baseline font-sans text-[11px]',
              )}
            >
              <Lock className="size-2.5" />
              secret
            </span>
          ) : r.value === '' || r.value === null ? (
            <span className={cn(focusable, 'rounded bg-muted px-1 font-sans text-[11px] italic')}>empty</span>
          ) : (
            <span
              className={cn(
                focusable,
                'text-primary underline decoration-dotted decoration-primary/60 underline-offset-[3px]',
              )}
            >
              {r.value.length > SHOWN_MAX ? `${r.value.slice(0, SHOWN_MAX)}…` : r.value}
            </span>
          )
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one value
          <Tooltip key={i}>
            {/* focusable, so the reference can be read without a mouse */}
            <TooltipTrigger asChild tabIndex={0}>
              {shown}
            </TooltipTrigger>
            <TooltipContent className="flex max-w-sm flex-col gap-0.5">
              <WrittenAs reference={text} />
              {(r.errors.length > 0 || r.secret) && <ResolutionText r={r} />}
            </TooltipContent>
          </Tooltip>
        )
      })}
    </>
  )
}

/**
 * `value` as written, for where the text itself is what is shown: the review of staged changes, whose edit is the
 * text. Each reference is a chip, and one `resolved` knows shows what it resolves to on hover and focus.
 */
export function WrittenText({ value, resolved }: { value: string; resolved?: Resolutions }) {
  return (
    <>
      {splitReferences(value).map(({ text, name }, i) => {
        if (name === null) return text
        const r = resolved?.get(name)
        const chip = 'rounded bg-primary/15 px-0.5 text-primary [text-decoration:inherit]'
        if (!r)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: static split of one value
            <span key={i} className={chip}>
              {text}
            </span>
          )
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one value
          <Tooltip key={i}>
            <TooltipTrigger asChild tabIndex={0}>
              <span className={cn(chip, 'cursor-help outline-none focus-visible:ring-2')}>{text}</span>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm">
              <ResolutionText r={r} />
            </TooltipContent>
          </Tooltip>
        )
      })}
    </>
  )
}

/**
 * A service's source where it is shown and not edited (its card, the sheet's header): the image name resolved
 * (serviceCard), with the name as written on hover when it has references.
 */
export function ShownSource({
  source,
  template,
  className,
}: {
  source: string
  template: string | null
  className?: string
}) {
  if (!template) return <span className={className}>{source}</span>
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn('cursor-help', className)}>{source}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">
        <span className="opacity-70">Written as </span>
        <span className="break-all font-mono">{template}</span>
      </TooltipContent>
    </Tooltip>
  )
}

/** What each text resolves to, with its references in place (resolvedTextView); one query for them all. */
export function useResolvedTexts(target: ResolveTarget | null, texts: readonly string[]): ResolvedTextView[] {
  const { resolved, error } = useResolutions(texts.some(hasReferences) ? target : null, texts)
  return texts.map((t) => resolvedTextView(t, resolved, error))
}

/**
 * The line under a field whose text has references: what it resolves to with everything staged, as the next deploy
 * gets it, or why it does not. A reference that reaches a secret shows as one, without its value. Nothing for a text
 * without references.
 */
export function ResolvedLine({
  text,
  view,
  id,
  className,
  label = 'Resolves to',
}: {
  text: string
  view: ResolvedTextView
  id?: string
  className?: string
  /** What comes before the value: which field's text it is, when a row has several. */
  label?: string
}) {
  if (!hasReferences(text)) return null
  if (view.errors.length > 0)
    return (
      <span id={id} className={cn('flex items-start gap-1 text-[11px] text-destructive', className)}>
        <TriangleAlert className="mt-px size-3 shrink-0" />
        <span className="whitespace-pre-line break-words">{view.errors.join('\n')}</span>
      </span>
    )
  return (
    <span id={id} className={cn('block break-all text-[11px] text-muted-foreground', className)}>
      {label}{' '}
      <span className="font-mono text-foreground">
        {view.parts.map((p, i) =>
          p.kind === 'secret' ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text, in order
            <span key={i} className="inline-flex items-center gap-0.5 rounded bg-muted px-1 font-sans">
              <Lock className="size-2.5" />
              secret
            </span>
          ) : p.kind === 'unknown' ? (
            // not known yet: the reference as written, dimmed
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text, in order
            <span key={i} className="text-muted-foreground">
              {p.text}
            </span>
          ) : (
            p.text
          ),
        )}
      </span>
    </span>
  )
}
