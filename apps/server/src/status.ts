// Read models + server-rendered HTML for /status, /status.json and the /admin pages.
// Plain HTML with no client JS, so Grok Bot can read it.
import { WORK_UNITS, type Dispatch, type JobType } from '@sidekick/shared';
import { integrationStatus } from '@sidekick/shared/config';
import type { DB, RoomRow } from './db';

export interface OnlineInfo { helperId: string; displayName: string; kind: string; jobTypes: string[]; inflight: number; paused: boolean; roomCode: string }

export interface Alert { kind: string; message: string; helperId?: string; roomCode?: string }

const unitsOf = (type: string) => WORK_UNITS[type as JobType] ?? 0;

export function statusData(db: DB, online: OnlineInfo[], dispatch: Dispatch & { storedAt?: number }) {
  const now = Date.now();
  const jobCounts = new Map<string, { ok: number; failed: number }>();
  for (const r of db.prepare('SELECT helper_id, SUM(ok) ok, SUM(1 - ok) failed FROM job_log WHERE helper_id IS NOT NULL GROUP BY helper_id').all() as any[]) {
    jobCounts.set(r.helper_id, { ok: r.ok ?? 0, failed: r.failed ?? 0 });
  }
  const helpersOnline = online.map((h) => ({ ...h, jobsOk: jobCounts.get(h.helperId)?.ok ?? 0, jobsFailed: jobCounts.get(h.helperId)?.failed ?? 0 }));

  const unitsByType: Record<string, { units: number; jobs: number }> = {};
  for (const r of db.prepare('SELECT type, COUNT(*) n FROM job_log WHERE ok = 1 AND created_at >= ? GROUP BY type').all(now - 3_600_000) as any[]) {
    unitsByType[r.type] = { units: r.n * unitsOf(r.type), jobs: r.n };
  }

  const leaderboard = helperTotals(db).slice(0, 10);

  const lastClosed = db.prepare(`SELECT * FROM rooms WHERE status = 'closed' ORDER BY created_at DESC LIMIT 1`).get() as RoomRow | undefined;
  let lastClosedSession: null | { roomCode: string; helpers: number; jobs: number; workUnits: number; topHelpers: { displayName: string; units: number; jobs: number }[] } = null;
  if (lastClosed) {
    const totals = helperTotals(db, lastClosed.code);
    const helpers = (db.prepare('SELECT COUNT(*) n FROM helpers WHERE room_code = ?').get(lastClosed.code) as { n: number }).n;
    lastClosedSession = {
      roomCode: lastClosed.code,
      helpers,
      jobs: totals.reduce((s, t) => s + t.jobs, 0),
      workUnits: totals.reduce((s, t) => s + t.units, 0),
      topHelpers: totals.slice(0, 3).map(({ displayName, units, jobs }) => ({ displayName, units, jobs })),
    };
  }

  return {
    generatedAt: new Date(now).toISOString(),
    alerts: computeAlerts(db, now),
    dispatch,
    integrations: integrationStatus(),
    helpersOnline,
    unitsByType,
    leaderboard,
    lastClosedSession,
  };
}
export type StatusData = ReturnType<typeof statusData>;

/** Successful jobs and work units per helper (optionally for one room), best first. */
function helperTotals(db: DB, roomCode?: string) {
  const rows = db.prepare(
    `SELECT h.id, h.display_name, j.type, COUNT(*) n FROM job_log j JOIN helpers h ON h.id = j.helper_id
     WHERE j.ok = 1 ${roomCode ? 'AND h.room_code = ?' : ''} GROUP BY h.id, j.type`,
  ).all(...(roomCode ? [roomCode] : [])) as { id: string; display_name: string; type: string; n: number }[];
  const by = new Map<string, { helperId: string; displayName: string; units: number; jobs: number }>();
  for (const r of rows) {
    const t = by.get(r.id) ?? { helperId: r.id, displayName: r.display_name, units: 0, jobs: 0 };
    t.units += r.n * unitsOf(r.type);
    t.jobs += r.n;
    by.set(r.id, t);
  }
  return [...by.values()].sort((a, b) => b.units - a.units || b.jobs - a.jobs);
}

