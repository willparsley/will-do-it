import { test, expect } from '@playwright/test';

test('browser protections cover pages, offline viewer and service worker', async ({ request }) => {
  for (const path of ['/', '/login', '/profile', '/streams', '/offline.html', '/sw.js']) {
    const response = await request.get(path);
    expect(response.ok(), path).toBeTruthy();
    const headers = response.headers();
    expect(headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
    if (path === '/sw.js') {
      expect(headers['content-security-policy']).toContain("script-src 'self'");
      expect(headers['cache-control']).toContain('no-store');
    }
  }
});
