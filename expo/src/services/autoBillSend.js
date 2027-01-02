// Automatic WhatsApp bill: send the bill image one time, then check its status.
import { useEffect, useState } from 'react';
import { api } from './api';
import * as FileSystem from 'expo-file-system/legacy';
import { loadSavedSettings } from './gymSettings';

const IMAGE_FAILED = 'the bill image could not be made';

/** Delete a bill file that EZTRACK made. */
export const removeImage = (uri) => {
  if (uri) FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
};

const server = {
  getAutoStatus: () => api.get('/api/whatsapp/auto-status', { skipOfflineQueue: true }),
  getStatus: (id) => api.get(`/api/whatsapp/bills/${id}/status`, { skipOfflineQueue: true }),
  postImage: (id, pngUri) =>
    api.uploadFile(`/api/whatsapp/bills/${id}/send`, pngUri, 'bill.png', 'image/png', 'image', {
      skipOfflineQueue: true,
    }),
  errorText: (res) => api.extractErrorMessage(res.data, res.error || 'The send failed.'),
};

const POLL_MS = 3000;
const POLL_LIMIT_MS = 60_000;
// One limit for the image and the upload together.
const SEND_LIMIT_MS = 60_000;
// After a lost answer, NONE is not final for this time.
const LOST_WAIT_MS = 30_000;
const FINAL = ['DELIVERED', 'READ', 'FAILED', 'UNKNOWN', 'CANCELLED'];
const LATE = Symbol('late');
const TOO_LONG = 'the bill image took too long';
const SEND_FAILED = 'the send failed';

// One entry for each invoice. It stays after the window closes, so a bill is sent one time only.
const bills = new Map();

const update = (bill, patch) => {
  bill.state = { ...bill.state, ...patch };
  bill.listeners.forEach((listener) => listener(bill.state));
};

const balanceOf = (data) => {
  const out = {};
  for (const key of ['balance', 'lowBalance', 'lowBalanceLimit']) {
    if (data?.[key] !== undefined && data[key] !== null) out[key] = data[key];
  }
  return out;
};

const notSent = (bill, message, extra) => {
  bill.pollable = false;
  update(bill, { status: 'NOT_SENT', message, stalled: false, ...extra });
};

const applyStatus = (bill, data) => {
  if (!data?.status) return;
  if (data.status === 'NONE') {
    if (bill.lostAt && Date.now() - bill.lostAt >= LOST_WAIT_MS) notSent(bill, SEND_FAILED);
    return;
  }
  bill.lostAt = 0;
  bill.pollable = !FINAL.includes(data.status);
  update(bill, { status: data.status, message: data.message, stalled: false, ...balanceOf(data) });
};

// Give the answer of the status route, or null.
const readStatus = async (invoiceId) => {
  try {
    const res = await server.getStatus(invoiceId);
    return res.ok ? res.data : null;
  } catch (_) {
    return null;
  }
};

const stopPolling = (bill) => {
  clearTimeout(bill.timer);
  bill.timer = null;
  bill.session += 1;
};

// Ask for the status every 3 s, for 60 s at most. Only while a window shows the bill.
const startPolling = (invoiceId, bill) => {
  if (bill.timer || !bill.pollable || !bill.listeners.size) return;
  const session = bill.session;
  const deadline = Date.now() + POLL_LIMIT_MS;
  const tick = async () => {
    const data = await readStatus(invoiceId);
    if (bill.session !== session) return;
    applyStatus(bill, data);
    if (!bill.pollable || Date.now() + POLL_MS > deadline) {
      bill.timer = null;
      if (bill.pollable) update(bill, { stalled: true });
      return;
    }
    bill.timer = setTimeout(tick, POLL_MS);
  };
  bill.timer = setTimeout(tick, POLL_MS);
};

