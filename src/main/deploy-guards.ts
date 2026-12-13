import * as fs from 'node:fs';
import * as path from 'node:path';

/*
 * Guards that keep a broken deploy from reaching the live site.
 *
 * On 2026-12-13 one click ran two pipelines at once: Local re-ran this
 * add-on's main entry after downloading a PHP service, so every IPC handler
 * was registered twice. The two `wp staatic publish` runs shared a staging
 * directory and between them left 2 of 29 pages, and that export was deployed.
 */

// Kept on globalThis, not in this module, because Local can load the main
// entry again in the same process. A module-level Set would start out empty
// in the reloaded copy while a pipeline from the first copy is still running.
const LOCK_KEY = Symbol.for('local-to-pages.deploysInFlight');
type LockHolder = { [LOCK_KEY]?: Set<string> };

function inFlight(): Set<string> {
  const holder = globalThis as LockHolder;
  holder[LOCK_KEY] ??= new Set<string>();
  return holder[LOCK_KEY];
}

/** Claims the deploy slot for a site. Returns false if a deploy is already running. */
export function acquireDeployLock(siteId: string): boolean {
  const deploys = inFlight();
  if (deploys.has(siteId)) return false;
  deploys.add(siteId);
  return true;
}

export function releaseDeployLock(siteId: string): void {
  inFlight().delete(siteId);
}

/**
 * Returns the slugs that have no `<slug>/index.html` in the export. The empty
 * slug stands for the homepage (`index.html` at the root).
 *
 * Pass the same slug list that the sitemap is built from. Every URL the site
 * advertises must exist, or Cloudflare Pages serves the homepage in its place
 * with a 200.
 */
export function findMissingPages(outputDir: string, slugs: string[]): string[] {
  return slugs.filter((slug) => !fs.existsSync(path.join(outputDir, slug, 'index.html')));
}
