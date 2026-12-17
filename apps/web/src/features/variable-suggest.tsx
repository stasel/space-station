/**
 * The environment editor's suggestions (features/variables.tsx), from variables.suggestions: the name field offers
 * the names other services and projects use (`VariableNameInput`), and a value field completes a `${{…}}` reference
 * as it is typed (`ReferenceTextarea`): `shared.` and the project's services, then a name of the one picked, or a
 * variable of the same service. Only names: the server sends no value, so none can be suggested or shown.
 * lib/variable-suggest.ts decides what is offered.
 *
 * A one-line setting that may hold references (an image name, a mount's paths and volume name) uses `ReferenceInput`:
 * an AutocompleteInput whose list offers the references while the caret is in a `${{`, and its own suggestions (the
 * server's volumes, its folders) otherwise.
 *
 * The reference list belongs to a textarea, so it is not the combobox AutocompleteInput builds on an input: it uses
 * `useAutocomplete` for its state and keys, and keeps the textarea a textbox (a textarea cannot be a combobox) that
 * points at the list with aria-controls and aria-activedescendant. The list opens under the `${{` being typed, found
 * with a hidden copy of the textarea, rather than under the whole field: the raw editor is a tall one.
 */
import { useQuery } from '@tanstack/react-query'
import { Box, Layers, Sparkles, Variable } from 'lucide-react'
import { type ComponentProps, type Ref, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { AutocompleteInput, type AutocompleteOption, useAutocomplete } from '@/components/autocomplete-input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import type { VariablesDraft } from '@/lib/draft-variables'
import { plural } from '@/lib/format'
import { draftResolveTarget } from '@/lib/resolved-references'
import { type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import {
  applyReference,
  nameOptions,
  nameUsage,
  type ReferenceOption,
  type ReferenceSources,
  referenceAt,
  referenceOptions,
} from '@/lib/variable-suggest'
import type { ResolveTarget } from './reference-text.tsx'

export type VariableSuggestions = RouterOutputs['variables']['suggestions']

/**
 * variables.suggestions of a project, or without one those of the server-wide variables, while `enabled`: the dialog
 * is open, the raw editor shown.
 */
export function useVariableSuggestions(projectId: string | undefined, enabled: boolean) {
  return useQuery({ ...trpc.variables.suggestions.queryOptions({ projectId }), enabled })
}

/** What a reference in a value of these variables can name; null until the suggestions are there. */
export function referenceSources(
  data: VariableSuggestions | undefined,
  where: Pick<ReferenceSources, 'own' | 'self' | 'editing' | 'inGlobal'>,
): ReferenceSources | null {
  if (!data) return null
  // a server-wide value names only server-wide variables: no project's, and no built-ins, which are a service's
  if (where.inGlobal) return { global: data.global, shared: [], services: [], builtins: [], ...where }
  return {
    global: data.global,
    shared: data.shared,
    services: data.services,
    builtins: data.builtins,
    ...where,
  }
}

/** A variable's name: typed freely, with the names in use elsewhere on the server suggested. */
export function VariableNameInput({
  id,
  value,
  onValueChange,
  names,
  existing,
  autoFocus,
  invalid,
}: {
  id: string
  value: string
  onValueChange: (value: string) => void
  /** variables.suggestions' names; undefined while they load. */
  names: VariableSuggestions['names'] | undefined
  /** The names the variables being edited have already: not offered. */
  existing: readonly string[]
  autoFocus?: boolean
  invalid?: boolean
}) {
  const options: AutocompleteOption[] = nameOptions(value, names, existing).map((n) => ({
    value: n.name,
    // where it is used goes under the name, which so has the list's whole width (on a phone too); a longer name
    // still is cut, and its title shows it whole
    content: (
      <span className="min-w-0 flex-1">
        <span title={n.name} className="block truncate font-mono text-sm">
          {n.name}
        </span>
        <span className="block text-muted-foreground text-xs">{nameUsage(n)}</span>
      </span>
    ),
  }))
  return (
    <AutocompleteInput
      id={id}
      value={value}
      onValueChange={onValueChange}
      options={options}
      onPick={onValueChange}
      listLabel="Variables in use on this server"
      // a name and where it is used: wider than a narrow field
      listClassName="min-w-72"
      inputProps={{
        className: 'font-mono',
        placeholder: 'DATABASE_URL',
        autoFocus,
        'aria-invalid': invalid,
      }}
    />
  )
}

/** The textarea's styles that decide where its text goes, which the hidden copy takes over. */
const MIRRORED = [
  'boxSizing',
  'width',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderStyle',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'lineHeight',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
  'textAlign',
  'textIndent',
  'textTransform',
  'whiteSpace',
  'overflowWrap',
  'wordBreak',
] as const

/**
 * Where the character at `index` is in a textarea, from its border box's top left corner (scrolling aside): a hidden
 * copy of the textarea holds the text before it, then the rest in a span, whose place is the character's.
 */
function textPosition(el: HTMLTextAreaElement, index: number): { left: number; top: number; height: number } {
  const style = getComputedStyle(el)
  const mirror = document.createElement('div')
  for (const p of MIRRORED) mirror.style[p] = style[p]
  mirror.style.position = 'absolute'
  mirror.style.visibility = 'hidden'
  mirror.style.top = '0'
  mirror.style.left = '-9999px'
  // a scrollbar narrows the lines; without one, a copy that grows with its text has none either
  mirror.style.overflowY = el.scrollHeight > el.clientHeight ? 'scroll' : 'hidden'
  mirror.textContent = el.value.slice(0, index)
  const rest = document.createElement('span')
  rest.textContent = el.value.slice(index) || '.'
  mirror.append(rest)
  document.body.append(mirror)
  const lineHeight = Number.parseFloat(style.lineHeight)
  const position = {
    left: rest.offsetLeft + Number.parseFloat(style.borderLeftWidth),
    top: rest.offsetTop + Number.parseFloat(style.borderTopWidth),
    height: Number.isNaN(lineHeight) ? Number.parseFloat(style.fontSize) * 1.2 : lineHeight,
  }
  mirror.remove()
  return position
}

/** A text with a reference in it, or one being typed. */
const typingReference = (text: string) => text.includes('${{')

/** What a one-line setting with references needs: what to suggest after `${{`, and where its references resolve. */
export interface FieldReferences {
  /** null while variables.suggestions loads or failed: nothing is suggested then. */
  sources: ReferenceSources | null
  /** null: nothing is resolved (no line under the field). */
  target: ResolveTarget | null
}

/**
 * For the settings of a service: references resolve as in its variables' values, with everything staged. The
 * suggestions load once `texts` has a `${{` (one is typed): only then are they of use.
 */
export function useServiceFieldReferences(
  service: { id: string; projectId: string; slug: string },
  texts: readonly string[],
): FieldReferences {
  const suggestions = useVariableSuggestions(service.projectId, texts.some(typingReference))
  const own = suggestions.data?.services.find((s) => s.slug === service.slug)?.variables ?? []
  return {
    sources: referenceSources(suggestions.data, { own, self: service.slug }),
    target: { kind: 'service', serviceId: service.id },
  }
}

/**
 * For the New service dialog: references resolve as in a value of its variables (the draft's, sent with the query as
 * draftResolveTarget does), `texts` being the fields' texts. The suggestions load once one has a `${{`.
 */
export function useDraftFieldReferences(
  projectId: string,
  slug: string,
  variables: VariablesDraft,
  texts: readonly string[],
): FieldReferences {
  const suggestions = useVariableSuggestions(projectId, texts.some(typingReference))
  return {
    sources: referenceSources(suggestions.data, {
      own: variables.variables.map((v) => v.key),
      self: slug || undefined,
    }),
    target: draftResolveTarget(projectId, slug, variables.variables, texts),
  }
}

function ReferenceIcon({ option }: { option: ReferenceOption }) {
  const Icon =
    option.kind === 'builtin'
      ? Sparkles
      : option.kind === 'variable'
        ? Variable
        : option.value === 'shared.'
          ? Layers
          : Box
  return <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
}

/** A reference in a list: its icon, its name, and what it is. */
function ReferenceOptionContent({ option: o }: { option: ReferenceOption }) {
  return (
    <>
      <ReferenceIcon option={o} />
      <span className="min-w-0 flex-1">
        <span title={o.label} className="block truncate font-mono text-sm">
          {o.label}
        </span>
        {/* wrapped, not cut: a built-in's description says what matters at its end */}
        {o.detail && (
          <span className="wrap-break-word block text-pretty text-muted-foreground text-xs">{o.detail}</span>
        )}
      </span>
    </>
  )
}

/** Marks a reference among an AutocompleteInput's options, which are otherwise the field's own suggestions. */
const REFERENCE_OPTION = '\u0000ref:'

/**
 * A one-line field that completes `${{…}}` references as ReferenceTextarea does, and otherwise suggests what the
 * AutocompleteInput it wraps is given (none, the server's volumes, its folders). `references` null: nothing is
 * suggested after `${{` (the suggestions load, or the field takes no references).
 */
export function ReferenceInput({
  references,
  value,
  onValueChange,
  options = [],
  onPick,
  continues,
  autoHighlight,
  empty,
  listLabel = 'Suggestions',
  inputProps,
  ...props
}: Omit<ComponentProps<typeof AutocompleteInput>, 'options' | 'onPick' | 'listLabel'> & {
  options?: AutocompleteOption[]
  onPick?: (value: string) => void
  listLabel?: string
  references: ReferenceSources | null
}) {
  const input = useRef<HTMLInputElement | null>(null)
  const [caret, setCaret] = useState<number | null>(null)
  /** Where the caret goes once a picked reference is in the field (setting the value puts it at the end). */
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    const p = pendingCaret.current
    if (p === null || !input.current) return
    pendingCaret.current = null
    input.current.setSelectionRange(p, p)
  })
  const at = caret === null || !references ? null : referenceAt(value, caret)
  const refs = at && references ? referenceOptions(at.query, references) : null
  const setInput = useCallback(
    (el: HTMLInputElement | null) => {
      input.current = el
      const outer = inputProps?.ref as Ref<HTMLInputElement> | undefined
      if (typeof outer === 'function') outer(el)
      else if (outer) outer.current = el
    },
    [inputProps?.ref],
  )
  return (
    <AutocompleteInput
      {...props}
      value={value}
      onValueChange={(v) => {
        // the input has the new text and its caret already: the list follows both in the same render
        setCaret(input.current?.selectionStart ?? null)
        onValueChange(v)
      }}
      options={
        refs
          ? refs.map((o) => ({
              value: REFERENCE_OPTION + o.value,
              content: <ReferenceOptionContent option={o} />,
            }))
          : options
      }
      onPick={(v) => {
        if (!v.startsWith(REFERENCE_OPTION)) {
          onPick?.(v)
          return
        }
        const o = refs?.find((r) => REFERENCE_OPTION + r.value === v)
        if (!o || !at) return
        const next = applyReference(value, at, o)
        pendingCaret.current = next.caret
        setCaret(next.caret)
        onValueChange(next.text)
      }}
      // a scope goes on to its names
      continues={(v) => (v.startsWith(REFERENCE_OPTION) ? v.endsWith('.') : (continues?.(v) ?? false))}
      // the first reference is the likeliest: Enter takes it
      autoHighlight={refs ? true : autoHighlight}
      empty={refs ? null : empty}
      listLabel={refs ? 'References' : listLabel}
      inputProps={{
        ...inputProps,
        ref: setInput,
        onSelect: (e) => {
          inputProps?.onSelect?.(e)
          setCaret(e.currentTarget.selectionStart)
        },
      }}
    />
  )
}

