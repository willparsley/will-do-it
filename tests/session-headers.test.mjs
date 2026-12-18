import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server.js';
import { loadTypeScript } from './helpers/load-typescript.mjs';

async function runMiddleware(refresh) {
  const { updateSession } = loadTypeScript('lib/supabase/middleware.ts', {
    '@supabase/ssr': {
      createServerClient: (_url, _key, { cookies }) => ({
        auth: { getUser: async () => refresh(cookies) },
      }),
    },
  });
  return updateSession(new NextRequest('https://app.test/'));
}

test('session refresh preserves cache protections and cookies across multiple writes', async () => {
  const headers = { 'Cache-Control': 'private, no-store', Pragma: 'no-cache', Expires: '0' };
  const response = await runMiddleware(cookies => {
    cookies.setAll([{ name: 'first', value: 'one', options: { secure: true } }], headers);
    cookies.setAll([{ name: 'second', value: 'two', options: { path: '/' } }], {});
    assert.equal(cookies.getAll().length, 2);
  });
  for (const [key, value] of Object.entries(headers)) assert.equal(response.headers.get(key), value);
  assert.equal(response.cookies.get('first').secure, true);
  assert.equal(response.cookies.get('second').value, 'two');
  assert.match(response.headers.get('x-middleware-request-cookie'), /second=two/);
});

test('no session write leaves normal response caching unchanged', async () => {
  const response = await runMiddleware(() => {});
  assert.equal(response.headers.has('cache-control'), false);
  assert.equal(response.headers.has('set-cookie'), false);
});
