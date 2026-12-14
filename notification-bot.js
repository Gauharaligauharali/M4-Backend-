'use strict';

const crypto = require('crypto');
const lib = require('./lib');
const telegramArchive = require('./notification-telegram');
const db = lib.db;
const admin = lib.admin;
const BRAND = process.env.NOTIFICATION_BRAND || 'eSport Arena';
const ENABLED = String(process.env.NOTIFICATION_BOT_ENABLED || 'true').toLowerCase() !== 'false';
const POLL_MS = Math.max(10000, Number(process.env.NOTIFICATION_POLL_MS || 60000));
const ADMIN_IDS = new Set(String(process.env.TELEGRAM_ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
const NOTIFICATION_BOT_TOKEN = String(process.env.NOTIFICATION_BOT_TOKEN || '')
  .trim().replace(/^['"]|['"]$/g, '').trim();
let started = false;
let polling = false;
let telegramOffset = 0;
let schedulerTimer;
let reconcileTimer;
const previous = { matches: new Map(), rooms: new Map(), deposits: new Map(), withdrawals: new Map() };

const safe = (v, max = 120) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const messageText = (v, max = 1800) => String(v ?? '').replace(/\r/g, '').split('\n').map(line => line.replace(/[\t ]+/g, ' ').trim()).join('\n').slice(0, max);
const money = v => { const n = Number(v); return Number.isFinite(n) ? `₹${n.toFixed(n % 1 ? 2 : 0)}` : '₹0'; };
const matchName = m => safe(m.title || m.name || 'Tournament', 80);
const matchCode = (id, m) => safe(m.matchId || id, 40);
const uidOf = s => safe(s && s.uid, 128);
const eventKey = (type, id, extra = '') => `${type}_${crypto.createHash('sha256').update(`${id}:${extra}`).digest('hex').slice(0, 24)}`;

async function writeLog(id, data) {
  const ref = db.ref(`notificationHistory/${id}`);
  await ref.set({ ...data, id, updatedAt: Date.now() });
}

async function claim(id, type) {
  const ref = db.ref(`notificationDedup/${id}`);
  const result = await ref.transaction(current => {
    if (!current) return { state: 'processing', type, createdAt: Date.now(), updatedAt: Date.now() };
    if (current.state === 'failed' && Date.now() - Number(current.updatedAt || 0) > 30000)
      return { ...current, state: 'processing', updatedAt: Date.now(), attempts: Number(current.attempts || 0) + 1 };
    if (current.state === 'processing' && Date.now() - Number(current.updatedAt || 0) > 120000)
      return { ...current, state: 'processing', updatedAt: Date.now(), attempts: Number(current.attempts || 0) + 1 };
    return;
  }, undefined, false);
  return { ok: result.committed, ref };
}

async function tokensForUids(uids) {
  const unique = [...new Set(uids.filter(Boolean))];
  const out = [];
  for (let i = 0; i < unique.length; i += 100) {
    const batch = unique.slice(i, i + 100);
    const snaps = await Promise.all(batch.map(uid => db.ref(`users/${uid}`).get()));
    snaps.forEach((snap, index) => {
      const u = snap.val() || {};
      if (u.pushEnabled === false) return;
      const token = safe(u.fcmToken, 4096);
      if (token) out.push({ uid: batch[index], token });
    });
  }
  return out;
}

async function sendPayload({ target, uids, title, body, image = '', eventType, matchId = '', sensitive = false }) {
  const data = { title: safe(title, 100), body: messageText(body, 1800), type: safe(eventType, 50), brand: BRAND };
  if (matchId) data.matchId = safe(matchId, 80);
  if (image) data.image = safe(image, 1000);
  let accepted = 0, failed = 0, attempted = 0;
  if (target === 'all') {
    attempted = 1;
    await admin.messaging().send({ topic: 'all', data, notification: { title: data.title, body: data.body },
      android: { priority: 'high', ttl: 3600000, notification: { channelId: 'clash_default_v2', priority: 'high', sound: 'default' } } });
    accepted = 1;
  } else {
    const targets = await tokensForUids(uids || []);
    attempted = targets.length;
    for (let i = 0; i < targets.length; i += 500) {
      const batch = targets.slice(i, i + 500);
      const result = await admin.messaging().sendEachForMulticast({
        tokens: batch.map(x => x.token), data,
        notification: { title: data.title, body: data.body },
        android: { priority: 'high', ttl: 3600000, notification: { channelId: 'clash_default_v2', priority: 'high', sound: 'default' } },
      });
      accepted += result.successCount;
      failed += result.failureCount;
      const removals = [];
      result.responses.forEach((r, ix) => {
        const code = r.error && r.error.code;
        if (r.error) console.error(`[NotifyBot] FCM failed uid=${batch[ix].uid} code=${code || 'unknown'} message=${safe(r.error.message, 180)}`);
        if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token')
          removals.push(db.ref(`users/${batch[ix].uid}/fcmToken`).remove().catch(() => {}));
      });
      await Promise.all(removals);
    }
  }
  let archived = false;
  let archiveError = '';
  try {
    const archive = await telegramArchive.archiveNotification({ title, body, eventType, matchId, target });
    archived = archive.archived === true;
  } catch (e) {
    archiveError = safe(e.message, 180);
    console.error('[NotifyBot] Telegram archive failed:', archiveError);
  }
  return { attempted, accepted, failed, sensitive, archived, archiveError };
}

async function notifyOnce(id, payload) {
  const c = await claim(id, payload.eventType);
  if (!c.ok) return { duplicate: true };
  const log = {
    eventType: payload.eventType, title: safe(payload.title, 100),
    recipientType: payload.target, matchId: payload.matchId || '',
    status: 'PROCESSING', createdAt: Date.now(),
  };
  try {
    const result = await sendPayload(payload);
    await c.ref.update({ state: 'sent', sentAt: Date.now(), updatedAt: Date.now(), accepted: result.accepted, failed: result.failed });
    await writeLog(id, { ...log, status: result.failed ? 'PARTIALLY_FAILED' : 'SENT', sentAt: Date.now(), accepted: result.accepted, failed: result.failed, attempted: result.attempted });
    return result;
  } catch (e) {
    await c.ref.update({ state: 'failed', updatedAt: Date.now(), error: safe(e.message, 180) }).catch(() => {});
    await writeLog(id, { ...log, status: 'FAILED', error: safe(e.message, 180) }).catch(() => {});
    throw e;
  }
}

async function joinedUids(matchId) {
  const snap = await db.ref(`matches/${matchId}/slots`).get();
  const values = snap.val() || {};
  return [...new Set(Object.values(values).map(uidOf).filter(Boolean))];
}

async function refundCancelledMatch(matchId, match) {
  if (String(match.status || '').toLowerCase() !== 'cancelled') return { refunded: 0, players: 0 };
  const rawFee = match.entryFee ?? match.fee ?? match.joinFee ?? 0;
  const fee = String(match.type || '').toUpperCase() === 'FREE' ? 0 : Number(rawFee);
  if (!Number.isFinite(fee) || fee <= 0) return { refunded: 0, players: 0 };
  const slotsSnap = await db.ref(`matches/${matchId}/slots`).get();
  const slots = slotsSnap.val() || {};
  const counts = new Map();
  for (const slot of Object.values(slots)) {
    const uid = uidOf(slot);
    if (uid) counts.set(uid, (counts.get(uid) || 0) + 1);
  }
  // Legacy matches may have joinedByUser records even if a slot was removed.
  // Current join flow allows one slot per player, so use one as a safe fallback.
  if (!counts.size) {
    const joinedSnap = await db.ref('joinedByUser').get();
    for (const [uid, joined] of Object.entries(joinedSnap.val() || {})) {
      if (joined && joined[matchId] === true) counts.set(uid, 1);
    }
  }
  let refunded = 0, players = 0;
  for (const [uid, count] of counts) {
    const amount = Math.round(fee * count * 100) / 100;
    if (amount <= 0) continue;
    const userRef = db.ref(`users/${uid}`);
    const txRef = db.ref(`transactions/${uid}`).push();
    const refundId = txRef.key;
    const beforeUser = await userRef.get();
    if (!beforeUser.exists()) {
      console.error(`[NotifyBot] Refund skipped: user record missing for uid=${uid} match=${matchId}`);
      continue;
    }
    let transactionReason = 'callback-not-run';
    const result = await userRef.transaction(current => {
      // Admin RTDB transactions can invoke the callback once with a null local
      // value before the server value is loaded. We already verified this user
      // exists immediately above, so use that snapshot instead of aborting.
      if (!current) {
        current = beforeUser.val();
        if (!current) { transactionReason = 'current-user-null'; return; }
        transactionReason = 'using-verified-user-snapshot';
      }
      const refunds = current.cancelRefunds && typeof current.cancelRefunds === 'object' ? current.cancelRefunds : {};
      if (refunds[matchId]) { transactionReason = 'marker-already-exists'; return; }
      transactionReason = 'crediting-wallet';
      return {
        ...current,
        deposited: Math.round((Number(current.deposited || 0) + amount) * 100) / 100,
        cancelRefunds: { ...refunds, [matchId]: { amount, transactionId: refundId, createdAt: Date.now() } },
      };
    }, undefined, false);
    if (!result.committed) {
      if (transactionReason === 'marker-already-exists') {
        const markerSnap = await userRef.child(`cancelRefunds/${matchId}`).get();
        const marker = markerSnap.val() || {};
        const existingTxId = safe(marker.transactionId, 128) || refundId;
        const existingTxRef = db.ref(`transactions/${uid}/${existingTxId}`);
        if (!(await existingTxRef.get()).exists()) {
          await existingTxRef.set({ id: existingTxId, type: 'refund', amount, note: `Refund for cancelled tournament ${matchName(match)} #${safe(match.matchNo, 40)}`, matchId, ts: Number(marker.createdAt || Date.now()), status: 'success' });
        }
        refunded += amount;
        players += 1;
        console.log(`[NotifyBot] Refund already applied by another retry; history verified match=${matchId} uid=${uid} amount=${amount}`);
        continue;
      }
      console.error(`[NotifyBot] Refund transaction not committed match=${matchId} uid=${uid} amount=${amount} reason=${transactionReason}`);
      continue;
    }
    await txRef.set({ id: refundId, type: 'refund', amount, note: `Refund for cancelled tournament ${matchName(match)} #${safe(match.matchNo, 40)}`, matchId, ts: Date.now(), status: 'success' });
    refunded += amount;
    players += 1;
  }
  return { refunded, players };
}

async function cancelReminders(matchId) {
  const snap = await db.ref('notificationQueue').get();
  const jobs = snap.val() || {};
  const updates = {};
  for (const [id, job] of Object.entries(jobs)) {
    if (job && job.matchId === matchId && job.status === 'PENDING') updates[`${id}/status`] = 'CANCELLED';
  }
  if (Object.keys(updates).length) await db.ref('notificationQueue').update(updates);
}

async function queueReminder(matchId, match) {
  const id = `tournament_reminder_${matchId}`;
  const runAt = Date.now() + 15 * 60 * 1000;
  await db.ref(`notificationQueue/${id}`).transaction(current => current || {
    id, kind: 'tournament_reminder', matchId, runAt, status: 'PENDING', createdAt: Date.now(),
  }, undefined, false);
}

async function tournamentCreated(id, m) {
  if (!m || !m.matchId || !m.title || !Number(m.startTime) || String(m.status).toLowerCase() !== 'upcoming') return;
  const code = matchCode(id, m);
  const title = '🏆 New Tournament Available!';
  const body = `🏆 eSport Arena mein ek naya Tournament available hai!\n\n🆔 Match ID: ${code}\n🎮 Tournament: ${matchName(m)}\n📌 Status: UPCOMING\n⏰ Start Time: ${new Date(Number(m.startTime)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}\n💰 Entry Fee: ${money(m.entryFee)}\n🏆 Prize Pool: ${money(m.prizePool)}\n\n🔥 Jaldi App open karein aur Tournament join karein!`;
  await notifyOnce(`tournament_created_${id}`, { target: 'all', title, body, eventType: 'tournament_created', matchId: code });
  await queueReminder(id, m);
}

async function processQueue() {
  const snap = await db.ref('notificationQueue').get();
  const jobs = snap.val() || {};
  const now = Date.now();
  for (const [id, job] of Object.entries(jobs)) {
    if (!job || job.status !== 'PENDING' || Number(job.runAt) > now) continue;
    const ref = db.ref(`notificationQueue/${id}`);
    const c = await ref.transaction(current => current && current.status === 'PENDING' ? { ...current, status: 'PROCESSING', startedAt: now } : undefined, undefined, false);
    if (!c.committed) continue;
    try {
      const mSnap = await db.ref(`matches/${job.matchId}`).get();
      const m = mSnap.val() || {};
      if (String(m.status).toLowerCase() !== 'upcoming') {
        await ref.update({ status: 'CANCELLED', finishedAt: Date.now() });
        continue;
      }
      await notifyOnce(id, {
        target: 'all', eventType: 'tournament_reminder', matchId: matchCode(job.matchId, m),
        title: '⏰ Tournament Starting Soon!',
        body: `⏰ Aapka Tournament jald hi start hone wala hai!\n\n🆔 Match ID: ${matchCode(job.matchId, m)}\n📌 Status: UPCOMING\n⏰ Start Time: ${new Date(Number(m.startTime)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}\n\n🔥 Ready ho jaiye aur eSport Arena App open karein!`,
      });
      await ref.update({ status: 'SENT', finishedAt: Date.now() });
    } catch (e) {
      const attempts = Number(job.attempts || 0) + 1;
      await ref.update({ status: attempts >= 5 ? 'FAILED' : 'PENDING', attempts, runAt: Date.now() + Math.min(15, attempts) * 60000, lastError: safe(e.message, 160) });
    }
  }
}

function snapshotValue(s) { return s && s.val ? s.val() || {} : {}; }

async function handleMatchChange(id, before, after) {
  const oldStatus = String(before.status || '').toLowerCase();
  const status = String(after.status || '').toLowerCase();
  const code = matchCode(id, after);
  if (oldStatus !== status) {
    if (status === 'ongoing' || status === 'live') {
      await cancelReminders(id);
      await notifyOnce(`match_live_${id}`, { target: 'all', eventType: 'match_live', matchId: code,
        title: '🔥 Tournament is LIVE Now!',
        body: `🔥 Aapka Tournament ab LIVE ho gaya hai!\n\n🆔 Match ID: ${code}\n🎮 Tournament: ${matchName(after)}\n📌 Status: LIVE\n\n🎯 Match details check karne ke liye eSport Arena App open karein!` });
    } else if (status === 'completed') {
      await cancelReminders(id);
      await notifyOnce(`match_completed_${id}`, { target: 'all', eventType: 'match_completed', matchId: code,
        title: '✅ Match Successfully Completed!',
        body: `✅ Match successfully complete ho gaya hai!\n\n🆔 Match ID: ${code}\n🎮 Tournament: ${matchName(after)}\n📌 Status: COMPLETED\n\n🎮 eSport Arena ke saath khelne ke liye Thank You!` });
    } else if (status === 'cancelled') {
      let refund = { refunded: 0, players: 0 };
      try { refund = await refundCancelledMatch(id, after); }
      catch (e) { console.error(`[NotifyBot] Refund failed for cancelled match ${id}:`, e.message); }
      const uids = await joinedUids(id);
      await notifyOnce(`match_cancelled_${id}`, { target: 'uids', uids, eventType: 'match_cancelled', matchId: code,
        title: '❌ Tournament Cancelled & Refund Processed!', body: `❌ Aapka Tournament cancel kar diya gaya hai!\n\n🆔 Match ID: ${code}\n🎮 Tournament: ${matchName(after)}\n📌 Status: CANCELLED\n💰 Entry fee refund players: ${refund.players}\n\n✅ Refund aapke deposited wallet balance me add kar diya gaya hai.` });
      await cancelReminders(id);
    }
  }
  if (before.resultDeclared !== true && after.resultDeclared === true) {
    const uids = await joinedUids(id);
    await notifyOnce(`result_published_${id}`, { target: 'uids', uids, eventType: 'result_published', matchId: code,
      title: '🏆 Match Result Announced!',
      body: `🏆 Match ka Result publish ho gaya hai!\n\n🆔 Match ID: ${code}\n🎮 Tournament: ${matchName(after)}\n📌 Status: RESULT DECLARED\n\n🥇 Apna Result aur Prize Money check karne ke liye eSport Arena App open karein!` });
  }
}

async function handleRoomChange(id, room) {
  const roomId = safe(room.roomId, 80), roomPass = safe(room.roomPass, 80);
  if (!roomId || !roomPass) return;
  const hash = crypto.createHash('sha256').update(`${roomId}:${roomPass}`).digest('hex').slice(0, 16);
  const uids = await joinedUids(id);
  if (!uids.length) return;
  await notifyOnce(`room_details_${id}_${hash}`, { target: 'uids', uids, eventType: 'room_details', matchId: id,
    title: '🎮 Room Details Available!',
    body: `🎮 Aapke Match ki Room Details available hain!\n\n🆔 Match ID: ${id}\n🏠 Room ID: ${roomId}\n🔐 Password: ${roomPass}\n\n⚡ Match start hone se pehle Room join kar lein!`, sensitive: true });
}

async function handleDeposit(id, before, after) {
  if (before.status === after.status) return;
  const uid = safe(after.uid, 128); if (!uid) return;
  const status = String(after.status || '').toLowerCase();
  let title, body;
  if (status === 'pending') { title = '⏳ Deposit Verification in Progress!'; body = `⏳ Aapka Deposit Request receive ho gaya hai!\n\n💰 Amount: ${money(after.amount)}\n📌 Status: PENDING\n\n🔍 Aapke Payment ki verification chal rahi hai.`; }
  else if (status === 'approved' || status === 'success') { title = '💰 Deposit Successful!'; body = `💰 Aapka Deposit successfully verify ho gaya hai!\n\n💵 Amount: ${money(after.amount)}\n📌 Status: SUCCESS\n\n✅ Aapki amount Wallet mein add kar di gayi hai!`; }
  else if (status === 'rejected' || status === 'failed') { title = '❌ Deposit Request Rejected!'; body = `❌ Aapka Deposit Request approve nahi hua!\n\n💰 Amount: ${money(after.amount)}\n📌 Status: REJECTED\n📝 Reason: ${safe(after.reviewNote || after.reason || 'Please contact support', 120)}\n\n📞 Help ke liye Support se contact karein.`; }
  else return;
  await notifyOnce(`deposit_${status}_${id}`, { target: 'uids', uids: [uid], eventType: `deposit_${status}`, title, body });
}

async function handleWithdrawal(id, before, after) {
  if (before.status === after.status) return;
  const uid = safe(after.uid, 128); if (!uid) return;
  const status = String(after.status || '').toLowerCase();
  let title, body;
  if (status === 'pending') { title = '⏳ Withdrawal Request Received!'; body = `⏳ Aapka Withdrawal Request receive ho gaya hai!\n\n💰 Amount: ${money(after.amount)}\n📌 Status: PENDING\n\n🔍 Admin verification complete hone tak wait karein.`; }
  else if (status === 'paid') { title = '💸 Withdrawal Payment Completed!'; body = `💸 Aapka Withdrawal Payment complete ho gaya hai!\n\n💰 Amount: ${money(after.amount)}\n📌 Status: PAID\n\n✅ Aapka Payment successfully process ho gaya hai!`; }
  else if (status === 'rejected') { title = '❌ Withdrawal Request Rejected!'; body = `❌ Aapka Withdrawal Request reject kar diya gaya hai!\n\n💰 Amount: ${money(after.amount)}\n📌 Status: REJECTED\n\n↩️ Aapki amount Wallet mein return kar di gayi hai.`; }
  else if (status === 'approved') { title = '✅ Withdrawal Approved!'; body = `✅ Aapka Withdrawal Request approve ho gaya hai!\n\n💰 Amount: ${money(after.amount)}\n📌 Status: APPROVED\n\n💸 Payment Process jald hi start hoga!`; }
  else return;
  await notifyOnce(`withdrawal_${status}_${id}`, { target: 'uids', uids: [uid], eventType: `withdrawal_${status}`, title, body });
}


function persistedState(mapName, value) {
  if (mapName === 'rooms') {
    const roomHash = crypto.createHash('sha256').update(`${safe(value.roomId, 80)}:${safe(value.roomPass, 80)}`).digest('hex');
    return { roomHash, updatedAt: Date.now() };
  }
  if (mapName === 'matches') return { status: String(value.status || ''), resultDeclared: value.resultDeclared === true, createdAt: Number(value.createdAt || 0), matchId: safe(value.matchId, 40) };
  if (mapName === 'deposits' || mapName === 'withdrawals') return { status: String(value.status || ''), ts: Number(value.ts || 0), uid: safe(value.uid, 128), amount: Number(value.amount || 0) };
  return { updatedAt: Date.now() };
}

async function savePersistentState(mapName, id, value) {
  await db.ref(`notificationBotState/snapshots/${mapName}/${id}`).set(persistedState(mapName, value));
}

async function reconcilePersistentState() {
  const lastRef = db.ref('notificationBotState/lastSeenAt');
  const lastSnap = await lastRef.get();
  const lastSeen = Number(lastSnap.val() || 0);
  const now = Date.now();
  const [matchesSnap, roomsSnap, depositsSnap, withdrawalsSnap] = await Promise.all([
    db.ref('matches').get(), db.ref('rooms').get(), db.ref('deposits').get(), db.ref('withdrawals').get(),
  ]);
  const groups = [
    ['matches', matchesSnap], ['rooms', roomsSnap], ['deposits', depositsSnap], ['withdrawals', withdrawalsSnap],
  ];
  if (!lastSeen) {
    for (const [name, snap] of groups) {
      const values = {};
      snap.forEach(child => {
        const value = snapshotValue(child);
        values[child.key] = persistedState(name, value);
      });
      if (Object.keys(values).length) await db.ref(`notificationBotState/snapshots/${name}`).update(values);
    }
    await lastRef.set(now);
    console.log('[NotifyBot] Initial Firebase baseline saved; पुराने records पर bulk push नहीं भेजा गया।');
    return;
  }
  const processGroup = async (name, snap) => {
    const entries = [];
    snap.forEach(child => entries.push([child.key, snapshotValue(child)]));
    for (const [id, value] of entries) {
      const stateRef = db.ref(`notificationBotState/snapshots/${name}/${id}`);
      const oldStateSnap = await stateRef.get();
      const oldState = oldStateSnap.val();
      if (name === 'matches') {
        if (oldState) {
          if (oldState.status !== String(value.status || '') || oldState.resultDeclared !== (value.resultDeclared === true))
            await handleMatchChange(id, { status: oldState.status, resultDeclared: oldState.resultDeclared }, value);
        } else if (Number(value.createdAt || 0) > lastSeen) {
          if (String(value.status || '').toLowerCase() === 'upcoming') await tournamentCreated(id, value);
          else await handleMatchChange(id, { status: 'upcoming', resultDeclared: false }, value);
        }
      } else if (name === 'rooms') {
        const current = persistedState('rooms', value);
        if (((oldState && oldState.roomHash !== current.roomHash) || (!oldState && Number(value.updatedAt || 0) > lastSeen)) && value.roomId && value.roomPass) await handleRoomChange(id, value);
      } else if (name === 'deposits') {
        if (oldState && oldState.status !== String(value.status || '')) await handleDeposit(id, oldState, value);
        else if (!oldState && Number(value.ts || 0) > lastSeen) await handleDeposit(id, {}, value);
      } else if (name === 'withdrawals') {
        if (oldState && oldState.status !== String(value.status || '')) await handleWithdrawal(id, oldState, value);
        else if (!oldState && Number(value.ts || 0) > lastSeen) await handleWithdrawal(id, {}, value);
      }
      await stateRef.set(persistedState(name, value));
    }
  };
  for (const [name, snap] of groups) await processGroup(name, snap);
  await lastRef.set(now);
}

async function reconcileCancelledRefunds() {
  const snap = await db.ref('matches').get();
  const jobs = Object.entries(snap.val() || {})
    .filter(([, value]) => String(value && value.status || '').toLowerCase() === 'cancelled')
    .map(([id, value]) => refundCancelledMatch(id, value).catch(e =>
      console.error(`[NotifyBot] Cancelled refund reconciliation failed for ${id}:`, e.message)));
  await Promise.all(jobs);
}

async function attachChildWatcher(path, mapName, onAdded, onChanged) {
  const base = db.ref(path);
  const initial = await base.get();
  initial.forEach(child => previous[mapName].set(child.key, snapshotValue(child)));
  base.on('child_added', async child => {
    const id = child.key, value = snapshotValue(child);
    if (previous[mapName].has(id)) return;
    previous[mapName].set(id, value);
    try { await onAdded(id, value); await savePersistentState(mapName, id, value); } catch (e) { console.error(`[NotifyBot] ${path} added event failed`, e.message); }
  }, e => console.error(`[NotifyBot] ${path} listener`, e.message));
  base.on('child_changed', async child => {
    const id = child.key, value = snapshotValue(child), old = previous[mapName].get(id) || {};
    previous[mapName].set(id, value);
    try { await onChanged(id, old, value); await savePersistentState(mapName, id, value); } catch (e) { console.error(`[NotifyBot] ${path} changed event failed`, e.message); }
  }, e => console.error(`[NotifyBot] ${path} listener`, e.message));
}

async function telegram(method, body) {
  if (!NOTIFICATION_BOT_TOKEN) throw new Error('NOTIFICATION_BOT_TOKEN is not configured');
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${NOTIFICATION_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(35000),
    });
  } catch (e) {
    throw new Error(`Telegram network request failed: ${e.message}`);
  }
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || `Telegram HTTP ${response.status}`);
  return data.result;
}

async function telegramReply(chatId, text) {
  return telegram('sendMessage', { chat_id: chatId, text: messageText(text, 3900), disable_web_page_preview: true });
}

async function handleTelegramUpdate(update) {
  const msg = update.message;
  if (!msg || !msg.text || !msg.from) return;
  const chatId = msg.chat.id;
  if (msg.chat.type !== 'private') return;
  const sender = String(msg.from.id);
  if (!ADMIN_IDS.has(sender)) return telegramReply(chatId, 'यह Bot केवल अधिकृत Admin के लिए है।');
  const [command, ...args] = msg.text.trim().split(/\s+/);
  const cmd = command.split('@')[0].toLowerCase();
  if (cmd === '/start' || cmd === '/help') {
    return telegramReply(chatId, `नमस्ते! ${BRAND} Notification Bot तैयार है।\n/status - Bot की स्थिति\n/health - Firebase/Telegram जाँच\n/test PLAYER_UID - किसी एक Player को टेस्ट Push\n/logs - हाल के Notification Logs\n/help - सहायता`);
  }
  if (cmd === '/status') {
    const q = await db.ref('notificationQueue').get();
    const pending = Object.values(q.val() || {}).filter(x => x && x.status === 'PENDING').length;
    return telegramReply(chatId, `Bot: चालू\nFirebase: जुड़ा हुआ\nFCM: तैयार\nPending Reminders: ${pending}\nसमय क्षेत्र: Asia/Kolkata`);
  }
  if (cmd === '/health') {
    const h = await lib.deepCheck();
    return telegramReply(chatId, `Backend/Firebase जाँच पूरी।\n${JSON.stringify(h).slice(0, 2500)}`);
  }
  if (cmd === '/test') {
    const uid = safe(args[0], 128);
    if (!uid) return telegramReply(chatId, 'उपयोग: /test PLAYER_UID\nयह केवल दिए गए Player को टेस्ट Push भेजेगा।');
    const result = await sendPayload({ target: 'uids', uids: [uid], title: '🔔 eSport Arena Test Notification!', body: '🔔 eSport Arena Notification System Active hai!\n\n✅ Aapka Push Notification System successfully work kar raha hai.\n\n🚀 Aapko eSport Arena ke Latest Notifications milte rahenge!', eventType: 'telegram_test' });
    return telegramReply(chatId, `Test Push अनुरोध पूरा। FCM Accepted: ${result.accepted}, Failed: ${result.failed}`);
  }
  if (cmd === '/logs') {
    const s = await db.ref('notificationHistory').orderByChild('createdAt').limitToLast(8).get();
    const rows = [];
    s.forEach(c => { const x = c.val() || {}; rows.push(`${x.status || '-'} | ${x.eventType || '-'} | ${x.title || '-'}`); });
    return telegramReply(chatId, rows.length ? rows.reverse().join('\n').slice(0, 3500) : 'अभी कोई Notification Log नहीं है।');
  }
  return telegramReply(chatId, 'कमांड समझ नहीं आया। /help भेजें।');
}

async function telegramPollLoop() {
  if (polling || !NOTIFICATION_BOT_TOKEN || !ADMIN_IDS.size) return;
  polling = true;
  while (started) {
    try {
      const updates = await telegram('getUpdates', { offset: telegramOffset, timeout: 25, allowed_updates: ['message'] });
      for (const update of updates) {
        telegramOffset = Math.max(telegramOffset, Number(update.update_id) + 1);
        try { await handleTelegramUpdate(update); } catch (e) { console.error('[NotifyBot] Telegram command failed', e.message); }
      }
    } catch (e) {
      console.error('[NotifyBot] Telegram polling error', e.message);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
  polling = false;
}

async function start() {
  if (started || !ENABLED) return;
  started = true;
  try {
    await attachChildWatcher('matches', 'matches', async (id, value) => {
      if (String(value.status || '').toLowerCase() === 'upcoming') await tournamentCreated(id, value);
      else await handleMatchChange(id, { status: 'upcoming', resultDeclared: false }, value);
    }, handleMatchChange);
    await attachChildWatcher('rooms', 'rooms', handleRoomChange, async (id, before, after) => {
      if (before.roomId !== after.roomId || before.roomPass !== after.roomPass) await handleRoomChange(id, after);
    });
    await attachChildWatcher('deposits', 'deposits', async (id, value) => handleDeposit(id, {}, value), handleDeposit);
    await attachChildWatcher('withdrawals', 'withdrawals', async (id, value) => handleWithdrawal(id, {}, value), handleWithdrawal);
    await reconcilePersistentState().catch(e => console.error('[NotifyBot] initial reconcile', e.message));
    reconcileCancelledRefunds().catch(e => console.error('[NotifyBot] initial refund reconciliation', e.message));
    schedulerTimer = setInterval(() => processQueue().catch(e => console.error('[NotifyBot] scheduler', e.message)), 15000);
    reconcileTimer = setInterval(() => {
      processQueue().catch(e => console.error('[NotifyBot] queue recovery', e.message));
      reconcilePersistentState().catch(e => console.error('[NotifyBot] event reconciliation', e.message));
      reconcileCancelledRefunds().catch(e => console.error('[NotifyBot] refund reconciliation', e.message));
    }, POLL_MS);
    telegramPollLoop().catch(e => console.error('[NotifyBot] Telegram loop', e.message));
    console.log('[NotifyBot] eSport Arena notification worker started');
  } catch (e) {
    started = false;
    console.error('[NotifyBot] startup failed', e);
  }
}

function stop() {
  started = false;
  if (schedulerTimer) clearInterval(schedulerTimer);
  if (reconcileTimer) clearInterval(reconcileTimer);
  for (const path of ['matches', 'rooms', 'deposits', 'withdrawals']) db.ref(path).off();
}

module.exports = { start, stop, notifyOnce, sendPayload, BRAND };