/**
 * A textarea for a variable's value, or a whole .env text, that completes `${{…}}` references: typing `${{` opens the
 * list, which follows what is typed, and a picked variable closes the reference with `}}`, as typing one does. Arrows
 * and Enter work in the list while it is open, and as in any textarea otherwise; Escape closes it.
 */
export function ReferenceTextarea({
  value,
  onValueChange,
  sources,
  editingAt,
  onKeyDown,
  onBlur,
  ...props
}: Omit<ComponentProps<'textarea'>, 'value' | 'onChange' | 'ref'> & {
  value: string
  onValueChange: (value: string) => void
  /** What a reference can name; null while variables.suggestions loads or failed: nothing is suggested then. */
  sources: ReferenceSources | null
  /**
   * For a text of several variables (the raw editor): the variable whose value holds the reference that starts at
   * `open`, which that reference must not name (ReferenceSources.editing).
   */
  editingAt?: (text: string, open: number) => ReferenceSources['editing']
}) {
  const textarea = useRef<HTMLTextAreaElement | null>(null)
  const [caret, setCaret] = useState<number | null>(null)
  /** Where the caret goes once a picked suggestion is in the field (setting the value puts it at the end). */
  const pendingCaret = useRef<number | null>(null)
  /** The `${{` the list opened under (ReferenceAt.open). */
  const anchorAt = useRef(0)
  // the list's anchor: the `${{`, wherever the textarea is now. Its element is the textarea, so the list follows it
  // when the page scrolls or the textarea moves
  const anchor = useRef<{ contextElement?: Element; getBoundingClientRect: () => DOMRect } | null>(null)
  if (!anchor.current)
    anchor.current = {
      getBoundingClientRect: () => {
        const el = textarea.current
        if (!el) return new DOMRect()
        const box = el.getBoundingClientRect()
        const at = textPosition(el, anchorAt.current)
        return new DOMRect(box.left + at.left - el.scrollLeft, box.top + at.top - el.scrollTop, 0, at.height)
      },
    }
  const setTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    textarea.current = el
    if (anchor.current) anchor.current.contextElement = el ?? undefined
  }, [])

  const at = caret === null || !sources ? null : referenceAt(value, caret)
  const options =
    at && sources
      ? referenceOptions(at.query, editingAt ? { ...sources, editing: editingAt(value, at.open) } : sources)
      : []
  const ac = useAutocomplete({
    count: options.length,
    // the first suggestion is the likeliest: Enter takes it
    autoHighlight: true,
    onPick: (i) => {
      const option = options[i]
      if (!option || !at) return
      const next = applyReference(value, at, option)
      pendingCaret.current = next.caret
      setCaret(next.caret)
      onValueChange(next.text)
      // a scope goes on to its names
      if (option.kind === 'scope') ac.show()
      else ac.close()
    },
  })

  useLayoutEffect(() => {
    const p = pendingCaret.current
    if (p === null || !textarea.current) return
    pendingCaret.current = null
    textarea.current.setSelectionRange(p, p)
  })

  /** Follows the caret; returns the reference it is in, if any. */
  const follow = (el: HTMLTextAreaElement) => {
    setCaret(el.selectionStart)
    return referenceAt(el.value, el.selectionStart)
  }

  return (
    <Popover open={ac.shown} onOpenChange={(o) => !o && ac.close()}>
      <PopoverAnchor virtualRef={anchor} />
      <Textarea
        spellCheck={false}
        {...props}
        ref={setTextarea}
        value={value}
        aria-autocomplete="list"
        aria-controls={ac.inputProps['aria-controls']}
        aria-activedescendant={ac.inputProps['aria-activedescendant']}
        onChange={(e) => {
          onValueChange(e.target.value)
          // typing in a reference opens the list (again); typing out of it, e.g. its `}}`, closes it. While the
          // suggestions load it is open with nothing in it, so it shows when they arrive
          const ref = follow(e.target)
          if (ref) {
            anchorAt.current = ref.open
            ac.show()
          } else ac.close()
        }}
        onSelect={(e) => {
          // the caret moved, by a click or the arrow keys: out of the reference the list is for, the list closes
          const ref = follow(e.currentTarget)
          if (!ref || ref.open !== anchorAt.current) ac.close()
        }}
        onKeyDown={(e) => {
          onKeyDown?.(e)
          // while the list is closed, the arrows and Enter are the textarea's; Cmd/Ctrl+Enter is the form's
          if (!e.defaultPrevented && ac.shown && !e.metaKey && !e.ctrlKey) ac.onKeyDown(e)
        }}
        onBlur={(e) => {
          onBlur?.(e)
          ac.close()
        }}
      />
      {/* always there, so a change of its text is announced */}
      <span role="status" className="sr-only">
        {ac.shown ? `${plural(options.length, 'reference')} suggested` : null}
      </span>
      <PopoverContent
        align="start"
        className="max-h-[min(18rem,var(--radix-popover-content-available-height))] w-80 max-w-[calc(100vw-2rem)] gap-0 overflow-y-auto p-1"
        // the textarea keeps the focus while the list is open, also when the list is clicked
        onOpenAutoFocus={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => {
          if (e.target === textarea.current) e.preventDefault()
        }}
      >
        <div id={ac.listId} role="listbox" aria-label="References">
          {options.map((o, i) => (
            // the textarea handles the keys (aria-activedescendant); optionProps adds the mouse handlers
            <div
              key={o.value}
              {...ac.optionProps(i)}
              className={cn(
                'flex cursor-default items-start gap-2.5 rounded-md px-2 py-1.5',
                i === ac.highlight && 'bg-accent',
              )}
            >
              <ReferenceOptionContent option={o} />
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
