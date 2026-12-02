'use strict';

const crypto = require('crypto');
const express = require('express');
const lib = require('./lib');
const { ApiError } = require('./util');

const router = express.Router();
const db = lib.db;

function cleanCode(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24);
}
function validUid(value) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(String(value || ''));
}
function makeCode(uid, username) {
  const name = String(username || 'PLAYER').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'PLAYER';
  const suffix = crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 6).toUpperCase();
  return `${name}${suffix}`;
}
function makeShareLink(code) {
  const base = String(process.env.REFERRAL_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) throw new ApiError(503, 'referral_link_not_configured', 'Set REFERRAL_BASE_URL in Railway variables');
  return `${base}/?ref=${encodeURIComponent(code)}`;
}
async function getPlayer(req) {
  const identity = await lib.verifyPlayer(req.headers.authorization);
  let snap;
  try { snap = await db.ref(`users/${identity.uid}`).get(); }
  catch { throw new ApiError(503, 'firebase_error', 'Could not verify your account'); }
  if (!snap.exists()) throw new ApiError(403, 'forbidden', 'Player account not found');
  const user = snap.val() || {};
  if (user.banned === true || (user.role && user.role !== 'user'))
    throw new ApiError(403, 'forbidden', 'This account cannot use referrals');
  return { uid: identity.uid, user };
}
async function ensureReferralCode(uid, user) {
  let code = cleanCode(user.referralCode);
  if (!code) {
    code = makeCode(uid, user.username);
    let codeRef = db.ref(`referralCodes/${code.toLowerCase()}`);
    let claim = await codeRef.transaction(current => current || uid, undefined, false);
    if (claim.snapshot.val() !== uid) {
      code = `P${crypto.createHash('sha256').update(`${uid}:${Date.now()}`).digest('hex').slice(0, 12).toUpperCase()}`;
      codeRef = db.ref(`referralCodes/${code.toLowerCase()}`);
      await codeRef.transaction(current => current || uid, undefined, false);
    }
    await db.ref(`users/${uid}/referralCode`).transaction(current => current || code, undefined, false);
    const latest = await db.ref(`users/${uid}/referralCode`).get();
    code = cleanCode(latest.val() || code);
  } else {
    await db.ref(`referralCodes/${code.toLowerCase()}`).transaction(current => current || uid, undefined, false);
  }
  return code;
}

// GET /api/referrals/me — own code/link and referred-player earnings.
router.get('/me', async (req, res, next) => {
  try {
    const { uid, user } = await getPlayer(req);
    const code = await ensureReferralCode(uid, user);
    const snap = await db.ref(`referrals/${uid}`).get();
    const earnedItems = [];
    let totalEarned = 0;
    snap.forEach(child => {
      const row = child.val() || {};
      const amount = Number(row.rewardAmount || 0);
      if (row.status === 'paid' && Number.isFinite(amount)) totalEarned += amount;
      earnedItems.push({
        uid: child.key,
        username: String(row.username || 'Player').slice(0, 40),
        status: row.status === 'paid' ? 'paid' : 'pending',
        rewardAmount: Number.isFinite(amount) ? amount : 0,
        rewardedAt: Number(row.rewardedAt || 0),
      });
    });
    earnedItems.sort((a, b) => b.rewardedAt - a.rewardedAt);
    res.json({
      success: true,
      referralCode: code,
      referralLink: makeShareLink(code),
      referredCount: earnedItems.length,
      totalEarned: Math.round(totalEarned * 100) / 100,
      earnedItems,
    });
  } catch (e) { next(e); }
});

