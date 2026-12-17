/**
 * The volume field of a mount: pick one of the server's volumes (volumes.list, any project's, with who uses it, its
 * state and its size) or type a name and choose "Create volume <name>". The name is only text until a deploy creates
 * the volume, as before. The field stays a text field (AutocompleteInput rather than the button of
 * components/combobox.tsx): a name is typed as often as it is picked, the image's default names are edited in place,
 * and the focus never leaves the field. lib/volume-picker.ts decides what is offered.
 */
import { hasReferences, SLUG_HINT } from '@space-station/shared'
import { HardDrive, Plus } from 'lucide-react'
import { useState } from 'react'
import type { AutocompleteOption } from '@/components/autocomplete-input'
import { TonePill } from '@/components/status'
import { ReferenceInput } from '@/features/variable-suggest'
import type { ReferenceSources } from '@/lib/variable-suggest'
import {
  lowerVolumeName,
  type PickerContext,
  type PickerVolume,
  type VolumeChoice,
  volumeChoices,
} from '@/lib/volume-picker'
import { VOLUME_STATE, type VolumeSize } from '@/lib/volumes'

function ChoiceContent({ choice }: { choice: VolumeChoice }) {
  if (choice.kind === 'create')
    return (
      <>
        <Plus className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 text-sm">
          Create volume <span className="font-mono">{choice.volume}</span>
        </span>
      </>
    )
  const state = VOLUME_STATE[choice.state]
  return (
    <>
      <HardDrive className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate font-mono text-sm">{choice.volume}</span>
          {choice.state !== 'ready' && <TonePill tone={state.tone}>{state.label}</TonePill>}
          {choice.size && (
            <span className="ml-auto shrink-0 text-muted-foreground text-xs tabular-nums">{choice.size}</span>
          )}
        </span>
        {/* only who else mounts it: a volume of no other service needs no line */}
        {choice.users.length > 0 && (
          <span className="block truncate text-muted-foreground text-xs">
            used by {choice.users.join(', ')}
          </span>
        )}
      </span>
    </>
  )
}

export function VolumePicker({
  id,
  value,
  onValueChange,
  volumes,
  sizes,
  ctx,
  loading,
  loadError,
  invalid,
  describedBy,
  className,
  onListOpen,
  references = null,
}: {
  id: string
  value: string
  onValueChange: (value: string) => void
  /** volumes.list; undefined while it loads or when it failed. */
  volumes: readonly PickerVolume[] | undefined
  sizes?: Readonly<Record<string, VolumeSize>>
  ctx: PickerContext
  loading?: boolean
  /** Why volumes.list failed, if it did. */
  loadError?: string | null
  invalid?: boolean
  /** The ids of the lines under the row that describe the field. */
  describedBy?: string
  className?: string
  /** The list opened: e.g. to measure the volumes' sizes only once they are wanted. */
  onListOpen?: () => void
  /** What a `${{…}}` reference in the name can name; null: none is suggested. */
  references?: ReferenceSources | null
}) {
  // every volume is offered right after the field takes the focus; typing narrows them
  const [filter, setFilter] = useState(false)
  // nothing while the server's volumes load or failed to: a name could be one of them, so "Create volume" would be
  // a guess, and the loading or error line shows only in place of choices
  const choices = volumeChoices({ text: value, volumes, sizes, ctx, filter })
  const options: AutocompleteOption[] = choices.map((c) => ({
    value: c.volume,
    content: <ChoiceContent choice={c} />,
  }))
  // a name with references is the one it resolves to, said under the row: no volume is new or picked by it
  const templated = hasReferences(value)
  const empty = loading
    ? 'Loading volumes…'
    : invalid
      ? `Not a volume name: ${SLUG_HINT}`
      : templated
        ? null
        : loadError
          ? `The server's volumes could not be loaded: ${loadError}`
          : value
            ? null
            : 'No volumes yet: type a name for a new one'
  return (
    <ReferenceInput
      id={id}
      className={className}
      references={references}
      value={value}
      onValueChange={(v) => {
        setFilter(true)
        onValueChange(lowerVolumeName(v.trim()))
      }}
      options={options}
      onPick={onValueChange}
      listLabel="Volumes on this server"
      // a name, its state and size, and who uses it: wider than the field in the editor's narrow column
      listClassName="min-w-80"
      openOnFocus
      empty={empty}
      loading={loading}
      onOpenChange={(open) => {
        if (open) onListOpen?.()
      }}
      inputProps={{
        className: 'font-mono',
        placeholder: 'data',
        'aria-label': 'Volume name',
        'aria-invalid': invalid,
        'aria-describedby': describedBy,
        onFocus: () => setFilter(false),
      }}
    />
  )
}
