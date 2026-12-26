import { readdirSync } from 'node:fs'
import { defineConfig } from '@playwright/test'
import { AUTH_FILE, BASE_URL } from './e2e/fixtures.ts'

/**
 * End-to-end tests against a throwaway panel (e2e/server.ts) and the local Docker daemon, in the installed Google
 * Chrome. `npm run test:e2e` builds the web app first. The specs depend on each other through projects:
 * auth → deploy → rollback → delete, deploy → palette, deploy → volumes, deploy → resources and deploy →
 * context-menus, auth → github, auth → canvas (a project of its own, only staged, removed again), auth →
 * staged-shell, auth → dialog-forms, auth → project-settings, auth → tests-coverage → domains-cards (which needs no
 * domain: tests-coverage removes its own at the end, and ui-coverage, which may run before it, the one it creates),
 * auth → lan-ip, auth → ui-coverage, auth → appearance, auth → updates (a project of its own and the fake registry's
 * answers, removed again), auth → home-parity (a domain and a project of its own, removed again), auth → terminal (a
 * project of its own with a running busybox, removed again), auth → import (a project of its own, only staged,
 * removed again), auth → dependencies (a project of its own with two running busyboxes, removed again), auth →
 * notifications (a channel to a listener in the spec, and a project of its own whose deploy fails, removed again; it
 * sets the server LAN IP for its links and puts it back) and auth → files (a project of its own with a running busybox
 * and its volume, both removed again) and auth → server-metrics (it decides what the panel reads of the server's load
 * and disks, puts the fixed numbers back and removes the notifications it caused). lan-ip
 * clears the server LAN IP while it runs and puts it back, and appearance does the same with the accent colour; with
 * one worker no other spec runs meanwhile. Every e2e/*.spec.ts needs a project of its own: the config refuses to
 * load while one has none, as Playwright would skip it without a word.
 */
const config = defineConfig({
  testDir: './e2e',
  outputDir: './test-results',
  fullyParallel: false,
  // one panel and one Docker daemon: the specs run one after the other
  workers: 1,
  // flaky tests should show up, not pass on a second try
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 5 * 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    baseURL: BASE_URL,
    channel: 'chrome',
    viewport: { width: 1600, height: 1000 },
    actionTimeout: 15_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'auth', testMatch: 'auth.spec.ts' },
    { name: 'deploy', testMatch: 'deploy.spec.ts', dependencies: ['auth'], use: { storageState: AUTH_FILE } },
    {
      name: 'rollback',
      testMatch: 'rollback.spec.ts',
      dependencies: ['deploy'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'delete',
      testMatch: 'delete.spec.ts',
      dependencies: ['rollback'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'palette',
      testMatch: 'palette.spec.ts',
      dependencies: ['deploy'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'volumes',
      testMatch: 'volumes.spec.ts',
      dependencies: ['deploy'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'resources',
      testMatch: 'resources.spec.ts',
      dependencies: ['deploy'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'context-menus',
      testMatch: 'context-menus.spec.ts',
      dependencies: ['deploy'],
      use: { storageState: AUTH_FILE },
    },
    { name: 'github', testMatch: 'github.spec.ts', dependencies: ['auth'], use: { storageState: AUTH_FILE } },
    { name: 'canvas', testMatch: 'canvas.spec.ts', dependencies: ['auth'], use: { storageState: AUTH_FILE } },
    {
      name: 'staged-shell',
      testMatch: 'staged-shell.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'dialog-forms',
      testMatch: 'dialog-forms.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'project-settings',
      testMatch: 'project-settings.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'tests-coverage',
      testMatch: 'tests-coverage.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'domains-cards',
      testMatch: 'domains-cards.spec.ts',
      dependencies: ['tests-coverage'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'lan-ip',
      testMatch: 'lan-ip-first-run.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'ui-coverage',
      testMatch: 'ui-coverage.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'appearance',
      testMatch: 'appearance.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'updates',
      testMatch: 'updates.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'home-parity',
      testMatch: 'home-parity.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'terminal',
      testMatch: 'terminal.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'import',
      testMatch: 'import.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'dependencies',
      testMatch: 'dependencies.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    {
      name: 'notifications',
      testMatch: 'notifications.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
    { name: 'files', testMatch: 'files.spec.ts', dependencies: ['auth'], use: { storageState: AUTH_FILE } },
    {
      name: 'server-metrics',
      testMatch: 'server-metrics.spec.ts',
      dependencies: ['auth'],
      use: { storageState: AUTH_FILE },
    },
  ],
  webServer: {
    command: 'node e2e/server.ts',
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
    // SIGTERM lets the panel remove its Docker objects; the global teardown has usually stopped it already
    gracefulShutdown: { signal: 'SIGTERM', timeout: 30_000 },
  },
})

const unregistered = readdirSync(new URL('./e2e', import.meta.url)).filter(
  (file) => file.endsWith('.spec.ts') && !config.projects?.some((p) => p.testMatch === file),
)
if (unregistered.length)
  throw new Error(
    `No project in playwright.config.ts runs ${unregistered.join(', ')}: add one for each spec.`,
  )

export default config
