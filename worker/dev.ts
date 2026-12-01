// Runs the refs Worker locally on Node, without wrangler (no edge cache):
//   node --experimental-strip-types worker/dev.ts [port]      (default 8787)
// then start the app with VITE_GIT_REFS_URL=http://localhost:8787.

import { createServer } from 'node:http';
import { handle } from './src/index.ts';

const port = Number(process.argv[2] ?? 8787);

createServer(async (req, res) => {
  const request = new Request(`http://localhost:${port}${req.url ?? '/'}`, { method: req.method });
  const response = await handle(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
  console.log(`${req.method} ${req.url} → ${response.status}`);
}).listen(port, () => console.log(`refs Worker on http://localhost:${port}`));
