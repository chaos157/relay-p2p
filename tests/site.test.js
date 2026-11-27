import { afterAll, expect, test } from 'bun:test';
import { createServer } from '../dev-server.js';

const server = createServer({ port: 0 });
const base = `http://127.0.0.1:${server.port}`;

afterAll(async () => {
  await server.stop(true);
});

test('serves the site with the right content types', async () => {
  const page = await fetch(`${base}/`);
  expect(page.status).toBe(200);
  expect(page.headers.get('content-type')).toContain('text/html');
  const html = await page.text();
  expect(html).toContain('Relay');
  expect(html).toContain('src="./app.js"');
  expect(html).toContain('href="./styles.css"');

  for (const [path, type] of [
    ['/app.js', 'javascript'],
    ['/transfer.js', 'javascript'],
    ['/styles.css', 'text/css'],
    ['/sw.js', 'javascript'],
  ]) {
    const response = await fetch(`${base}${path}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain(type);
  }

  const worker = await fetch(`${base}/sw.js`);
  expect(worker.headers.get('service-worker-allowed')).toBe('/');
});

test('uses relative URLs so the site works under a repository subpath', async () => {
  const app = await (await fetch(`${base}/app.js`)).text();
  expect(app).toContain('https://esm.run/trystero@0.27.0');
  expect(app).toContain("register('./sw.js'");
  expect(app).toContain('href = `./__download/');

  const html = await (await fetch(`${base}/`)).text();
  expect(html).not.toContain('src="/app.js"');
});

test('rejects path traversal', async () => {
  const traversal = await fetch(`${base}/..%2f..%2ftests%2ftransfer.test.js`);
  expect(traversal.status).toBe(404);

  const health = await fetch(`${base}/health`);
  expect(await health.text()).toBe('ok');
});
