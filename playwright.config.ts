import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

// End-to-end tests: the real app (dev server) with real Neovim in Chromium.
//   npm test              fast suite, no network beyond the dev server (tests/basic)
//   npm run test:lazyvim  LazyVim/starter: downloads ~30 plugins from GitHub (tests/lazyvim)
//   npm run test:configs  other popular configs (kickstart.nvim…), each downloaded from GitHub (tests/configs)
// GITHUB_TOKEN (optional; the dev server's refs Worker covers GitHub's 60 requests/hour limit): in the environment,
// or in .env.local (git-ignored; see CONTRIBUTING.md). A variable already set in the environment wins.
if (existsSync('.env.local')) process.loadEnvFile('.env.local');
export default defineConfig({
  testDir: 'tests',
  // Each test boots Neovim in its own browser context; a few at once is fine, more starves the wasm.
  workers: 2,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'test-results/html' }]],
  outputDir: 'test-results/artifacts',
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    viewport: { width: 1280, height: 800 },
    // / opens the editor, not the about page (src/about/start-page.ts): as if "Always start the editor" were
    // ticked. tests/basic/about.spec.ts starts without it.
    storageState: {
      cookies: [],
      origins: [{ origin: 'http://localhost:5173', localStorage: [{ name: 'vimonline.startPage', value: 'editor' }] }],
    },
  },
  projects: [
    {
      name: 'basic',
      testDir: 'tests/basic',
      timeout: 60_000,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
    {
      name: 'lazyvim',
      testDir: 'tests/lazyvim',
      timeout: 120_000,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
    {
      name: 'configs',
      testDir: 'tests/configs',
      timeout: 120_000,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
