'use strict';

const lib = require('./lib');
const db = lib.db;
const POLL_MS = Math.max(30000, Number(process.env.SECURITY_POLL_MS || 60000));
const ENABLED = String(process.env.SECURITY_MONITOR_ENABLED || 'true').toLowerCase() !== 'false';
const AUTO_BAN = String(process.env.SECURITY_AUTO_BAN || 'false').toLowerCase() === 'true';
let timer = null;
let running = false;

const safe = (v, max = 160) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function flag(uid, type, reason, details = {}) {
  if (!uid) return;
  const id = `${type}_${uid}`;
  const ref = db.ref(`securityFlags/${id}`);
  const now = Date.now();
  const result = await ref.transaction(current => current || {
    uid, type, reason: safe(reason), details, status: 'open', createdAt: now, updatedAt: now,
  }, undefined, false);
  if (result.committed && AUTO_BAN) {
    await db.ref(`users/${uid}`).update({ banned: true, banReason: `Security monitor: ${safe(reason, 240)}` });
  }
}

async function scan() {
  if (!ENABLED || running) return;
  running = true;
  try {
    const [usersSnap, matchesSnap] = await Promise.all([db.ref('users').get(), db.ref('matches').get()]);
    const users = usersSnap.val() || {};
    const uidCounts = new Map();
    matchesSnap.forEach(child => {
      const slots = child.child('slots').val() || {};
      Object.values(slots).forEach(slot => {
        const uid = String(slot && slot.uid || '');
        if (uid) uidCounts.set(uid, (uidCounts.get(uid) || 0) + 1);
      });
    });
    for (const [uid, count] of uidCounts) {
      if (!users[uid] || users[uid].role !== 'user') continue;
      // This is an audit signal only; a high count is not proof of a hack.
      if (count > 100) await flag(uid, 'unusual_slot_volume', `Player has ${count} occupied match slots`, { count });
    }
    console.log(`[Security] scan complete; monitored ${Object.keys(users).length} users`);
  } catch (e) { console.error('[Security] scan failed:', e.message); }
  finally { running = false; }
}

function start() {
  if (!ENABLED || timer) return;
  scan();
  timer = setInterval(scan, POLL_MS);
  console.log(`[Security] Monitor active (safe mode; auto-ban=${AUTO_BAN})`);
}
function stop() { if (timer) clearInterval(timer); timer = null; }
module.exports = { start, stop, scan };
