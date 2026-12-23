import { useRef } from 'react'

/**
 * A React key per row of a list editor that stays with it when a row above is removed (`removeKey`, with the change),
 * so that what a row remembers (text in a number field that is no number, a field left empty, the last answer about
 * a folder) does not pass to the row that takes its place. Rows replaced from outside (Reset) get the keys of their
 * positions.
 */
export function useRowKeys(length: number): { keys: readonly number[]; removeKey: (index: number) => void } {
  const keys = useRef<number[]>([])
  const last = useRef(0)
  while (keys.current.length < length) keys.current.push(++last.current)
  keys.current.length = length
  return {
    keys: keys.current,
    removeKey: (index) => {
      keys.current.splice(index, 1)
    },
  }
}
