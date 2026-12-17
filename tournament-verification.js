'use strict';
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const lib = require('./lib');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 3 },
  fileFilter: (req, file, cb) => cb(
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype) ? null : new Error('Only JPG, PNG or WEBP screenshots are accepted'),
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)
  ),
});
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });
const HASH_PATH = 'tournamentVerification/hashIndex';
const SUB_PATH = 'tournamentVerification/submissions';
const RULE_PATH = 'tournamentVerification/rules';

function cleanText(v, max = 100) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
function parseOcrHints(text) {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const killNumbers = [];
  for (const line of lines) {
    const m = line.match(/(?:kill(?:s)?|eliminations?)\D{0,12}(\d{1,2})/i) ||
      line.match(/(\d{1,2})\D{0,8}(?:kill(?:s)?|eliminations?)/i);
    if (m) killNumbers.push(Number(m[1]));
  }
  const placement = text.match(/(?:rank|placement|position)\D{0,12}(\d{1,2})/i);
  return { detectedKillNumbers: [...new Set(killNumbers)].slice(0, 50),
    detectedPlacement: placement ? Number(placement[1]) : null,
    booyahTextDetected: /\bbooyah\b/i.test(text), lines: lines.slice(0, 100) };
}
async function runOcr(buffer) {
  try {
    const Tesseract = require('tesseract.js');
    const result = await Tesseract.recognize(buffer, 'eng');
    const text = (result?.data?.text || '').slice(0, 12000);
    return { available: true, text, hints: parseOcrHints(text) };
  } catch (e) {
    console.error('Tournament OCR unavailable:', e.message);
    return { available: false, text: '', hints: parseOcrHints(''), note: 'OCR unavailable; admin must inspect manually.' };
  }
}
function fail(res, e) { return res.status(e.status || 500).json({ success: false, error: e.code || 'server_error', message: e.message || 'Server error' }); }
async function requireAdmin(req, res) {
  try { return await lib.verifyAdmin(req.headers.authorization, 'tournament_verify'); }
  catch (e) { fail(res, e); return null; }
}
function validateRules(input) {
  const r = input || {};
  const killPoints = Number(r.killPoints);
  const booyahBonus = Number(r.booyahBonus || 0);
  const placementPoints = r.placementPoints || {};
  if (!Number.isFinite(killPoints) || killPoints < 0 || killPoints > 10000 ||
      !Number.isFinite(booyahBonus) || booyahBonus < 0 || booyahBonus > 100000 ||
      typeof placementPoints !== 'object' || Array.isArray(placementPoints))
    throw Object.assign(new Error('Invalid rules. Provide killPoints, booyahBonus and placementPoints.'), { status: 400, code: 'invalid_rules' });
  const cleanPlacement = {};
  for (const [k, v] of Object.entries(placementPoints)) {
    const place = Number(k), points = Number(v);
    if (!Number.isInteger(place) || place < 1 || place > 100 || !Number.isFinite(points) || points < 0 || points > 100000)
      throw Object.assign(new Error('Placement points must use positions 1-100 and non-negative point values.'), { status: 400, code: 'invalid_rules' });
    cleanPlacement[String(place)] = points;
  }
  return { killPoints, booyahBonus, placementPoints: cleanPlacement };
}
function buildDistribution(players, rules, mode) {
  if (!Array.isArray(players) || !players.length || players.length > 100)
    throw Object.assign(new Error('Provide 1-100 manually verified player rows.'), { status: 400, code: 'players_required' });
  const seen = new Set();
  const rows = players.map((p) => {
    const uid = cleanText(p.uid, 128), nickname = cleanText(p.nickname, 60);
    const kills = Number(p.kills), placement = Number(p.placement);
    const booyah = p.booyah === true;
    if (!uid || !Number.isInteger(kills) || kills < 0 || kills > 99 ||
        !Number.isInteger(placement) || placement < 1 || placement > 100)
      throw Object.assign(new Error('Each row needs UID, valid kills and placement.'), { status: 400, code: 'invalid_player_rows' });
    if (seen.has(uid)) throw Object.assign(new Error(`Duplicate UID in submitted rows: ${uid}`), { status: 400, code: 'duplicate_uid' });
    seen.add(uid);
    const killScore = kills * rules.killPoints;
    const placementScore = Number(rules.placementPoints[String(placement)] || 0);
    const booyahScore = booyah ? rules.booyahBonus : 0;
    const totalPoints = killScore + placementScore + booyahScore;
    const reasons = [];
    reasons.push(`${kills} kills × ${rules.killPoints} = ${killScore} points`);
    reasons.push(`Placement ${placement} = ${placementScore} points`);
    reasons.push(booyah ? `Booyah bonus = ${booyahScore} points` : 'No Booyah bonus: player/team was not marked Booyah');
    reasons.push(totalPoints > 0 ? `Eligible: total ${totalPoints} points under the configured rules` : 'No points: no kill, placement or Booyah points under the configured rules');
    return { uid, nickname, kills, placement, booyah, killPoints: killScore,
      placementPoints: placementScore, booyahPoints: booyahScore, totalPoints,
      rewardAmount: null, rewardReason: reasons.join('; ') };
  });
  const totalPoints = rows.reduce((s, p) => s + p.totalPoints, 0);
  return { mode, rules, players: rows, totalPoints,
    playersWithPoints: rows.filter(p => p.totalPoints > 0).length,
    playersWithoutPoints: rows.filter(p => p.totalPoints === 0).length,
    distributionStatus: 'PREVIEW_ONLY' };
}

