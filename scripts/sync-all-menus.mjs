import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { syncCalendar } from './menu-calendar.mjs';

const LEGACY_FIELDS = ['sourceUrl', 'fetchedAt', 'weekEnding', 'sections', 'events', 'links'];

// One collection produces both public representations. Each replacement is atomic;
// collection/validation/staging failures cannot replace either existing snapshot.
export async function syncAllMenus({ menuPath = 'data/menu.json', calendarPath = 'data/calendar.json', fetchImpl = fetch, now } = {}) {
  const menuTarget = resolve(menuPath), calendarTarget = resolve(calendarPath);
  if (menuTarget === calendarTarget) throw new Error('Menu and calendar targets must differ');
  const id = randomUUID();
  const menuStage = `${menuTarget}.${id}.stage`, calendarStage = `${calendarTarget}.${id}.stage`;
  const restoreStage = `${calendarTarget}.${id}.restore`;
  let keepRecovery = false, previousCalendar;
  try {
    let current;
    const calendar = await syncCalendar({ path: calendarStage, fetchImpl, now, onCurrentMenu: menu => { current = menu; } });
    if (!current) throw new Error('Expected exactly one verified current menu');
    if (!current.events.length || !current.sections.length || !Number.isFinite(Date.parse(current.fetchedAt))) throw new Error('Current menu is incomplete');
    const menu = Object.fromEntries(LEGACY_FIELDS.map(field => [field, current[field]]));
    if (LEGACY_FIELDS.some(field => menu[field] === undefined)) throw new Error('Missing legacy menu field');
    await mkdir(dirname(menuTarget), { recursive: true });
    await writeFile(menuStage, JSON.stringify(menu, null, 2) + '\n', 'utf8');
    // Prepare recovery before replacing either target. No token/configuration data.
    try { previousCalendar = await readFile(calendarTarget); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (previousCalendar) await writeFile(restoreStage, previousCalendar);
    await rename(calendarStage, calendarTarget);
    try { await rename(menuStage, menuTarget); }
    catch (error) {
      try {
        if (previousCalendar) await rename(restoreStage, calendarTarget);
        else await rm(calendarTarget, { force: true });
      } catch (recoveryError) {
        keepRecovery = true;
        throw new AggregateError([error, recoveryError], 'Menu replacement failed and calendar recovery failed; inspect both snapshots before publishing');
      }
      throw error;
    }
    return { menu, calendar };
  } finally {
    await Promise.all([menuStage, calendarStage, ...(!keepRecovery ? [restoreStage] : [])].map(path => rm(path, { force: true })));
  }
}

export function calendarIds(snapshot) {
  if (!Array.isArray(snapshot?.events) || snapshot.events.some(e => !e || typeof e.id !== 'string' || !e.id)) return null;
  const ids = new Set(snapshot.events.map(e => e.id));
  return ids.size === snapshot.events.length ? ids : null;
}

export function scanCounts(before, after) {
  const old = calendarIds(before), current = calendarIds(after);
  return {
    new_items: old && current ? [...current].filter(id => !old.has(id)).length : null,
    total_items: current?.size ?? null,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const started = new Date(), tick = process.hrtime.bigint(), scanOnly = process.argv.includes('--scan-only');
  const record = { source: 'half-saints', started_at: started.toISOString(), mode: scanOnly ? 'scan_only' : 'sync', status: 'failed', new_items: null, total_items: null };
  let work;
  try {
    const calendarPath = resolve(root, 'data/calendar.json');
    let before;
    try { before = JSON.parse(await readFile(calendarPath, 'utf8')); } catch { /* no usable baseline */ }
    if (scanOnly) work = await mkdtemp(resolve(tmpdir(), 'vegas-menu-scan-'));
    const paths = scanOnly ? { menuPath: resolve(work, 'menu.json'), calendarPath: resolve(work, 'calendar.json') }
      : { menuPath: resolve(root, 'data/menu.json'), calendarPath };
    const { menu, calendar } = await syncAllMenus(paths);
    Object.assign(record, scanCounts(before, calendar), { status: 'success' });
    console.log(`Collected ${calendar.menus.length} menus once: ${calendar.events.length} calendar listings and ${menu.events.length} current-menu listings.`);
  } catch (error) {
    console.error(`Menu synchronization failed; do not publish partial output: ${error.message}`);
    process.exitCode = 1;
  } finally {
    record.finished_at = new Date().toISOString();
    record.duration_ms = Number((process.hrtime.bigint() - tick) / 1000000n);
    const logs = resolve(root, 'logs');
    await mkdir(logs, { recursive: true });
    const target = resolve(logs, started.toISOString().replaceAll(':', '').replaceAll('.', '') + '-' + randomUUID() + '.json');
    try {
      await writeFile(target + '.tmp', JSON.stringify(record, null, 2) + '\n', 'utf8');
      await rename(target + '.tmp', target);
    } finally {
      await rm(target + '.tmp', { force: true });
      if (work) await rm(work, { recursive: true, force: true });
    }
  }
}
