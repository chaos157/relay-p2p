/**
 * Download service worker.
 *
 * Browsers will not write a data-channel payload to disk by themselves, so the
 * page asks this worker for a download URL. The worker answers with a
 * ReadableStream that the page feeds chunk by chunk, and the browser saves the
 * response straight to disk. That keeps memory flat for multi-gigabyte files.
 *
 * The worker lives under the app's scope (it is deployed at /<repo>/sw.js on
 * GitHub Pages), so download URLs are derived from the registration scope.
 */

const streams = new Map();

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'stream-init') return;

  const port = event.ports && event.ports[0];
  if (!port) return;

  let controller = null;
  let closed = false;

  const stream = new ReadableStream(
    {
      start(c) {
        controller = c;
      },
      pull() {
        try {
          port.postMessage({ type: 'pull' });
        } catch {}
      },
      cancel() {
        closed = true;
        try {
          port.postMessage({ type: 'abort' });
        } catch {}
      },
    },
    {
      highWaterMark: 1 << 20,
      size: (chunk) => chunk.byteLength,
    },
  );

  streams.set(data.id, {
    stream,
    filename: data.filename || 'file',
    size: Number(data.size) || 0,
    mime: data.mime || 'application/octet-stream',
    createdAt: Date.now(),
  });

  port.onmessage = (messageEvent) => {
    const message = messageEvent.data;
    if (!message || closed) return;
    if (message.type === 'chunk') {
      try {
        controller.enqueue(new Uint8Array(message.chunk));
      } catch {
        closed = true;
      }
    } else if (message.type === 'end') {
      closed = true;
      try {
        controller.close();
      } catch {}
    } else if (message.type === 'abort') {
      closed = true;
      try {
        controller.error(new Error('Transfer cancelled'));
      } catch {}
    }
  };

  if (typeof port.start === 'function') port.start();
});

function downloadPrefix() {
  return new URL('__download/', self.registration.scope).pathname;
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const prefix = downloadPrefix();
  if (!url.pathname.startsWith(prefix)) return;
  event.respondWith(serveDownload(url.pathname.slice(prefix.length)));
});

async function serveDownload(id) {
  const startedAt = Date.now();
  let entry = streams.get(id);
  while (!entry && Date.now() - startedAt < 5000) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    entry = streams.get(id);
  }
  if (!entry) return new Response('Download expired', { status: 404 });

  const filename = String(entry.filename);
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const headers = {
    'Content-Type': entry.mime,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (entry.size > 0) headers['Content-Length'] = String(entry.size);

  return new Response(entry.stream, { headers });
}

// Drop stale stream entries so a long-lived worker does not leak memory.
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, entry] of streams) {
    if (entry.createdAt < cutoff) streams.delete(id);
  }
}, 5 * 60 * 1000);