// Player uploads one complete scoreboard. OCR remains advisory; it cannot authenticate a game result.
router.post('/submit', limiter,
  async (req, res, next) => { try { req.user = await lib.verifyPlayer(req.headers.authorization); next(); } catch (e) { fail(res, e); } },
  (req, res, next) => upload.single('file')(req, res, e => e ? res.status(e.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ success: false, error: 'invalid_upload', message: e.message }) : next()),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ success: false, error: 'no_file' });
      const tournamentId = cleanText(req.body.tournamentId, 80);
      const mode = cleanText(req.body.mode, 10).toUpperCase();
      if (!tournamentId || !['SOLO', 'DUO', 'SQUAD'].includes(mode))
        return res.status(400).json({ success: false, error: 'invalid_tournament_or_mode' });
      const sha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
      const hashRef = lib.db.ref(`${HASH_PATH}/${sha256}`);
      const existing = await hashRef.get();
      if (existing.exists()) return res.status(409).json({ success: false, error: 'duplicate_screenshot', submissionId: existing.val().submissionId });
      const ocr = await runOcr(req.file.buffer);
      const id = crypto.randomBytes(12).toString('hex');
      const record = { submissionId: id, tournamentId, mode, playerUid: req.user.uid,
        imageSha256: sha256, mimeType: req.file.mimetype, imageBase64: req.file.buffer.toString('base64'),
        ocr, status: 'PENDING_ADMIN_REVIEW', submittedAt: Date.now(),
        verificationNotes: ['OCR is advisory, not proof.', 'SHA-256 only detects byte-identical duplicates; edited copies may evade detection.'] };
      await lib.db.ref(`${SUB_PATH}/${id}`).set(record);
      await hashRef.set({ submissionId: id, tournamentId, playerUid: req.user.uid, createdAt: Date.now() });
      res.status(201).json({ success: true, submissionId: id, status: record.status, ocrAvailable: ocr.available, extractedHints: ocr.hints });
    } catch (e) { fail(res, e); }
  });

// Admin list includes pending review and awaiting show/not-show decision; hides image bytes.
router.get('/admin/submissions', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const snap = await lib.db.ref(SUB_PATH).limitToLast(150).get();
    const rows = snap.exists() ? Object.values(snap.val()) : [];
    res.json({ success: true, submissions: rows.filter(x => !['PUBLISHED', 'HIDDEN', 'REJECTED'].includes(x.status))
      .map(({ imageBase64, ...x }) => x) });
  } catch (e) { fail(res, e); }
});
router.get('/admin/submissions/:id/image', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const snap = await lib.db.ref(`${SUB_PATH}/${cleanText(req.params.id, 40)}`).get();
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'not_found' });
    const row = snap.val(); res.set('Cache-Control', 'no-store').type(row.mimeType || 'image/jpeg').send(Buffer.from(row.imageBase64, 'base64'));
  } catch (e) { fail(res, e); }
});

