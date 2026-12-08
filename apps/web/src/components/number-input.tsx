import { type ComponentProps, useEffect, useRef, useState } from 'react'
import { Input } from '@/components/ui/input'

/**
 * A text field for numbers that keeps what the user types (an empty field, "1.", "0") and reports a parsed number,
 * or null when the field is empty. Invalid text is reported as NaN so forms can flag it. A NaN value (invalid text,
 * or an empty field the form requires) is highlighted.
 */
export function NumberInput({
  value,
  onValueChange,
  integer = true,
  ...props
}: Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'type'> & {
  value: number | null
  onValueChange: (v: number | null) => void
  integer?: boolean
}) {
  const [text, setText] = useState(show(value))
  // what the field last reported, or was last set to: the form echoing it back must not overwrite the typed text
  const reported = useRef(value)
  useEffect(() => {
    // Object.is: NaN (invalid text) must equal NaN, or the field would be cleared while typing
    if (Object.is(value, reported.current)) return
    reported.current = value
    setText(show(value))
  }, [value])
  return (
    <Input
      inputMode={integer ? 'numeric' : 'decimal'}
      autoComplete="off"
      {...props}
      value={text}
      aria-invalid={
        Number.isNaN(parse(text, integer)) || (value !== null && Number.isNaN(value)) || props['aria-invalid']
      }
      onChange={(e) => {
        const v = parse(e.target.value, integer)
        reported.current = v
        setText(e.target.value)
        onValueChange(v)
      }}
    />
  )
}

function show(value: number | null): string {
  return value === null || Number.isNaN(value) ? '' : String(value)
}

function parse(text: string, integer: boolean): number | null {
  const t = text.trim()
  if (t === '') return null
  const n = Number(t)
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) return Number.NaN
  return n
}
