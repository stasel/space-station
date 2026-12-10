import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { applyTheme } from '@/lib/theme'
import { trpc } from '@/lib/trpc'

/**
 * Follows the server's accent colour: auth.state carries it (also on the sign-in page), and the live updates
 * refetch it after a change in another tab. Renders nothing.
 */
export function ThemeSync() {
  const theme = useQuery({ ...trpc.auth.state.queryOptions(), staleTime: 5_000, select: (s) => s.theme })
  useEffect(() => {
    if (theme.data) applyTheme(theme.data)
  }, [theme.data])
  return null
}