// Admin defines the exact event rules once. Rules are stored separately per tournament ID.
router.put('/admin/tournaments/:tournamentId/rules', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const tournamentId = cleanText(req.params.tournamentId, 80);
    const mode = cleanText(req.body?.mode, 10).toUpperCase();
    if (!tournamentId || !['SOLO', 'DUO', 'SQUAD'].includes(mode)) return res.status(400).json({ success: false, error: 'invalid_tournament_or_mode' });
    const rules = validateRules(req.body?.rules);
    const data = { tournamentId, mode, rules, updatedAt: Date.now(), updatedBy: admin.uid };
    await lib.db.ref(`${RULE_PATH}/${tournamentId}/${mode}`).set(data);
    res.json({ success: true, ...data });
  } catch (e) { fail(res, e); }
});

// Admin enters/confirms scoreboard rows. Backend computes transparent point-by-point reasons and total distribution preview.
router.post('/admin/submissions/:id/preview', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const id = cleanText(req.params.id, 40);
    const ref = lib.db.ref(`${SUB_PATH}/${id}`), snap = await ref.get();
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'not_found' });
    const row = snap.val();
    if (!['PENDING_ADMIN_REVIEW', 'AWAITING_ADMIN_DECISION'].includes(row.status))
      return res.status(409).json({ success: false, error: 'wrong_status', status: row.status });
    const rulesSnap = await lib.db.ref(`${RULE_PATH}/${row.tournamentId}/${row.mode}`).get();
    const rules = req.body?.rules ? validateRules(req.body.rules) : (rulesSnap.exists() ? rulesSnap.val().rules : null);
    if (!rules) return res.status(400).json({ success: false, error: 'rules_not_configured', message: 'Set tournament rules first.' });
    const distribution = buildDistribution(req.body?.players, rules, row.mode);
    const previewId = crypto.randomBytes(10).toString('hex');
    const preview = { previewId, createdAt: Date.now(), createdBy: admin.uid, ...distribution };
    await ref.update({ status: 'AWAITING_ADMIN_DECISION', distributionPreview: preview });
    res.json({ success: true, submissionId: id, status: 'AWAITING_ADMIN_DECISION',
      adminRequest: { title: 'Final tournament result approval', actions: ['SHOW_RESULT', 'NOT_SHOW_RESULT'],
        message: 'Review each player reason and total points, then choose whether to show the result.' },
      preview });
  } catch (e) { fail(res, e); }
});

// Admin's explicit SHOW / NOT SHOW click. SHOW finalizes the result ledger once; NOT SHOW hides it.
router.post('/admin/submissions/:id/final-decision', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  try {
    const id = cleanText(req.params.id, 40);
    const action = cleanText(req.body?.action, 30).toUpperCase();
    if (!['SHOW_RESULT', 'NOT_SHOW_RESULT'].includes(action)) return res.status(400).json({ success: false, error: 'invalid_action' });
    const ref = lib.db.ref(`${SUB_PATH}/${id}`);
    const tx = await ref.transaction(current => {
      if (!current || current.status !== 'AWAITING_ADMIN_DECISION' || !current.distributionPreview) return;
      const now = Date.now();
      if (action === 'SHOW_RESULT') {
        current.status = 'PUBLISHED';
        current.finalResult = { ...current.distributionPreview, distributionStatus: 'FINALIZED_RECORDED_NOT_PAID', finalizedAt: now, finalizedBy: admin.uid };
      } else {
        current.status = 'HIDDEN';
        current.finalResult = { distributionStatus: 'NOT_DISTRIBUTED', finalizedAt: now, finalizedBy: admin.uid };
      }
      current.adminDecision = { action, decidedAt: now, decidedBy: admin.uid };
      return current;
    });
    if (!tx.committed) return res.status(409).json({ success: false, error: 'decision_already_made_or_no_preview' });
    const final = tx.snapshot.val();
    res.json({ success: true, status: final.status, adminDecision: final.adminDecision,
      finalResult: final.finalResult,
      message: action === 'SHOW_RESULT'
        ? 'Result is published and point/reward distribution is finalized in the verification ledger. Wallet payout is not connected in this add-on.'
        : 'Result has been marked NOT SHOW and no distribution was finalized.' });
  } catch (e) { fail(res, e); }
});

module.exports = { router };
