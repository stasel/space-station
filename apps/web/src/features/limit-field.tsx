import { useEffect, useRef, useState } from 'react'
import { InfoTip, plainTip } from '@/components/common'
import { NumberInput } from '@/components/number-input'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Label } from '@/components/ui/label'
import { Slider } from '@/components/ui/slider'
import { useLeftField } from '@/hooks/use-left-field'
import { type LimitScale, sliderPosition, sliderValue } from '@/lib/limits'
import { cn } from '@/lib/utils'

/**
 * One resource limit of a service (CPUs, memory, memory reservation): a slider over the server's range, a number field
 * kept in step with it, and "No limit" (null in the spec). The slider moves from stop to stop (lib/limits.ts); the
 * number field takes any value Docker accepts, which the slider then shows at its nearest stop. An empty number field
 * is no limit too, as it always was, so clearing it to type another value never locks it.
 *
 * With no limit the slider is dimmed at its far end, the server's whole amount, which is what the container may use.
 * `value` is NaN while the number field holds text that is no number: the slider waits for a number. `error` marks
 * the field invalid (the section cannot stage it); `warning` only says something. `settledError` is an error of a
 * value most values pass through as they are typed (under a minimum: 512 starts with 5), said only once a value typed
 * in the number field is left (useLeftField), and not while one is typed again, so the line under the field does not
 * come and go, and get announced, at the first key; coming back to the field without typing, a screen reader still
 * hears it. The section holds it back from Stage at once all the same. `info`, an explanation that helps only
 * sometimes, is behind an info button beside the label, and is the number field's description too (as LabelInfo
 * does; the label keeps its own id, which names the field group).
 */
export function LimitField({
  id,
  label,
  inputLabel,
  unit,
  scale,
  format,
  value,
  onChange,
  integer = true,
  startAt,
  info,
  error,
  settledError,
  warning,
  className,
}: {
  /** The number field's id; the other parts' ids start with it. */
  id: string
  label: string
  /** The number field's accessible name, with the unit: "Memory limit (MB)". */
  inputLabel: string
  /** Shown after the number field. */
  unit: string
  scale: LimitScale
  format: (v: number) => string
  value: number | null
  onChange: (v: number | null) => void
  integer?: boolean
  /** The value "No limit" turned off starts at, unless the field had another one before. */
  startAt: number
  /** Behind an info button beside the label. Code goes in backticks (InfoTip). */
  info?: string
  error?: string | null
  settledError?: string | null
  warning?: string | null
  className?: string
}) {
  const numeric = value !== null && Number.isFinite(value)
  // what the field held last, for "No limit" turned off again
  const last = useRef<number | null>(numeric ? value : null)
  useEffect(() => {
    if (value !== null && Number.isFinite(value)) last.current = value
  }, [value])
  const stops = scale.stops.length
  // no limit rests at the far end, as the container may use all the server has; text that is no number at the start
  const position = numeric ? sliderPosition(scale, value) : value === null ? stops - 1 : 0
  // nothing to slide: no limit, text that is no number, or a server smaller than the first stop
  const off = !numeric || stops < 2
  // a value typed in the number field and not left yet; the slider and "No limit" set values that are settled
  const [typing, setTyping] = useState(false)
  const typed = useLeftField()
  const problem = error || (!typing || typed.left ? settledError : null) || null
  const describedBy =
    [info && `${id}-hint`, (problem || warning) && `${id}-problem`].filter(Boolean).join(' ') || undefined
  return (
    <Field data-invalid={!!problem} aria-labelledby={`${id}-label`} className={cn('gap-2', className)}>
      <div className="flex items-center justify-between gap-3">
        {/* the info button beside the label, not in it: the label names the group and the field */}
        <div className="flex items-center gap-1">
          <FieldLabel id={`${id}-label`} htmlFor={id}>
            {label}
          </FieldLabel>
          {info && <InfoTip label={`About ${label}`} text={info} />}
        </div>
        <div className="flex items-center gap-2">
          <Checkbox
            id={`${id}-none`}
            checked={value === null}
            onCheckedChange={(on) => onChange(on === true ? null : (last.current ?? startAt))}
          />
          <Label htmlFor={`${id}-none`} className="font-normal">
            No limit
          </Label>
        </div>
      </div>
      <div className="flex items-start gap-4">
        <div className="flex-1 pt-2.5">
          <Slider
            min={0}
            // a server smaller than the first stop has one: nothing to slide, and Radix needs max above min
            max={Math.max(1, stops - 1)}
            step={1}
            value={[position]}
            disabled={off}
            onValueChange={([p]) => {
              if (p !== undefined) onChange(sliderValue(scale, p))
            }}
            // Radix marks only the root disabled for assistive technology, and the root has no role: the thumb is
            // the slider, so it says so too
            thumbProps={{
              'aria-label': label,
              'aria-valuetext': numeric ? format(value) : value === null ? 'No limit' : undefined,
              'aria-disabled': off || undefined,
            }}
          />
          <div aria-hidden className="mt-1.5 flex justify-between text-muted-foreground text-xs">
            <span>{format(scale.stops[0] ?? 0)}</span>
            <span>{format(scale.stops[stops - 1] ?? 0)}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <NumberInput
            id={id}
            className="h-8 w-24"
            integer={integer}
            placeholder="No limit"
            aria-label={inputLabel}
            aria-describedby={describedBy}
            aria-invalid={!!problem}
            value={value}
            onValueChange={(v) => {
              setTyping(true)
              typed.reset()
              onChange(v)
            }}
            onBlur={typed.onBlur}
          />
          <span className="w-9 text-muted-foreground text-sm">{unit}</span>
        </div>
      </div>
      {info && (
        // Field gives every sr-only child its text's width, and a tab that scrolls would scroll sideways for it
        <span id={`${id}-hint`} className="sr-only w-px!">
          {plainTip(info)}
        </span>
      )}
      {problem ? (
        <FieldError id={`${id}-problem`}>{problem}</FieldError>
      ) : (
        warning && (
          <FieldDescription id={`${id}-problem`} className="text-warning">
            {warning}
          </FieldDescription>
        )
      )}
    </Field>
  )
}
