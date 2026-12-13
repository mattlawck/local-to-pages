import { ipcMain } from 'electron';
import * as LocalMain from '@getflywheel/local/main';
import { IPC, SiteConfig } from '../shared/types';
import { getConfig, saveConfig, getStoreStatus } from './store';
import { runDeployPipeline } from './deploy';
import { runPreflight } from './preflight';
import { findMysqlSocket } from './simplystatic';
import { acquireDeployLock, releaseDeployLock } from './deploy-guards';

/**
 * Registers an IPC listener, replacing any earlier one on the same channel.
 *
 * Local can run this add-on's main entry again in the same process (it does
 * this after downloading a lightning service, such as a new PHP version).
 * Plain `ipcMain.on` would then add a second listener, and one click would
 * run the deploy pipeline twice at once. Every channel here belongs to this
 * add-on, so clearing a channel first only removes our own earlier copy.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function listen(channel: string, listener: (event: Electron.IpcMainEvent, ...args: any[]) => void): void {
  ipcMain.removeAllListeners(channel);
  ipcMain.on(channel, listener);
}

async function fetchSiteInfo(siteUrl: string): Promise<{ title: string; description: string }> {
  try {
    const response = await fetch(`${siteUrl.replace(/\/$/, '')}/wp-json/`);
    const data = (await response.json()) as { name?: string; description?: string };
    return { title: data.name || 'My Site', description: data.description || '' };
  } catch {
    return { title: 'My Site', description: '' };
  }
}

async function executeDeploy(event: Electron.IpcMainEvent, siteId: string): Promise<void> {
  const send = (channel: string, data: unknown) => event.sender.send(channel, data);
  const onLog = (message: string) => send(IPC.LOG, { siteId, message });
  const onStep = (step: string) => send(IPC.STEP, { siteId, step });

  try {
    const config = getConfig(siteId);

    if (!config.cfApiToken || !config.cfAccountId || !config.cfProjectName) {
      send(IPC.ERROR, { siteId, error: 'Missing Cloudflare configuration. Fill in all fields in the Settings tab.' });
      return;
    }

    if (!config.staticOutputDir) {
      send(IPC.ERROR, { siteId, error: 'Static output directory is not set. Configure it in the Settings tab.' });
      return;
    }

    const { site, siteUrl, phpVersion } = resolveSite(siteId);
    const { title, description } = await fetchSiteInfo(siteUrl);

    const pagesUrl = await runDeployPipeline({
      siteId,
      siteWebRoot: site.paths.webRoot,
      siteUrl,
      siteTitle: title,
      siteDescription: description,
      phpVersion,
      config,
      onLog,
      onStep,
    });

    onStep('done');
    send(IPC.DONE, { siteId, pagesUrl });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    onLog(`Error: ${message}`);
    onStep('error');
    send(IPC.ERROR, { siteId, error: message });
  }
}

/** Resolves the Local site record and the values the pipeline derives from it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function resolveSite(siteId: string): { site: any; siteUrl: string; phpVersion: string } {
  const serviceContainer = LocalMain.getServiceContainer().cradle;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const site = (serviceContainer as any).siteData.getSite(siteId);
  const siteUrl = site.url?.startsWith('http') ? site.url : `http://${site.url || 'localhost'}`;
  const phpVersion = site.services?.php?.version || site.phpVersion || '8.1';
  return { site, siteUrl, phpVersion };
}

export default function init(): void {
  listen(IPC.RUN_PREFLIGHT, async (event: Electron.IpcMainEvent, siteId: string) => {
    const send = (channel: string, data: unknown) => event.sender.send(channel, data);
    try {
      const { site, siteUrl, phpVersion } = resolveSite(siteId);
      const checks = await runPreflight({
        siteId,
        siteUrl,
        siteWebRoot: site.paths.webRoot,
        phpVersion,
        config: getConfig(siteId),
      });
      send(IPC.PREFLIGHT_RESULT, { siteId, checks });
    } catch (err: unknown) {
      // A preflight that cannot run is itself a finding, not a crash.
      send(IPC.PREFLIGHT_RESULT, {
        siteId,
        checks: [{
          name: 'Local add-on API',
          status: 'fail',
          detail: err instanceof Error ? err.message : String(err),
          remedy: 'This usually means Local changed an internal API. Check for an add-on update.',
        }],
      });
    }
  });

  listen(IPC.GET_CONFIG, (event: Electron.IpcMainEvent, siteId: string) => {
    const config = getConfig(siteId);
    event.reply(IPC.CONFIG_DATA, { siteId, config });
    // Reported after the config so the UI can explain empty or unencrypted settings.
    event.reply(IPC.STORE_STATUS, { siteId, status: getStoreStatus() });
  });

  listen(
    IPC.SAVE_CONFIG,
    (_event: Electron.IpcMainEvent, payload: { siteId: string; config: SiteConfig }) => {
      saveConfig(payload.siteId, payload.config);
    },
  );

  listen(IPC.START_DEPLOY, async (event: Electron.IpcMainEvent, siteId: string) => {
    const send = (channel: string, data: unknown) => event.sender.send(channel, data);

    if (!findMysqlSocket(siteId)) {
      send(IPC.SITE_NOT_RUNNING, { siteId });
      return;
    }

    // Two pipelines for one site share Staatic's staging and output folders,
    // and each wipes the other's files. Refuse the second one. Its log line
    // goes to the panel already showing the running deploy, which carries on.
    if (!acquireDeployLock(siteId)) {
      send(IPC.LOG, { siteId, message: 'A deploy is already running for this site. Ignoring the second request.' });
      return;
    }

    try {
      await executeDeploy(event, siteId);
    } finally {
      releaseDeployLock(siteId);
    }
  });
}
