'use strict';
const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const lib = require('./lib');
const bot = require('./notification-bot');
const { ApiError } = require('./util');
const router = express.Router();
const db = lib.db;
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 25, standardHeaders: true, legacyHeaders: false });
const playerLimiter = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false });
const clean = (v, n = 1800) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const cleanBody = (v, n = 1800) => String(v ?? '').replace(/\r/g, '').split('\n').map(line => line.replace(/[\t ]+/g, ' ').trim()).join('\n').slice(0, n);

async function logManual(data) {
  const id = `manual_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
  await db.ref(`notificationHistory/${id}`).set({ id, ...data, createdAt: Date.now(), sentAt: Date.now(), updatedAt: Date.now() });
  return id;
}

router.post('/send', limiter, async (req, res, next) => {
  try {
    const actor = await lib.verifyAdmin(req.headers.authorization, 'notifications_send');
    const target = clean(req.body && req.body.target, 12);
    const title = clean(req.body && req.body.title, 100);
    const body = cleanBody(req.body && req.body.body, 1800);
    const image = clean(req.body && req.body.image, 1000);
    const matchId = clean(req.body && req.body.matchId, 128);
    const username = clean(req.body && req.body.username, 40).toLowerCase();
    if (!title) throw new ApiError(400, 'invalid_title', 'Notification title is required');
    if (!['all', 'match', 'user'].includes(target)) throw new ApiError(400, 'invalid_target', 'Invalid notification recipient');
    let result;
    if (target === 'all') {
      result = await bot.sendPayload({ target: 'all', title, body, image, eventType: 'manual_admin' });
    } else if (target === 'match') {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(matchId)) throw new ApiError(400, 'invalid_match', 'Choose a valid match');
      const snap = await db.ref(`matches/${matchId}/slots`).get();
      if (!snap.exists()) throw new ApiError(404, 'match_not_found', 'No joined players found for this match');
      const uids = [...new Set(Object.values(snap.val() || {}).map(x => clean(x && x.uid, 128)).filter(Boolean))];
      result = await bot.sendPayload({ target: 'uids', uids, title, body, image, eventType: 'manual_admin', matchId });
    } else {
      if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new ApiError(400, 'invalid_username', 'Enter a valid player username');
      const uidSnap = await db.ref(`referralCodes/${username}`).get();
      const uid = clean(uidSnap.val(), 128);
      if (!uid) throw new ApiError(404, 'player_not_found', 'Player not found');
      result = await bot.sendPayload({ target: 'uids', uids: [uid], title, body, image, eventType: 'manual_admin' });
    }
    const logId = await logManual({ eventType: 'manual_admin', title, recipientType: target, matchId: target === 'match' ? matchId : '', actorUid: actor.uid,
      status: result.failed ? 'PARTIALLY_FAILED' : 'SENT', accepted: result.accepted, failed: result.failed, attempted: result.attempted });
    res.json({ success: true, logId, ...result });
  } catch (e) { next(e); }
});

router.post('/player-event', playerLimiter, async (req, res, next) => {
  try {
    const identity = await lib.verifyPlayer(req.headers.authorization);
    const type = clean(req.body && req.body.type, 20);
    if (!['register', 'login'].includes(type)) throw new ApiError(400, 'invalid_event', 'Invalid player notification event');
    const profileSnap = await db.ref(`users/${identity.uid}`).get();
    const profile = profileSnap.val() || {};
    if (!profileSnap.exists() || profile.role !== 'user' || profile.banned === true) throw new ApiError(403, 'forbidden', 'Player account is not eligible');
    if (profile.pushEnabled === false || !profile.fcmToken) return res.json({ success: true, skipped: true, reason: 'push_disabled_or_token_missing' });
    let cooldownRef = null;
    if (type === 'login') {
      cooldownRef = db.ref(`notificationBotState/loginCooldown/${identity.uid}`);
      const tx = await cooldownRef.transaction(current => {
        const now = Date.now();
        if (current && now - Number(current.sentAt || 0) < 6 * 60 * 60 * 1000) return;
        return { sentAt: now, state: 'pending' };
      }, undefined, false);
      if (!tx.committed) return res.json({ success: true, skipped: true, reason: 'login_cooldown' });
    }
    const title = type === 'register' ? '🎉 Welcome to eSport Arena!' : '👋 Welcome Back to eSport Arena!';
    const body = type === 'register'
      ? '🎉 eSport Arena mein aapka swagat hai!\n\n✅ Aapka Account successfully create ho gaya hai.\n\n🏆 Tournaments join karein aur apna Gaming Journey start karein!'
      : '👋 eSport Arena mein aapka phir se swagat hai!\n\n✅ Aap successfully Login ho gaye hain.\n\n🔥 New Tournaments aur Latest Updates check karein!';
    try {
      const eventId = type === 'register' ? `register_${identity.uid}` : `login_${identity.uid}_${Date.now()}`;
      const result = await bot.notifyOnce(eventId, { target: 'uids', uids: [identity.uid], title, body, eventType: type });
      if (cooldownRef) await cooldownRef.update({ state: 'sent', sentAt: Date.now() });
      res.json({ success: true, ...result });
    } catch (sendError) {
      if (cooldownRef) await cooldownRef.remove().catch(() => {});
      throw sendError;
    }
  } catch (e) { next(e); }
});

router.get('/logs', limiter, async (req, res, next) => {
  try {
    await lib.verifyAdmin(req.headers.authorization, 'notifications_send');
    const snap = await db.ref('notificationHistory').orderByChild('createdAt').limitToLast(50).get();
    const rows = [];
    snap.forEach(child => { const x = child.val() || {}; rows.push({ id: child.key, eventType: x.eventType, title: x.title, recipientType: x.recipientType, matchId: x.matchId, status: x.status, accepted: x.accepted, failed: x.failed, createdAt: x.createdAt, sentAt: x.sentAt, error: x.error }); });
    res.json({ success: true, items: rows.reverse() });
  } catch (e) { next(e); }
});

module.exports = { router };