// POST /api/referrals/claim { code } — call once after Firebase signup/profile creation.
router.post('/claim', async (req, res, next) => {
  try {
    const { uid, user } = await getPlayer(req);
    const code = cleanCode(req.body && req.body.code);
    if (!code) throw new ApiError(400, 'invalid_referral_code', 'Referral code is required');
    if (user.referredBy || user.referralClaimed === true)
      return res.json({ success: true, alreadyClaimed: true });

    const refSnap = await db.ref(`referralCodes/${code.toLowerCase()}`).get();
    const referrerUid = String(refSnap.val() || '');
    if (!validUid(referrerUid)) throw new ApiError(404, 'referral_not_found', 'Referral code not found');
    if (referrerUid === uid) throw new ApiError(400, 'self_referral', 'You cannot use your own referral code');

    const claim = await db.ref(`users/${uid}`).transaction(current => {
      if (!current || current.referredBy || current.referralClaimed === true) return;
      current.referredBy = referrerUid;
      current.referralClaimed = true;
      current.referralCodeUsed = code;
      current.referralClaimedAt = Date.now();
      return current;
    }, undefined, false);
    const savedUser = claim.snapshot && claim.snapshot.val();
    if (!claim.committed && (!savedUser || savedUser.referredBy !== referrerUid))
      return res.json({ success: true, alreadyClaimed: true });

    await db.ref(`referrals/${referrerUid}/${uid}`).transaction(current => current || {
      uid,
      username: String((savedUser && savedUser.username) || user.username || 'Player').slice(0, 40),
      code,
      status: 'pending',
      rewardAmount: 0,
      createdAt: Date.now(),
    }, undefined, false);
    res.json({ success: true, claimed: true });
  } catch (e) { next(e); }
});

/**
 * Called internally by zapupi.js only after server-side provider verification
 * and successful wallet credit. Idempotent per referred player.
 */
async function processVerifiedDeposit(uid, orderId) {
  if (!validUid(uid) || !/^[A-Za-z0-9_-]{1,128}$/.test(String(orderId || '')))
    return { skipped: true, reason: 'invalid_input' };

  const userSnap = await db.ref(`users/${uid}`).get();
  const user = userSnap.val() || {};
  // Only the first ZapUPI deposit ever recorded by the current integration qualifies.
  if (user.firstZapupiDepositOrderId !== orderId || !user.referredBy || user.referralClaimed !== true)
    return { skipped: true, reason: 'not_first_referred_deposit' };

  const referrerUid = String(user.referredBy);
  if (!validUid(referrerUid) || referrerUid === uid) return { skipped: true, reason: 'invalid_referrer' };

  const settingsSnap = await db.ref('settings').get();
  const bonus = Math.round(Number((settingsSnap.val() || {}).referralBonus || 0) * 100) / 100;
  if (!Number.isFinite(bonus) || bonus <= 0) return { skipped: true, reason: 'bonus_disabled' };

  const referralRef = db.ref(`referrals/${referrerUid}/${uid}`);
  const referralSnap = await referralRef.get();
  if (!referralSnap.exists()) return { skipped: true, reason: 'referral_record_missing' };

  // Atomic wallet increment + per-player reward marker prevents double payment.
  const referrerRef = db.ref(`users/${referrerUid}`);
  const tx = await referrerRef.transaction(current => {
    if (!current || (current.role && current.role !== 'user')) return;
    const paid = current.referralRewardedUsers || {};
    if (paid[uid] === true) return;
    const balance = Number(current.deposited || 0);
    if (!Number.isFinite(balance) || balance < 0) return;
    current.deposited = Math.round((balance + bonus) * 100) / 100;
    paid[uid] = true;
    current.referralRewardedUsers = paid;
    return current;
  }, undefined, false);

  const marker = await referrerRef.child(`referralRewardedUsers/${uid}`).get();
  if (marker.val() !== true) {
    if (!tx.committed) return { skipped: true, reason: 'referrer_unavailable_or_already_rewarded' };
    throw new Error('Referral reward wallet update could not be confirmed');
  }

  const now = Date.now();
  const rewardId = `referral_${uid}`;
  const updates = {};
  updates[`referrals/${referrerUid}/${uid}/status`] = 'paid';
  updates[`referrals/${referrerUid}/${uid}/rewardAmount`] = bonus;
  updates[`referrals/${referrerUid}/${uid}/rewardedAt`] = now;
  updates[`referrals/${referrerUid}/${uid}/rewardId`] = rewardId;
  updates[`transactions/${referrerUid}/${rewardId}`] = {
    id: rewardId,
    type: 'referral_reward',
    amount: bonus,
    note: `Referral reward: ${String(user.username || 'Player').slice(0, 32)} first deposit`,
    ts: now,
    status: 'success',
  };
  await db.ref().update(updates);
  return { rewarded: true, referrerUid, amount: bonus };
}

module.exports = { router, processVerifiedDeposit };
