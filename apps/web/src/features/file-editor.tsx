/**
 * The text editor of the Files page: CodeMirror 6 with line numbers, an undo history, find and replace (Ctrl/Cmd+F)
 * and syntax colours for the formats config files come in (lib/files.ts fileLanguage). In a chunk of its own, loaded
 * when the first file opens (pages/volume-files.tsx), as xterm.js is for the terminal.
 *
 * The page owns the text: the editor starts from `text`, reports every change, and takes another text through its
 * handle. A text that replaces what the user has typed (Discard, a version of the history, the server's newer copy
 * loaded on request) is one step of the undo history, so Ctrl/Cmd+Z brings the edits back; the server's newer copy
 * of a file without edits starts the history afresh.
 *
 * Tab indents, as in any code editor, so Escape and then Tab leave the editor (CodeMirror's tab-focus mode), which
 * its description tells a screen reader. Lines end in a line feed only: the page converts (splitLineEndings), and a
 * lone carriage return stays the character it is rather than become a line break the file does not have.
 */
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory,
  simplifySelection,
  temporarilySetTabFocusMode,
} from '@codemirror/commands'
import { json } from '@codemirror/lang-json'
import { yaml } from '@codemirror/lang-yaml'
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language'
import { nginx } from '@codemirror/legacy-modes/mode/nginx'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { xml } from '@codemirror/legacy-modes/mode/xml'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { type Ref, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import type { FileLanguage } from '@/lib/files'
// the app's monospace font as a script names it (the style sheet's --font-mono is Tailwind's, not a variable to read)
import { TERMINAL_FONT as MONO } from '@/lib/terminal'
import { cn } from '@/lib/utils'

export interface FileEditorHandle {
  /**
   * Puts another text in the editor. `undoable`: as an edit the user can undo; otherwise the editor starts over from
   * it, with an empty undo history.
   */
  setText: (text: string, opts?: { undoable?: boolean }) => void
  focus: () => void
}

const LANGUAGE: Record<FileLanguage, () => Extension> = {
  yaml,
  json,
  toml: () => StreamLanguage.define(toml),
  properties: () => StreamLanguage.define(properties),
  nginx: () => StreamLanguage.define(nginx),
  shell: () => StreamLanguage.define(shell),
  xml: () => StreamLanguage.define(xml),
}

/**
 * The panel is dark only. Colours of their own, like the terminal's: light enough to read on the page's near black,
 * and apart from the accent colour, which the cursor and the selection take.
 */
const COLOURS = HighlightStyle.define([
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.meta],
    color: 'var(--muted-foreground)',
    fontStyle: 'italic',
  },
  { tag: [t.propertyName, t.attributeName, t.tagName, t.heading], color: 'oklch(0.8 0.1 235)' },
  { tag: [t.string, t.special(t.string), t.attributeValue, t.regexp], color: 'oklch(0.82 0.12 150)' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.literal], color: 'oklch(0.82 0.12 70)' },
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.definitionKeyword], color: 'oklch(0.78 0.13 305)' },
  { tag: [t.variableName, t.typeName, t.className, t.labelName, t.namespace], color: 'oklch(0.84 0.1 195)' },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: 'oklch(0.75 0 0)' },
  { tag: t.invalid, color: 'var(--destructive)' },
])

const tint = (colour: string, share: number) => `color-mix(in oklch, var(${colour}) ${share}%, transparent)`

