import '@/styles.css'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { applyCachedTheme } from '@/lib/theme'
import { handleSignedOut, queryClient, resetRealtime, trpc } from '@/lib/trpc'
import { createAppRouter } from '@/router'

const router = createAppRouter(queryClient)

// A query, a mutation or the live updates found the session gone: sign in again, then come back here. Several
// requests usually fail at once; the first one redirects. On the sign-in pages, UNAUTHORIZED is a wrong password.
let redirecting = false
handleSignedOut(() => {
  const { pathname, href } = router.latestLocation
  if (redirecting || pathname === '/login' || pathname === '/setup') return
  redirecting = true
  resetRealtime()
  // the server's answer: the sign-in page then shows instead of sending the user straight back
  queryClient.setQueryData(trpc.auth.state.queryKey(), (s) => (s ? { ...s, user: null } : s))
  void router.navigate({ to: '/login', search: { redirect: href } }).finally(() => {
    redirecting = false
  })
})

applyCachedTheme()

const root = document.getElementById('root')
if (!root) throw new Error('#root is missing')

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={300}>
        <RouterProvider router={router} />
        {/* above the staged changes bar (features/staged-changes.tsx), which floats at the bottom of a project page and
            reaches this corner in a narrow window: a toast there would cover Review & deploy. On a phone the bar's
            text can take two lines */}
        <Toaster position="bottom-right" offset={{ bottom: 88 }} mobileOffset={{ bottom: 108 }} />
      </TooltipProvider>
    </QueryClientProvider>
  </StrictMode>,
)
