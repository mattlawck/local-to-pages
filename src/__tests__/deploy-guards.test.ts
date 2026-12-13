import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireDeployLock, findMissingPages, releaseDeployLock } from '../main/deploy-guards';

describe('deploy lock', () => {
  afterEach(() => {
    releaseDeployLock('site-a');
    releaseDeployLock('site-b');
  });

  it('refuses a second deploy of the same site while one is running', () => {
    expect(acquireDeployLock('site-a')).toBe(true);
    expect(acquireDeployLock('site-a')).toBe(false);
  });

  it('allows the site again once released', () => {
    acquireDeployLock('site-a');
    releaseDeployLock('site-a');
    expect(acquireDeployLock('site-a')).toBe(true);
  });

  it('does not block other sites', () => {
    acquireDeployLock('site-a');
    expect(acquireDeployLock('site-b')).toBe(true);
  });

  it('survives the module being loaded again, as Local does after a service download', async () => {
    acquireDeployLock('site-a');
    vi.resetModules();
    const reloaded = await import('../main/deploy-guards');
    expect(reloaded.acquireDeployLock('site-a')).toBe(false);
  });
});

describe('findMissingPages', () => {
  let dir: string;

  const page = (slug: string) => {
    fs.mkdirSync(path.join(dir, slug), { recursive: true });
    fs.writeFileSync(path.join(dir, slug, 'index.html'), '<html></html>');
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltp-export-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports nothing when every page was exported', () => {
    page('');
    page('blog');
    page('yosemite');
    expect(findMissingPages(dir, ['', 'blog', 'yosemite'])).toEqual([]);
  });

  it('reports the pages a partial export left out', () => {
    // The 2026-12-13 export: homepage present, posts gone.
    page('');
    expect(findMissingPages(dir, ['', 'blog', 'yosemite'])).toEqual(['blog', 'yosemite']);
  });

  it('treats a directory without index.html as missing', () => {
    page('');
    fs.mkdirSync(path.join(dir, 'yosemite'));
    expect(findMissingPages(dir, ['', 'yosemite'])).toEqual(['yosemite']);
  });

  it('reports a missing homepage', () => {
    page('blog');
    expect(findMissingPages(dir, ['', 'blog'])).toEqual(['']);
  });
});
