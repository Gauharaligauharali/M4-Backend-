'use strict';

const lib = require('./lib');
const db = lib.db;
const POLL_MS = Math.max(10000, Number(process.env.AUTOMATION_POLL_MS || 15000));
const ENABLED = String(process.env.MATCH_AUTOMATION_ENABLED || 'true').toLowerCase() !== 'false';
let timer = null;
let running = false;

const safe = (v, max = 120) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function transition(id, expected, next, reason) {
  const ref = db.ref(`matches/${id}`);
  const result = await ref.transaction(current => {
    if (!current || String(current.status || '').toLowerCase() !== expected) return;
    return { ...current, status: next, automation: { lastAction: next, reason, at: Date.now() } };
  }, undefined, false);
  return result.committed;
}

async function scan() {
  if (running || !ENABLED) return;
  running = true;
  try {
    const snap = await db.ref('matches').get();
    const now = Date.now();
    const jobs = [];
    snap.forEach(child => {
      const m = child.val() || {};
      const id = child.key;
      const start = Number(m.startTime || 0);
      if (!id || !Number.isFinite(start) || start <= 0) return;
      const status = String(m.status || '').toLowerCase();
      // Example: start 07:00 -> live at 07:05.
      if (status === 'upcoming' && now >= start + 5 * 60 * 1000) jobs.push(transition(id, 'upcoming', 'ongoing', 'scheduled_start_plus_5_minutes'));
      // Example: start 07:00 -> complete at 07:30.
      else if (status === 'ongoing' && now >= start + 30 * 60 * 1000 && m.resultDeclared !== true) jobs.push(transition(id, 'ongoing', 'completed', 'scheduled_start_plus_30_minutes'));
    });
    const changed = await Promise.all(jobs);
    const count = changed.filter(Boolean).length;
    if (count) console.log(`[Automation] Updated ${count} match status(es)`);
  } catch (e) {
    console.error('[Automation] Match scheduler scan failed:', e.message);
  } finally { running = false; }
}

function start() {
  if (!ENABLED || timer) return;
  scan();
  timer = setInterval(scan, POLL_MS);
  console.log(`[Automation] Match scheduler active (${POLL_MS}ms poll)`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, scan };