const THEME = EditorView.theme(
  {
    '&': { height: '100%', fontSize: '13px', color: 'var(--foreground)', backgroundColor: 'transparent' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: MONO, lineHeight: '1.55', overflow: 'auto' },
    '.cm-content': { caretColor: 'var(--primary)', padding: '8px 0' },
    '.cm-line': { padding: '0 12px 0 6px' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '2px' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
      backgroundColor: tint('--primary', 28),
    },
    '.cm-gutters': {
      backgroundColor: 'var(--background)',
      color: tint('--muted-foreground', 70),
      borderRight: '1px solid var(--border)',
    },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 12px', minWidth: '2.5rem' },
    '.cm-activeLine': { backgroundColor: 'oklch(1 0 0 / 4%)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--foreground)' },
    '.cm-selectionMatch': { backgroundColor: 'oklch(1 0 0 / 12%)' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
      backgroundColor: 'oklch(1 0 0 / 14%)',
      outline: '1px solid oklch(1 0 0 / 22%)',
    },
    '.cm-searchMatch': { backgroundColor: tint('--warning', 28), borderRadius: '2px' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: tint('--warning', 55) },
    '.cm-specialChar': { color: 'var(--destructive)' },
    // find and replace, above the text: the fields and buttons of the rest of the app, as far as its own markup goes
    '.cm-panels': { backgroundColor: 'var(--card)', color: 'var(--foreground)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
    '.cm-panel.cm-search': { padding: '6px 34px 6px 12px', fontSize: '12px' },
    '.cm-panel.cm-search label': { color: 'var(--muted-foreground)', fontSize: '12px' },
    '.cm-panel.cm-search input[type=checkbox]': { accentColor: 'var(--primary)', verticalAlign: '-2px' },
    '.cm-textfield': {
      backgroundColor: 'transparent',
      color: 'var(--foreground)',
      border: '1px solid var(--input)',
      borderRadius: '6px',
      padding: '3px 8px',
      fontSize: '12px',
      width: '11rem',
      outline: 'none',
    },
    '.cm-textfield:focus-visible': {
      borderColor: 'var(--ring)',
      boxShadow: `0 0 0 3px ${tint('--ring', 35)}`,
    },
    '.cm-button': {
      backgroundImage: 'none',
      backgroundColor: 'var(--secondary)',
      color: 'var(--secondary-foreground)',
      border: '1px solid var(--border)',
      borderRadius: '6px',
      padding: '3px 8px',
      fontSize: '12px',
    },
    '.cm-button:hover': { backgroundColor: 'var(--accent)' },
    '.cm-button:focus-visible, .cm-panel.cm-search [name=close]:focus-visible': {
      outline: 'none',
      boxShadow: `0 0 0 3px ${tint('--ring', 35)}`,
    },
    '.cm-panel.cm-search [name=close]': {
      top: '6px',
      right: '8px',
      width: '22px',
      height: '22px',
      borderRadius: '6px',
      color: 'var(--muted-foreground)',
      fontSize: '16px',
      lineHeight: '1',
      cursor: 'pointer',
    },
    '.cm-panel.cm-search [name=close]:hover': {
      backgroundColor: 'var(--accent)',
      color: 'var(--foreground)',
    },
  },
  { dark: true },
)

/** The search panel's words, in the app's own case. */
const PHRASES = {
  next: 'Next',
  previous: 'Previous',
  all: 'All',
  'match case': 'Match case',
  regexp: 'Regular expression',
  'by word': 'Whole word',
  replace: 'Replace',
  'replace all': 'Replace all',
  close: 'Close',
}

const indenting = (unit: string): Extension => [
  indentUnit.of(unit),
  EditorState.tabSize.of(unit === '\t' ? 4 : unit.length),
]

export default function FileEditor({
  ref,
  text,
  language,
  indent,
  wrap,
  label,
  autoFocus,
  onChange,
  className,
}: {
  ref?: Ref<FileEditorHandle>
  /** The text the editor starts with; later ones come through the handle. */
  text: string
  language: FileLanguage | null
  /** What a Tab indents with: a tab, or spaces. */
  indent: string
  /** Long lines wrap (a phone) instead of scrolling sideways. */
  wrap: boolean
  /** The editor's name for a screen reader. */
  label: string
  /** It takes the focus as it opens: the user opened the file to type in it. */
  autoFocus?: boolean
  onChange: (text: string) => void
  className?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const hintId = useId()
  const changed = useRef(onChange)
  useEffect(() => {
    changed.current = onChange
  }, [onChange])
  // what can change while a file is open, each in a compartment of its own
  const parts = useRef({ language: new Compartment(), indent: new Compartment(), wrap: new Compartment() })
  const now = useRef({ language, indent, wrap, label })
  useEffect(() => {
    now.current = { language, indent, wrap, label }
  })
  const stateOf = useRef((doc: string): EditorState => {
    const o = now.current
    return EditorState.create({
      doc,
      extensions: [
        EditorState.lineSeparator.of('\n'),
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true }),
        syntaxHighlighting(COLOURS),
        THEME,
        EditorState.phrases.of(PHRASES),
        EditorView.contentAttributes.of({
          'aria-label': o.label,
          'aria-describedby': hintId,
          spellcheck: 'false',
          autocapitalize: 'off',
          autocorrect: 'off',
        }),
        keymap.of([
          ...searchKeymap,
          // Escape, then Tab: out of the editor. It still does what Escape did (back to one cursor)
          {
            key: 'Escape',
            run: (v) => {
              simplifySelection(v)
              return temporarilySetTabFocusMode(v)
            },
          },
          indentWithTab,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) changed.current(u.state.doc.toString())
        }),
        parts.current.language.of(o.language ? LANGUAGE[o.language]() : []),
        parts.current.indent.of(indenting(o.indent)),
        parts.current.wrap.of(o.wrap ? EditorView.lineWrapping : []),
      ],
    })
  })

  // One CodeMirror for the file's life (the page mounts an editor per file). Before the handle below is given out,
  // so the page's first call finds it
  // biome-ignore lint/correctness/useExhaustiveDependencies: it starts from the first text; later ones come through the handle
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const v = new EditorView({ parent: el, state: stateOf.current(text) })
    view.current = v
    if (autoFocus) v.focus()
    // it measures the font as it opens: once the bundled one is in, it measures again
    let gone = false
    void document.fonts
      .load(`13px ${MONO}`)
      .catch(() => [])
      .then(() => {
        if (!gone) v.requestMeasure()
      })
    return () => {
      gone = true
      view.current = null
      v.destroy()
    }
  }, [])

  useEffect(() => {
    view.current?.dispatch({
      effects: parts.current.language.reconfigure(language ? LANGUAGE[language]() : []),
    })
  }, [language])
  useEffect(() => {
    view.current?.dispatch({ effects: parts.current.indent.reconfigure(indenting(indent)) })
  }, [indent])
  useEffect(() => {
    view.current?.dispatch({ effects: parts.current.wrap.reconfigure(wrap ? EditorView.lineWrapping : []) })
  }, [wrap])

  useImperativeHandle(
    ref,
    () => ({
      setText(next, { undoable = false } = {}) {
        const v = view.current
        if (!v || v.state.doc.toString() === next) return
        if (!undoable) {
          v.setState(stateOf.current(next))
          changed.current(next)
          return
        }
        v.dispatch({
          changes: { from: 0, to: v.state.doc.length, insert: next },
          selection: { anchor: Math.min(v.state.selection.main.head, next.length) },
          scrollIntoView: true,
          // a step of its own: right after typing it would join the last typed one, and an undo take both
          annotations: isolateHistory.of('full'),
        })
      },
      focus: () => view.current?.focus(),
    }),
    [],
  )

  return (
    <>
      <div ref={box} className={cn('min-h-0 overflow-hidden', className)} />
      <span id={hintId} className="sr-only">
        Tab indents. To leave the editor, press Escape and then Tab.
      </span>
    </>
  )
}
