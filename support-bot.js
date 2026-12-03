'use strict';

const lib = require('./lib');
const db = lib.db;
const POLL_MS = Math.max(30000, Number(process.env.SUPPORT_BOT_POLL_MS || 45000));
const ENABLED = String(process.env.SUPPORT_BOT_ENABLED || 'false').toLowerCase() === 'true';
let timer = null;
let running = false;

const clean = v => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
function answer(text) {
  const q = clean(text).toLowerCase();
  if (/deposit|add coin|payment|upi|जमा/.test(q)) return 'Deposit ke liye Wallet → Add Money open karein. Payment complete hone ke baad verification hoti hai. Agar amount reflect na ho to transaction ID ke saath ticket me screenshot bhejein.';
  if (/withdraw|payout|निकाल|निकासी/.test(q)) return 'Withdrawal ke liye Wallet → Withdraw open karein. Sirf eligible winning balance withdraw ho sakta hai; admin verification ke baad payment process hota hai.';
  if (/tournament|match|join|slot|मैच/.test(q)) return 'Tournament join karne ke liye game select karke match open karein, available position choose karein aur in-game name submit karein. Match timing app ke detail page par dikhegi.';
  if (/refer|referral|promo|रेफर/.test(q)) return 'Referral code signup ke waqt Promo Code field me enter karein. Referral reward ki eligibility app ke current rules aur qualifying activity par depend karti hai.';
  if (/password|login|account|पासवर्ड/.test(q)) return 'Login issue me email/username aur password dobara check karein. Password bhool gaye hain to Reset Password option use karein. Account details yahan share na karein.';
  return 'Aapka message support team ko bhej diya gaya hai. Kripya transaction ID, match ID ya screenshot share karein; admin team aapko reply karegi.';
}

async function processTicket(uid, id, ticket) {
  const messages = ticket.messages || {};
  const rows = Object.values(messages).sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  const last = rows[rows.length - 1];
  if (!last || last.senderRole !== 'user') return;
  const replyId = `supportbot_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();
  const body = answer(last.body);
  await db.ref(`supportTickets/${uid}/${id}`).update({
    lastMessage: body, updatedAt: now,
    [`messages/${replyId}`]: { senderUid: 'support-bot', senderName: 'eSport Arena Support Bot', senderRole: 'support_bot', body, createdAt: now },
  });
}

async function scan() {
  if (!ENABLED || running) return;
  running = true;
  try {
    const snap = await db.ref('supportTickets').get();
    const jobs = [];
    snap.forEach(user => user.forEach(ticket => {
      const value = ticket.val() || {};
      if (String(value.status || 'open') !== 'closed') jobs.push(processTicket(user.key, ticket.key, value));
    }));
    await Promise.all(jobs);
    if (jobs.length) console.log(`[SupportBot] processed ${jobs.length} open ticket(s)`);
  } catch (e) { console.error('[SupportBot] scan failed:', e.message); }
  finally { running = false; }
}
function start() { if (!ENABLED || timer) return; scan(); timer = setInterval(scan, POLL_MS); console.log('[SupportBot] FAQ auto-reply worker active'); }
function stop() { if (timer) clearInterval(timer); timer = null; }
module.exports = { start, stop, scan };
