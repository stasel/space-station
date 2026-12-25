import { router } from './init.ts'
import { authRouter } from './routers/auth.ts'
import { changesRouter } from './routers/changes.ts'
import { deploymentsRouter } from './routers/deployments.ts'
import { domainsRouter } from './routers/domains.ts'
import { eventsRouter } from './routers/events.ts'
import { filesRouter } from './routers/files.ts'
import { githubRouter } from './routers/github.ts'
import { hostFoldersRouter } from './routers/host-folders.ts'
import { importsRouter } from './routers/imports.ts'
import { inboxRouter } from './routers/inbox.ts'
import { imagesRouter, networksRouter, volumesRouter } from './routers/infra.ts'
import { metricsRouter } from './routers/metrics.ts'
import { notificationsRouter } from './routers/notifications.ts'
import { portsRouter } from './routers/ports.ts'
import { projectsRouter } from './routers/projects.ts'
import { servicesRouter } from './routers/services.ts'
import { settingsRouter } from './routers/settings.ts'
import { systemRouter } from './routers/system.ts'
import { updatesRouter } from './routers/updates.ts'
import { variablesRouter } from './routers/variables.ts'

export const appRouter = router({
  auth: authRouter,
  changes: changesRouter,
  deployments: deploymentsRouter,
  domains: domainsRouter,
  events: eventsRouter,
  files: filesRouter,
  github: githubRouter,
  hostFolders: hostFoldersRouter,
  images: imagesRouter,
  imports: importsRouter,
  metrics: metricsRouter,
  networks: networksRouter,
  notifications: notificationsRouter,
  inbox: inboxRouter,
  ports: portsRouter,
  projects: projectsRouter,
  services: servicesRouter,
  settings: settingsRouter,
  system: systemRouter,
  updates: updatesRouter,
  variables: variablesRouter,
  volumes: volumesRouter,
})

export type AppRouter = typeof appRouter
