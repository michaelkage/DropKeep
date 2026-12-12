import { describe, expect, it } from 'vitest';
import { buildCaptureBookmarklet } from '../src/lib/bookmarklet';

describe('capture bookmarklet', () => {
  it('builds a bookmarklet that transfers page title, URL and selected text', () => {
    const bookmarklet = buildCaptureBookmarklet('https://notes.example.com/');
    expect(bookmarklet.startsWith('javascript:(()=>')).toBe(true);
    expect(bookmarklet).toContain('captureTitle');
    expect(bookmarklet).toContain('captureUrl');
    expect(bookmarklet).toContain('captureText');
    expect(bookmarklet).toContain('https://notes.example.com/');
  });

  it('rejects non-http protocols', () => {
    expect(() => buildCaptureBookmarklet('javascript:alert(1)')).toThrow(/HTTPS or HTTP/);
    expect(() => buildCaptureBookmarklet('not a URL')).toThrow(/valid DropKeep URL/);
  });

  it('drops query strings and fragments from the configured app URL', () => {
    const bookmarklet = buildCaptureBookmarklet('https://notes.example.com/app?token=secret#section');
    expect(bookmarklet).toContain('https://notes.example.com/app');
    expect(bookmarklet).not.toContain('token=secret');
    expect(bookmarklet).not.toContain('#section');
  });
});
