// Helpers for driving the real app: Neovim over RPC (`window.editor`, see AGENTS.md) for state, and
// Playwright's keyboard for input, so keys go through the same path a user's do (src/editor.ts).
import { expect, type Page } from '@playwright/test';

interface TestWindow {
  editor?: {
    nvim: { request<T>(method: string, args?: unknown[]): Promise<T> };
    renderer: { snapshot(): { lines: [string, number, number][][] } };
    focus(): void;
  };
}

/** Errors the page itself reported (uncaught exceptions, console.error). */
export function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
  });
  return errors;
}

/**
 * Run Lua in Neovim and return its result. Rejects after `timeoutMs` instead of hanging when Neovim
 * is busy (a plugin install, a "Press ENTER" prompt…), so polling callers can try again.
 */
export async function lua<T = unknown>(page: Page, code: string, args: unknown[] = [], timeoutMs = 5000): Promise<T> {
  return page.evaluate(
    ([code, args, timeoutMs]) => {
      const editor = (window as TestWindow).editor;
      if (!editor) throw new Error('editor not started yet');
      return Promise.race([
        editor.nvim.request('nvim_exec_lua', [code, args]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Neovim did not answer')), timeoutMs)),
      ]);
    },
    [code, args, timeoutMs] as const,
  ) as Promise<T>;
}

/** Like `lua`, but undefined instead of an error (for polling). */
export async function tryLua<T = unknown>(page: Page, code: string, args: unknown[] = [], timeoutMs = 2000): Promise<T | undefined> {
  try {
    return await lua<T>(page, code, args, timeoutMs);
  } catch {
    return undefined;
  }
}

/** Open the app and wait until Neovim has finished starting (VimEnter) and answers requests. */
export async function openEditor(page: Page, path = '/', timeout = 45_000): Promise<void> {
  await page.goto(path);
  await waitForNeovim(page, timeout);
}

export async function waitForNeovim(page: Page, timeout = 45_000): Promise<void> {
  await expect
    .poll(() => tryLua<number>(page, 'return vim.v.vim_did_enter'), { timeout, intervals: [250, 500, 1000] })
    .toBe(1);
  await page.evaluate(() => (window as TestWindow).editor!.focus());
}

/** The screen as text, one string per row (from the renderer's grid, i.e. what's drawn). */
export async function screenText(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    (window as TestWindow).editor!.renderer.snapshot().lines.map((cells) =>
      cells.map(([text, , n]) => text.repeat(n)).join(''),
    ),
  );
}

export async function screenContains(page: Page, text: string | RegExp, timeout = 10_000): Promise<void> {
  await expect
    .poll(async () => (await screenText(page)).join('\n'), { timeout })
    .toMatch(typeof text === 'string' ? new RegExp(escapeRegExp(text)) : text);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Type keys through the page's keyboard. `keys` is a list of Playwright key names/chords
 * (`Escape`, `Control+o`) or, for anything not a known key name, literal text to type.
 */
export async function keys(page: Page, ...seq: string[]): Promise<void> {
  for (const k of seq) {
    if (isKeyName(k)) await page.keyboard.press(k);
    else await page.keyboard.type(k);
  }
}

const NAMED = new Set([
  'Escape', 'Enter', 'Tab', 'Backspace', 'Delete', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
]);
function isKeyName(k: string): boolean {
  return NAMED.has(k) || /^(Control|Shift|Alt|Meta)\+./.test(k) || /^F\d+$/.test(k);
}

/** Run an Ex command by typing it (`:` … Enter), as a user would. */
export async function ex(page: Page, command: string): Promise<void> {
  await keys(page, ':', command, 'Enter');
}

/** Wait until Neovim has handled everything typed so far and is waiting for input in normal mode. */
export async function idleNormal(page: Page, timeout = 10_000): Promise<void> {
  await expect
    .poll(() => tryLua<string>(page, 'local m = vim.api.nvim_get_mode() return m.blocking and "blocking" or m.mode'), {
      timeout,
    })
    .toBe('n');
}

export async function bufferLines(page: Page): Promise<string[]> {
  return lua<string[]>(page, 'return vim.api.nvim_buf_get_lines(0, 0, -1, false)');
}

/** Lines of Neovim's message history that look like errors. */
export async function errorMessages(page: Page): Promise<string[]> {
  const out = await lua<string>(page, "return vim.api.nvim_exec2('messages', { output = true }).output");
  return out
    .split('\n')
    .filter((l) => /\bE\d+:|^Error|stack traceback|attempt to (call|index)|\.lua:\d+:/.test(l));
}