/** Helpers with >= 2 failed jobs (timeouts, errors) in the last 5 minutes. */
export function computeAlerts(db: DB, now: number): Alert[] {
  const rows = db.prepare(
    `SELECT j.helper_id, h.display_name, h.room_code, COUNT(*) n FROM job_log j JOIN helpers h ON h.id = j.helper_id
     WHERE j.ok = 0 AND j.created_at >= ? GROUP BY j.helper_id HAVING n >= 2`,
  ).all(now - 5 * 60_000) as { helper_id: string; display_name: string; room_code: string; n: number }[];
  return rows.map((r) => ({
    kind: 'helper-failing',
    message: `Helper ${r.display_name} (${r.helper_id}) failed ${r.n} jobs in the last 5 minutes`,
    helperId: r.helper_id,
    roomCode: r.room_code,
  }));
}

// ---------- HTML ----------
export const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; color: #1b1f24; }
  table { border-collapse: collapse; margin: .5rem 0 1.5rem; }
  th, td { border: 1px solid #d0d7de; padding: .3rem .6rem; text-align: left; vertical-align: top; }
  th { background: #f6f8fa; }
  .alert { color: #b42318; font-weight: 600; }
  .ok { color: #1a7f37; }
  .dim { color: #57606a; }
  textarea { width: 100%; min-height: 24rem; font: 13px/1.4 ui-monospace, monospace; }
  pre { background: #f6f8fa; padding: .75rem; overflow-x: auto; }
  form.inline { display: inline; }
</style></head><body>
${body}
</body></html>`;
}

export function statusHtml(d: StatusData): string {
  const s = d.lastClosedSession;
  return page('Sidekick status', `
<h1>Sidekick status</h1>
<p class="dim">Generated ${esc(d.generatedAt)} · <a href="/status.json">/status.json</a></p>

<h2>Active alerts</h2>
${d.alerts.length ? `<ul>${d.alerts.map((a) => `<li class="alert">[${esc(a.kind)}] ${esc(a.message)}</li>`).join('')}</ul>` : '<p class="ok">No active alerts.</p>'}

<h2>Dispatch in effect</h2>
<p><strong>${esc(d.dispatch.worldEvent.title)}</strong> (source: ${esc(d.dispatch.source)}, ${esc(d.dispatch.date)})</p>
<p>${esc(d.dispatch.worldEvent.summary)}</p>

<h2>Helpers online (${d.helpersOnline.length})</h2>
<table><tr><th>Helper</th><th>ID</th><th>Room</th><th>Kind</th><th>Job types</th><th>Inflight</th><th>Jobs ok</th><th>Jobs failed</th><th>Paused</th></tr>
${d.helpersOnline.map((h) => `<tr><td>${esc(h.displayName)}</td><td>${esc(h.helperId)}</td><td>${esc(h.roomCode)}</td><td>${esc(h.kind)}</td><td>${esc(h.jobTypes.join(', '))}</td><td>${h.inflight}</td><td>${h.jobsOk}</td><td>${h.jobsFailed}</td><td>${h.paused ? 'yes' : 'no'}</td></tr>`).join('') || '<tr><td colspan="9">none</td></tr>'}
</table>

<h2>Work units by type (last hour)</h2>
<table><tr><th>Type</th><th>Jobs</th><th>Work units</th></tr>
${Object.entries(d.unitsByType).map(([t, v]) => `<tr><td>${esc(t)}</td><td>${v.jobs}</td><td>${v.units}</td></tr>`).join('') || '<tr><td colspan="3">none</td></tr>'}
</table>

<h2>Leaderboard</h2>
<table><tr><th>#</th><th>Helper</th><th>Work units</th><th>Jobs</th></tr>
${d.leaderboard.map((h, i) => `<tr><td>${i + 1}</td><td>${esc(h.displayName)}</td><td>${h.units}</td><td>${h.jobs}</td></tr>`).join('') || '<tr><td colspan="4">none</td></tr>'}
</table>

<h2>Last closed session</h2>
${s ? `<p>Room <strong>${esc(s.roomCode)}</strong>: ${s.helpers} helpers, ${s.jobs} jobs, ${s.workUnits} work units.</p>
<p>Top helpers: ${s.topHelpers.map((h) => `${esc(h.displayName)} (${h.units} units)`).join(', ') || 'none'}</p>` : '<p class="dim">No session has been closed yet.</p>'}

<h2>Integrations</h2>
<table><tr><th>Integration</th><th>Status</th><th>Stub behavior</th></tr>
${d.integrations.map((i) => `<tr><td>${esc(i.name)}</td><td class="${i.configured ? 'ok' : 'alert'}">${i.configured ? 'configured' : 'stub'}</td><td>${esc(i.stub)}</td></tr>`).join('')}
</table>`);
}
