'use strict';

/**
 * eSports Support Bot - drop-in replacement for the old FAQ worker.
 * Keeps the old module interface: start(), stop(), scan().
 * Uses the existing ./lib Firebase connection and existing ZapUPI variables.
 * Enable only with SUPPORT_BOT_ENABLED=true.
 */

const crypto = require('crypto');
const lib = require('./lib');
const db = lib.db;

const ENABLED = String(process.env.SUPPORT_BOT_ENABLED || 'false').toLowerCase() === 'true';
const BOT_UID = 'support-bot';
const BOT_NAME = 'eSports Support Bot';
const ZAPUPI_API = 'https://pay.zapupi.com/api';
const LOCAL_ORDER = /^M4ZAP-[A-F0-9]{24}$/i;
const MAX_MESSAGES = 12;
const pendingJobs = new Map();
let listener = null;
let running = false;

const clean = (value, max = 700) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const lower = value => clean(value).toLowerCase();
const messageRows = messages => Object.values(messages || {}).filter(Boolean).sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
const apiKey = () => String(process.env.ZAPUPI_API_KEY || '').replace(/^("|')(.*)\1$/, '$2').trim();

function detectIntent(text) {
  const q = lower(text);
  if (/deposit|add money|payment|upi|paytm|gpay|phonepe|जमा|पेमेंट|डिपॉजिट/.test(q)) return 'deposit';
  if (/withdraw|withdrawal|payout|cash.?out|निकाल|निकासी|विथड्रॉ/.test(q)) return 'withdrawal';
  if (/tournament|match|room id|slot|join|मैच|टूर्नामेंट/.test(q)) return 'match';
  if (/refer|referral|promo|coupon|रेफर|प्रोमो/.test(q)) return 'referral';
  if (/password|login|otp|account|sign.?in|पासवर्ड|लॉगिन|ओटीपी/.test(q)) return 'account';
  return 'general';
}

function isConfirmation(text) {
  return /^(yes|haan|ha|ok|okay|kar do|credit kar do|add kar do|कर दो|क्रेडिट कर दो|जमा कर दो|हां|हाँ)\b/i.test(clean(text));
}

async function read(path) {
  try {
    const snap = await db.ref(path).get();
    return snap.exists() ? snap.val() : null;
  } catch (error) {
    console.warn(`[eSports Support Bot] Firebase read skipped ${path}: ${error.message}`);
    return null;
  }
}

async function latestForUser(root, uid) {
  try {
    const snap = await db.ref(root).orderByChild('uid').equalTo(uid).limitToLast(10).get();
    const entries = Object.entries(snap.val() || {}).sort((a, b) => Number(a[1]?.updatedAt || a[1]?.ts || 0) - Number(b[1]?.updatedAt || b[1]?.ts || 0));
    return entries.length ? { id: entries[entries.length - 1][0], record: entries[entries.length - 1][1] } : null;
  } catch (error) {
    console.warn(`[eSports Support Bot] Firebase query skipped ${root}: ${error.message}`);
    return null;
  }
}

function userName(profile) {
  const value = clean(profile?.username || profile?.displayName || '', 35);
  return value && !/^user\d*$/i.test(value) ? `${value}, ` : '';
}

function amount(order) {
  const value = Number(order?.amount);
  return Number.isFinite(value) && value > 0 ? `₹${value.toLocaleString('en-IN')}` : 'payment';
}

async function zapupiPost(endpoint, body) {
  if (!apiKey()) throw new Error('ZAPUPI_API_KEY is missing');
  const response = await fetch(`${ZAPUPI_API}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.status !== 'success') throw new Error('Payment status verification failed');
  return data.data;
}

function amountMatches(remote, order) {
  const expectedPaise = Number(order?.amountPaise);
  const orderPaise = Number(remote?.amount) * 100;
  const paidPaise = Number(remote?.pay_amount ?? remote?.amount) * 100;
  return Number.isSafeInteger(expectedPaise) && expectedPaise > 0 && Math.round(orderPaise) === expectedPaise && Math.round(paidPaise) === expectedPaise;
}

async function verifyPayment(orderId) {
  if (!LOCAL_ORDER.test(orderId)) return { status: 'not_found' };
  const order = await read(`zapupiPayments/${orderId}`);
  if (!order) return { status: 'not_found' };
  const marker = await read(`users/${order.uid}/zapupiCreditedOrders/${orderId}`);
  if (marker === true) return { status: 'credited', order };
  if (['failed', 'test', 'amount_mismatch'].includes(String(order.status))) return { status: order.status, order };

  const remote = await zapupiPost('order-status', { zap_key: apiKey(), order_id: String(order.gatewayOrderId || orderId) });
  if (remote.order_id !== undefined && String(remote.order_id) !== String(order.gatewayOrderId || orderId)) return { status: 'mismatch', order, remote };
  if (remote.status === 'Pending') return { status: 'pending', order, remote };
  if (remote.status === 'Failed') return { status: 'failed', order, remote };
  if (remote.status !== 'Success' || !amountMatches(remote, order)) return { status: 'amount_mismatch', order, remote };

  const environment = String(remote.environment || '').toLowerCase();
  if (environment === 'test' && process.env.ZAPUPI_ALLOW_TEST_PAYMENTS !== 'true') return { status: 'test', order, remote };
  if (!['cashier', 'zappay', 'test'].includes(environment)) return { status: 'mismatch', order, remote };
  return { status: 'success', order, remote };
}

async function creditOnce(check) {
  const order = check.order || {};
  const uid = String(order.uid || '');
  const orderId = String(order.orderId || '');
  const value = Number(order.amount);
  if (!uid || !LOCAL_ORDER.test(orderId) || !Number.isFinite(value) || value <= 0) throw new Error('Invalid verified payment order');

  const userRef = db.ref(`users/${uid}`);
  const result = await userRef.transaction(current => {
    if (!current) return;
    const markers = current.zapupiCreditedOrders || {};
    if (markers[orderId] === true) return;
    const balance = Number(current.deposited || 0);
    if (!Number.isFinite(balance) || balance < 0) return;
    current.deposited = Math.round((balance + value) * 100) / 100;
    markers[orderId] = true;
    current.zapupiCreditedOrders = markers;
    return current;
  }, undefined, false);

  if (!result.committed) {
    const marker = await userRef.child(`zapupiCreditedOrders/${orderId}`).get();
    if (marker.val() !== true) throw new Error('Wallet credit transaction did not commit');
  }

  const now = Date.now();
  await db.ref().update({
    [`zapupiPayments/${orderId}/status`]: 'success',
    [`zapupiPayments/${orderId}/gatewayStatus`]: 'Success',
    [`zapupiPayments/${orderId}/gatewayTxnId`]: String(check.remote?.txn_id || '').slice(0, 100),
    [`zapupiPayments/${orderId}/utr`]: String(check.remote?.utr || '').slice(0, 100),
    [`zapupiPayments/${orderId}/verifiedAt`]: now,
    [`zapupiPayments/${orderId}/updatedAt`]: now,
    [`deposits/${orderId}/status`]: 'approved',
    [`deposits/${orderId}/gatewayStatus`]: 'Success',
    [`transactions/${uid}/zapupi_${orderId}`]: {
      id: `zapupi_${orderId}`, type: 'deposit', amount: value,
      note: 'Verified support deposit credit', ts: now, status: 'success',
    },
  });
  return true;
}

async function paymentContext(uid) {
  const found = await latestForUser('zapupiPayments', uid);
  if (!found) return { orderId: null, order: null, sources: [] };
  return { orderId: found.id, order: found.record, sources: [`zapupiPayments/${found.id}`] };
}

function depositReply(check, approved, waiting, profile) {
  const hello = userName(profile);
  if (!check || check.status === 'not_found') return `${hello}maine aapke account ki recent payment details check ki hain, lekin matching payment record abhi nahi mila. Is issue ko support review ke liye mark kar diya hai; aapko dobara payment karne ki zaroorat nahi hai.`;
  if (check.status === 'credited') return `${hello}${amount(check.order)} already wallet mein safely credit ho chuka hai. App refresh karke coins check karein. Aapko dobara payment nahi karna hai.`;
  if (check.status === 'pending') return `${hello}payment abhi processing mein hai. Tension na lein — main iska status check karta rahunga. Status clear hone tak coins add nahi kiye jayenge.`;
  if (['failed', 'test', 'amount_mismatch', 'mismatch'].includes(check.status)) return `${hello}payment check karne par status “${check.status}” mila. Isliye safety ke liye coins add nahi kiye gaye. Issue review ke liye mark kar diya hai; aapko dobara payment nahi karna hai.`;
  if (check.status === 'success' && waiting) return `${hello}theek hai, maine verified payment ko credit queue mein laga diya hai. Kripya 5 minute wait karein; coins wallet mein update ho jayenge. Aapko dobara payment nahi karna hai.`;
  if (check.status === 'success' && !approved) return `${hello}payment successfully verify ho gaya hai. Deposit mein delay ke liye sorry. Kya main ${amount(check.order)} aapke account mein add kar doon? Reply karein: “Haan, add kar do”.`;
  return `${hello}payment verify ho gaya hai. Main aapke wallet update ko safely complete kar raha hoon.`;
}

function normalReply(kind, profile) {
  const hello = userName(profile);
  if (kind === 'withdrawal') return `${hello}samajh sakta hoon withdrawal delay frustrating hota hai. Main aapka status check kar raha hoon. Aapko dobara request submit karne ki zaroorat nahi hai.`;
  if (kind === 'match') return `${hello}main aapka match status check kar raha hoon. Room details match start hone se pehle My Matches mein dikhni chahiye. Main aapko clear update dunga.`;
  if (kind === 'account') return `${hello}login/OTP issue ke liye 60 seconds wait karke Resend OTP try karein. OTP, password ya account PIN kisi ke saath share na karein.`;
  if (kind === 'referral') return `${hello}referral reward qualifying activity ke baad credit hota hai. Rewards section check karein; delay ho to main aapka issue review ke liye mark kar dunga.`;
  return `${hello}aapki problem samajh gaya. Main aapke account ki relevant information check kar raha hoon aur clear update isi conversation mein dunga.`;
}

async function addBotMessage(uid, ticketId, body, extra = {}) {
  const now = Date.now();
  const id = `supportbrain_${now}_${crypto.randomBytes(3).toString('hex')}`;
  await db.ref(`supportTickets/${uid}/${ticketId}`).update({
    lastMessage: body,
    updatedAt: now,
    [`messages/${id}`]: { senderUid: BOT_UID, senderName: BOT_NAME, senderRole: 'support_bot', body, createdAt: now, ...extra },
  });
}

function scheduleCredit(uid, ticketId, orderId) {
  const key = `${uid}/${ticketId}/${orderId}`;
  if (pendingJobs.has(key)) return;
  pendingJobs.set(key, true);
  setTimeout(async () => {
    try {
      const ticket = (await db.ref(`supportTickets/${uid}/${ticketId}`).get()).val() || {};
      const check = await verifyPayment(orderId);
      if (ticket.supportBotCreditApproved === true && check.status === 'success') {
        await creditOnce(check);
        await addBotMessage(uid, ticketId, depositReply(check, true, false, {}), { intent: 'deposit', creditStatus: 'credited' });
      } else if (check.status === 'pending') {
        await addBotMessage(uid, ticketId, '5 minute verification window complete ho gaya, lekin payment abhi Pending hai. Coins add nahi kiye gaye; support team is case ko review karegi.', { intent: 'deposit', verifiedStatus: 'pending', requiresAdminReview: true });
      } else {
        await addBotMessage(uid, ticketId, depositReply(check, false, false, {}), { intent: 'deposit', verifiedStatus: check.status, requiresAdminReview: true });
      }
    } catch (error) {
      console.error(`[eSports Support Bot] delayed credit failed ${uid}/${ticketId}:`, error.message);
      await addBotMessage(uid, ticketId, 'Payment verify karne mein temporary delay aa gaya hai. Coins abhi add nahi kiye gaye; support team is case ko safely review karegi.', { intent: 'deposit', requiresAdminReview: true }).catch(() => {});
    } finally {
      pendingJobs.delete(key);
    }
  }, 5 * 60 * 1000);
}

async function processTicket(uid, ticketId, ticket) {
  if (!ticket || String(ticket.status || 'open').toLowerCase() === 'closed') return false;
  const userMessage = messageRows(ticket.messages).filter(message => message.senderRole === 'user').pop();
  if (!userMessage || !clean(userMessage.body)) return false;
  const messageId = String(userMessage.id || `${userMessage.createdAt || ''}:${userMessage.body}`);
  if (ticket.supportBotLastMessageId === messageId || ticket.supportBotProcessingId === messageId) return false;

  await db.ref(`supportTickets/${uid}/${ticketId}`).update({ supportBotProcessingId: messageId });
  try {
    const conversation = messageRows(ticket.messages).slice(-MAX_MESSAGES).map(message => `${message.senderRole}: ${clean(message.body)}`).join('\n');
    const kind = detectIntent(conversation);
    const profile = await read(`users/${uid}`);
    let payment = null;
    let check = null;
    let approved = false;
    let waiting = false;

    if (kind === 'deposit') {
      payment = await paymentContext(uid);
      if (payment.orderId) {
        check = await verifyPayment(payment.orderId);
        if (check.status === 'pending') scheduleCredit(uid, ticketId, payment.orderId);
        approved = isConfirmation(userMessage.body) && check.status === 'success';
        if (approved) {
          waiting = true;
          scheduleCredit(uid, ticketId, payment.orderId);
        }
      }
    }

    const body = kind === 'deposit' ? depositReply(check, approved, waiting, profile) : normalReply(kind, profile);
    const now = Date.now();
    const replyId = `supportbrain_${now}_${crypto.randomBytes(3).toString('hex')}`;
    await db.ref(`supportTickets/${uid}/${ticketId}`).update({
      lastMessage: body,
      updatedAt: now,
      supportBotLastMessageId: messageId,
      supportBotProcessedAt: now,
      supportBotIntent: kind,
      supportBotRequiresAdminReview: kind === 'deposit' || kind === 'withdrawal',
      ...(kind === 'deposit' && payment?.orderId ? {
        supportBotOrderId: payment.orderId,
        supportBotCreditApproved: approved || ticket.supportBotCreditApproved === true,
        supportBotCreditStatus: waiting ? 'waiting_5_minutes' : (check?.status || 'unknown'),
        priority: 'high',
      } : {}),
      [`messages/${replyId}`]: {
        senderUid: BOT_UID,
        senderName: BOT_NAME,
        senderRole: 'support_bot',
        body,
        intent: kind,
        requiresAdminReview: kind === 'deposit' || kind === 'withdrawal',
        createdAt: now,
      },
    });
    console.log(`[eSports Support Bot] processed ${uid}/${ticketId} intent=${kind}`);
    return true;
  } catch (error) {
    console.error(`[eSports Support Bot] failed ${uid}/${ticketId}:`, error.message);
    await db.ref(`supportTickets/${uid}/${ticketId}`).update({ supportBotProcessingId: null }).catch(() => {});
    return false;
  }
}

async function scan() {
  if (!ENABLED || running) return;
  running = true;
  try {
    const snapshot = await db.ref('supportTickets').get();
    const jobs = [];
    snapshot.forEach(user => user.forEach(ticket => jobs.push(processTicket(user.key, ticket.key, ticket.val() || {}))));
    const count = (await Promise.all(jobs)).filter(Boolean).length;
    if (count) console.log(`[eSports Support Bot] processed ${count} ticket(s)`);
  } catch (error) {
    console.error('[eSports Support Bot] scan failed:', error.message);
  } finally {
    running = false;
  }
}

function start() {
  if (!ENABLED || listener) return;
  const ref = db.ref('supportTickets');
  const onChange = () => scan();
  ref.on('value', onChange);
  listener = () => ref.off('value', onChange);
  console.log('[eSports Support Bot] Firebase listener active');
}

function stop() {
  if (listener) listener();
  listener = null;
  for (const timer of pendingJobs.values()) clearTimeout(timer);
  pendingJobs.clear();
}

module.exports = { start, stop, scan };
