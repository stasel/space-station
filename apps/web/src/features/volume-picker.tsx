/**
 * The volume field of a mount: pick one of the server's volumes (volumes.list, any project's, with who uses it, its
 * state and its size) or type a name and choose "Create volume <name>". The name is only text until a deploy creates
 * the volume, as before. The field stays a text field (AutocompleteInput rather than the button of
 * components/combobox.tsx): a name is typed as often as it is picked, the image's default names are edited in place,
 * and the focus never leaves the field. lib/volume-picker.ts decides what is offered.
 */
import { SLUG_HINT } from '@space-station/shared'
import { HardDrive, Plus } from 'lucide-react'
import { useState } from 'react'
import { AutocompleteInput, type AutocompleteOption } from '@/components/autocomplete-input'
import { TonePill } from '@/components/status'
import { type PickerContext, type PickerVolume, type VolumeChoice, volumeChoices } from '@/lib/volume-picker'
import { VOLUME_STATE, type VolumeSize } from '@/lib/volumes'

function ChoiceContent({ choice }: { choice: VolumeChoice }) {
  if (choice.kind === 'create')
    return (
      <>
        <Plus className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          <span className="block text-sm">
            Create volume <span className="font-mono">{choice.volume}</span>
          </span>
          <span className="block text-muted-foreground text-xs">
            A new folder, volumes/{choice.volume}, created on deploy
          </span>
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
        <span className="block truncate text-muted-foreground text-xs">
          {choice.users.length ? `used by ${choice.users.join(', ')}` : 'not used by another service'}
        </span>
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
  const empty = loading
    ? "Loading the server's volumes…"
    : invalid
      ? `Not a volume name: ${SLUG_HINT}`
      : loadError
        ? `The server's volumes could not be loaded: ${loadError}`
        : value
          ? null
          : 'No volumes yet: type a name for a new one'
  return (
    <AutocompleteInput
      id={id}
      className={className}
      value={value}
      onValueChange={(v) => {
        setFilter(true)
        onValueChange(v.trim().toLowerCase())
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
