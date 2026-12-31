import { useEffect, useReducer } from 'react'

/** Renders the component again every minute, so "just now" does not stand there for hours. */
export function useEveryMinute(): void {
  const [, tick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const timer = setInterval(tick, 60_000)
    return () => clearInterval(timer)
  }, [])
}
