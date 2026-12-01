// HTTP for Neovim: net.lua's vim.net.request (and with it `:edit https://…`, `:read`, `:source`)
// asks the page, which downloads with fetch(). Neovim's own vim.net.request runs curl, and there
// are no programs in the browser. Only sites that allow it (CORS) can be read from a web page.
//
// The body is written into Neovim's filesystem at the path Lua gives (chunked, so a big file stays
// under the RPC message limit); only the status and headers come back as the answer.

import type { NvimClient } from '../nvim/client';
import { writeIntoNvim } from './inject';

const TIMEOUT_MS = 30_000;

interface FetchRequest {
  method: string;
  url: string;
  headers?: Record<string, string | string[]>;
  body?: string | Uint8Array;
  /** Where to put the response body in Neovim's filesystem. */
  outpath: string;
}

interface FetchResult {
  status: number;
  headers: Record<string, string>;
  /** Set when there is no usable response: a network error, a refused CORS request, HTTP >= 400. */
  err?: string;
}

/**
 * A github.com page for a file (…/blob/<ref>/<path>) can't be fetched from a web page (no CORS);
 * its raw copy can.
 */
export function fetchableUrl(url: string): string {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/.exec(url);
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3].replace(/[?#].*$/, '')}` : url;
}

async function download(nvim: NvimClient, req: FetchRequest): Promise<FetchResult> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  const hasBody = req.body !== undefined && ['POST', 'PUT', 'PATCH'].includes(req.method);
  let res: Response;
  try {
    res = await fetch(req.method === 'GET' ? fetchableUrl(req.url) : req.url, {
      method: req.method,
      headers,
      body: hasBody ? (req.body as BodyInit) : undefined,
      mode: 'cors',
      credentials: 'omit',
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = e instanceof DOMException && e.name === 'TimeoutError';
    return {
      status: 0,
      headers: {},
      err: timedOut
        ? `no answer after ${TIMEOUT_MS / 1000} seconds`
        : "couldn't download it: offline, or the site doesn't let web pages read it (CORS)",
    };
  }
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => { out[k] = v; });
  if (res.status >= 400) return { status: res.status, headers: out, err: `Request failed with status ${res.status}` };
  const data = req.method === 'HEAD' ? new Uint8Array() : new Uint8Array(await res.arrayBuffer());
  await writeIntoNvim(nvim, [{ path: req.outpath, data }]);
  return { status: res.status, headers: out };
}

/** Answer net.lua's requests: `vimanywhere_fetch` (notify, answered with VimAnywhere.net.done) and `vimanywhere_fetch_sync`. */
export function serveFetch(nvim: NvimClient): void {
  const run = (req: FetchRequest) =>
    download(nvim, req).catch((e): FetchResult => ({ status: 0, headers: {}, err: String(e) }));
  nvim.on('vimanywhere_fetch', ([id, req]) => {
    void run(req as FetchRequest).then((r) =>
      nvim.lua('VimAnywhere.net.done(...)', [id, r]).catch((e) => console.error('fetch result lost', e)),
    );
  });
  nvim.handle('vimanywhere_fetch_sync', ([req]) => run(req as FetchRequest));
}
