import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { KeyRound } from 'lucide-react'
import type { ReactNode } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import { BrandTile } from '@/components/brand'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { storeSessionKey } from '@/lib/session-key'
import { errorMessage, resetRealtime, trpc } from '@/lib/trpc'

function AuthShell({
  title,
  description,
  children,
}: {
  title: string
  /** What the form cannot do without (the setup token's whereabouts); none for sign-in. */
  description?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="canvas-dots flex min-h-svh items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2 font-semibold text-lg">
          <BrandTile markClassName="size-4.5" />
          Space station
        </div>
        <Card>
          <CardHeader>
            <CardTitle>{title}</CardTitle>
            {description && <CardDescription>{description}</CardDescription>}
          </CardHeader>
          <CardContent>{children}</CardContent>
        </Card>
      </div>
    </div>
  )
}

const setupSchema = z
  .object({
    token: z.string().min(1, "Paste the token from Space station's log"),
    username: z
      .string()
      .min(2)
      .max(64)
      .regex(/^[A-Za-z0-9._@-]+$/, 'Letters, digits and . _ @ -'),
    password: z.string().min(10, 'Use at least 10 characters'),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, { path: ['confirm'], message: 'The passwords differ' })

export function SetupPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const form = useForm({
    resolver: zodResolver(setupSchema),
    defaultValues: { token: '', username: 'admin', password: '', confirm: '' },
  })
  const setup = useMutation(
    trpc.auth.setup.mutationOptions({
      onSuccess: async ({ sessionKey }) => {
        storeSessionKey(sessionKey)
        resetRealtime()
        await qc.invalidateQueries()
        // the next step is optional, so it does not hold up setup: above Projects, as above every page, the
        // layout asks for the server LAN IP while none is set (LanIpBanner)
        await navigate({ to: '/projects' })
      },
      onError: (e) => form.setError('root', { message: errorMessage(e) }),
    }),
  )
  const { errors } = form.formState
  return (
    <AuthShell
      title="Create the admin account"
      description={
        <>
          The setup token is printed in Space station's log (
          <code className="font-mono text-xs">docker logs space-station</code>).
        </>
      }
    >
      <form onSubmit={form.handleSubmit((v) => setup.mutate(v))}>
        <FieldGroup>
          <Field data-invalid={!!errors.token}>
            <FieldLabel htmlFor="token">Setup token</FieldLabel>
            <Input id="token" autoComplete="off" className="font-mono" {...form.register('token')} />
            <FieldError errors={[errors.token]} />
          </Field>
          <Field data-invalid={!!errors.username}>
            <FieldLabel htmlFor="username">Username</FieldLabel>
            <Input id="username" autoComplete="username" {...form.register('username')} />
            <FieldError errors={[errors.username]} />
          </Field>
          <Field data-invalid={!!errors.password}>
            <FieldLabel htmlFor="password">Password</FieldLabel>
            <Input id="password" type="password" autoComplete="new-password" {...form.register('password')} />
            <FieldError errors={[errors.password]} />
          </Field>
          <Field data-invalid={!!errors.confirm}>
            <FieldLabel htmlFor="confirm">Repeat password</FieldLabel>
            <Input id="confirm" type="password" autoComplete="new-password" {...form.register('confirm')} />
            <FieldError errors={[errors.confirm]} />
          </Field>
          {errors.root && <FieldError className="whitespace-pre-line">{errors.root.message}</FieldError>}
          <Button type="submit" disabled={setup.isPending}>
            {setup.isPending ? <Spinner /> : <KeyRound />}
            Create account
          </Button>
        </FieldGroup>
      </form>
    </AuthShell>
  )
}

const loginSchema = z.object({
  username: z.string().min(1, 'Required'),
  password: z.string().min(1, 'Required'),
})

export function LoginPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const search = useSearch({ strict: false }) as { redirect?: string }
  const form = useForm({ resolver: zodResolver(loginSchema), defaultValues: { username: '', password: '' } })
  const login = useMutation(
    trpc.auth.login.mutationOptions({
      onSuccess: async ({ sessionKey }) => {
        storeSessionKey(sessionKey)
        resetRealtime()
        await qc.invalidateQueries()
        // A browser that keeps no cookies or site data for this address drops the session it was just given. The app
        // would send it back here without a word, so say it instead
        const state = await qc.fetchQuery(trpc.auth.state.queryOptions())
        if (!state.user) {
          form.setError('root', {
            message:
              'This browser did not keep the sign-in. Allow cookies and site data for this address, then try again.',
          })
          return
        }
        const target =
          search.redirect?.startsWith('/') && !search.redirect.startsWith('//')
            ? search.redirect
            : '/projects'
        await navigate({ to: target })
      },
      onError: (e) => form.setError('root', { message: errorMessage(e) }),
    }),
  )
  const { errors } = form.formState
  return (
    <AuthShell title="Sign in">
      <form onSubmit={form.handleSubmit((v) => login.mutate(v))}>
        <FieldGroup>
          <Field data-invalid={!!errors.username}>
            <FieldLabel htmlFor="username">Username</FieldLabel>
            <Input id="username" autoComplete="username" autoFocus {...form.register('username')} />
            <FieldError errors={[errors.username]} />
          </Field>
          <Field data-invalid={!!errors.password}>
            <FieldLabel htmlFor="password">Password</FieldLabel>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              {...form.register('password')}
            />
            <FieldError errors={[errors.password]} />
          </Field>
          {errors.root && <FieldError>{errors.root.message}</FieldError>}
          <Button type="submit" disabled={login.isPending}>
            {login.isPending && <Spinner />}
            Sign in
          </Button>
        </FieldGroup>
      </form>
    </AuthShell>
  )
}
