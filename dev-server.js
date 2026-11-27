/**
 * Local preview server for the static site in docs/.
 * The deployed app is a GitHub Page: there is no backend, this only serves files.
 */

const ROOT = new URL('./docs/', import.meta.url);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function mimeFor(pathname) {
  const dot = pathname.lastIndexOf('.');
  if (dot === -1) return 'application/octet-stream';
  return MIME[pathname.slice(dot).toLowerCase()] || 'application/octet-stream';
}

async function serveStatic(pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  if (relative === '/' || relative === '') relative = '/index.html';

  const target = new URL('.' + relative, ROOT);
  if (!target.pathname.startsWith(ROOT.pathname)) {
    return new Response('Not found', { status: 404 });
  }

  const file = Bun.file(target);
  if (!(await file.exists())) return new Response('Not found', { status: 404 });

  const headers = {
    'Content-Type': mimeFor(relative),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (relative.endsWith('/sw.js')) headers['Service-Worker-Allowed'] = '/';

  return new Response(file, { headers });
}

export function createServer({ port = 3000, hostname = '127.0.0.1' } = {}) {
  return Bun.serve({
    port,
    hostname,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/health') {
        return new Response('ok', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      return serveStatic(url.pathname);
    },
  });
}

if (import.meta.main) {
  const server = createServer({
    port: Number(process.env.PORT) || 3000,
    hostname: process.env.HOST || '127.0.0.1',
  });
  console.log(`Preview running at http://${process.env.HOST === '0.0.0.0' ? 'localhost' : process.env.HOST || '127.0.0.1'}:${server.port}`);
  console.log('This is only a file server; the hosted app needs no backend.');
}