// Give the value of the promise, or LATE when the time ends first.
const within = (promise, ms) => {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(LATE), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

// No clear answer: the server can have the message. Never say "Not sent" at once.
const lost = async (invoiceId, bill) => {
  const known = await readStatus(invoiceId);
  bill.lostAt = Date.now();
  bill.pollable = true;
  if (known?.status && known.status !== 'NONE') applyStatus(bill, known);
  else update(bill, { status: 'LOST' });
  startPolling(invoiceId, bill);
};

const answer = async (invoiceId, bill, res) => {
  if (!res.ok) {
    if (!res.status || res.status >= 500) await lost(invoiceId, bill);
    else notSent(bill, server.errorText(res));
    return;
  }
  const data = res.data || {};
  if (data.status === 'NOT_SENT') {
    notSent(bill, data.message, { reasonCode: data.reasonCode, ...balanceOf(data) });
    return;
  }
  bill.lostAt = 0;
  bill.pollable = true;
  update(bill, { status: 'QUEUED', message: data.message, ...balanceOf(data) });
  // The server sent this bill before. Show its real status now.
  if (data.status === 'ALREADY_SENT') applyStatus(bill, await readStatus(invoiceId));
  startPolling(invoiceId, bill);
};

const run = async (invoiceId, bill) => {
  let answered = false;
  // The saved mode. It is used only until the server answers, or when it does not answer.
  const savedMode = Promise.resolve()
    .then(bill.getSavedMode)
    .catch(() => null);
  savedMode.then((mode) => {
    if (mode === 'AUTO' && !answered) update(bill, { mode: 'AUTO', status: 'CHECKING' });
  });

  let res;
  try {
    res = await server.getAutoStatus();
  } catch (_) {
    res = { ok: false, status: 0 };
  }
  answered = true;
  if (!res.ok) {
    // 404: an old server. It has no automatic send.
    if (res.status !== 404 && (await savedMode) === 'AUTO') {
      update(bill, { mode: 'AUTO', status: 'CHECK_FAILED', canRetry: true });
    } else {
      update(bill, { mode: undefined, status: undefined });
    }
    return;
  }
  if (res.data?.mode !== 'AUTO') {
    update(bill, { mode: undefined, status: undefined, canRetry: false });
    return;
  }
  update(bill, { mode: 'AUTO', status: 'MAKING', canRetry: false, ...balanceOf(res.data) });

  const deadline = Date.now() + SEND_LIMIT_MS;
  let image;
  try {
    const making = Promise.resolve().then(bill.makeImage);
    image = await within(making, SEND_LIMIT_MS);
    if (image === LATE) {
      // A late image is not sent.
      making.then(removeImage, () => {});
      notSent(bill, TOO_LONG);
      return;
    }
  } catch (err) {
    notSent(bill, err?.message || IMAGE_FAILED);
    return;
  }

  update(bill, { status: 'SENDING' });
  try {
    const posting = Promise.resolve(server.postImage(invoiceId, image));
    posting.then(() => removeImage(image), () => removeImage(image));
    const sent = await within(posting, Math.max(0, deadline - Date.now()));
    if (sent !== LATE) {
      await answer(invoiceId, bill, sent);
      return;
    }
    await lost(invoiceId, bill);
    // A late answer still counts, when the status route did not give one first.
    posting.then((late) => { if (bill.state.status === 'LOST') answer(invoiceId, bill, late); }, () => {});
  } catch (err) {
    notSent(bill, err?.message || SEND_FAILED);
  }
};

/**
 * Send the bill one time (only when the mode is AUTO) and report its status to listener.
 * makeImage() makes the bill image. getSavedMode() gives the saved send mode.
 * The send continues after the window closes.
 * Returns a function that stops the reports and the status checks.
 */
export function watchAutoBill(invoiceId, makeImage, getSavedMode, listener) {
  let bill = bills.get(invoiceId);
  const isNew = !bill;
  if (isNew) {
    bill = { state: {}, listeners: new Set(), pollable: false, timer: null, session: 0, lostAt: 0 };
    bills.set(invoiceId, bill);
  }
  Object.assign(bill, { makeImage, getSavedMode });
  bill.listeners.add(listener);
  listener(bill.state);
  if (isNew) run(invoiceId, bill);
  else startPolling(invoiceId, bill);
  return () => {
    bill.listeners.delete(listener);
    if (!bill.listeners.size) stopPolling(bill);
  };
}

/** Try again after the WhatsApp check failed. */
export function retryAutoBill(invoiceId) {
  const bill = bills.get(invoiceId);
  if (!bill?.state.canRetry) return;
  update(bill, { status: 'CHECKING', canRetry: false });
  run(invoiceId, bill);
}

/** True while the automatic send can still go. Ask before a second share. */
export function isAutoBillRunning(state) {
  return ['CHECKING', 'MAKING', 'SENDING', 'QUEUED', 'ACCEPTED'].includes(state?.status);
}

export const SHARE_AGAIN_TEXT = 'EZTRACK is sending this bill. Share it also?';

// The reason without the server's status words, the share advice and the last dot.
const reasonOf = (message) => String(message || '')
  .replace(/^WhatsApp: (failed|not sent)\.\s*/, '')
  .replace(/\s*Share from phone\.?\s*$/i, '')
  .replace(/[.\s]+$/, '') || SEND_FAILED;

/** The status row: { tone: 'green' | 'red' | 'amber', icon, text }, or null. */
export function autoBillRow(state) {
  const green = (icon, text) => ({ tone: 'green', icon, text });
  const red = (reason) => ({ tone: 'red', icon: 'failed', text: `Not sent on WhatsApp: ${reason}. Share from phone.` });
  const amber = (icon, text) => ({ tone: 'amber', icon, text });
  switch (state?.status) {
    case 'QUEUED':
    case 'SENDING':
    case 'MAKING':
    case 'ACCEPTED':
      return state.stalled
        ? amber('waiting', 'Still in the queue. See Settings > WhatsApp.')
        : green('sending', 'Sending on WhatsApp...');
    case 'SENT': return green('sent', 'Sent on WhatsApp');
    case 'DELIVERED': return green('delivered', 'Delivered on WhatsApp');
    case 'READ': return green('delivered', 'Read');
    // The message can be on its way. Do not say "Not sent".
    case 'LOST':
    case 'UNKNOWN': return amber('unknown', 'Status unknown. Look in WhatsApp before you share.');
    case 'CHECK_FAILED': return red('could not check WhatsApp');
    case 'NOT_SENT':
    case 'FAILED':
    case 'CANCELLED': return red(reasonOf(state.message));
    default: return null;
  }
}

/** The low balance banner: { tone: 'red' | 'amber', text }, or null. */
export function lowBalanceBanner(state) {
  if (state?.mode !== 'AUTO') return null;
  if (state.reasonCode === 'LOW_CREDITS') {
    return { tone: 'red', text: 'Bill not sent on WhatsApp. Balance is too low. Share from phone.' };
  }
  if (!state.lowBalance) return null;
  const amount = typeof state.balance === 'number' ? `: Rs ${state.balance.toLocaleString('en-IN')}` : '';
  return { tone: 'amber', text: `Low WhatsApp balance${amount}. Recharge at Fast2SMS.` };
}

export const WAITING_TEXT = 'Waiting for internet. The bill goes on WhatsApp after the sync.';

/** The toast for a bill that was saved offline: [message, type]. total 0 makes no bill. */
export async function offlineSavedToast(gymId, total) {
  const saved = total > 0 ? await loadSavedSettings(gymId).catch(() => null) : null;
  return saved?.whatsappSendMode === 'AUTO'
    ? [WAITING_TEXT, 'waiting']
    : ['Saved offline, will sync', 'success'];
}

/** The automatic send state of the open bill. invoiceId is null when no bill is open. */
export function useAutoBill(invoiceId, makeImage, getSavedMode) {
  const [shown, setShown] = useState({ id: null, state: {} });
  // Keep the functions of the render that opened the bill. A later render can have no bill.
  useEffect(() => {
    if (!invoiceId) return undefined;
    return watchAutoBill(invoiceId, makeImage, getSavedMode, (state) => setShown({ id: invoiceId, state }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoiceId]);
  return shown.id === invoiceId ? shown.state : {};
}

/**
 * The invoice that this save made, or null. Only that invoice is sent.
 * A member save with total 0 makes none. An old server does not give createdInvoiceId.
 */
export function createdBillId(payload, isProtein) {
  if (!payload) return null;
  if (isProtein) return payload.invoiceId || payload.id || null;
  return payload.createdInvoiceId || null;
}

/**
 * The GST of the bill in a member reply. The latestInvoice values belong to an old bill
 * when createdInvoiceId is there and is null.
 */
export function replyGst(data) {
  const old = data?.createdInvoiceId === null;
  return {
    gstPercent: old ? null : data?.latestInvoiceGstPercent ?? null,
    gstAmount: old ? null : data?.latestInvoiceGstAmount ?? null,
  };
}
