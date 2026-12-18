import {storageGet, storageSet, storageGetPaginated, createInvoicePublic, invoiceStatus, listUserWallets, randomId, now} from 'lnbits:extension/host'
import {listCurrencies as hostCurrencies, fiatToSats} from 'lnbits:extension/utils-currencies'
import {invoiceAmountMsat, invoiceExpiry, invoicePaymentHash} from 'lnbits:extension/utils-lightning'

function createHost() {
  return {
    get(table, id) { const r = storageGet({table, id}); return r.dataJson ? JSON.parse(r.dataJson) : null; },
    set(table, row) { storageSet({table, dataJson:JSON.stringify(row)}); return row; },
    page(table, filters = {}, offset = 0, limit = 1000) {
      const r = storageGetPaginated({table, filtersJson:JSON.stringify(filters), search:'', searchFields:[], sortBy:'id', descending:false, limit, offset});
      return {rows:JSON.parse(r.rowsJson), total:Number(r.total)};
    },
    wallets() {
      return listUserWallets().wallets.filter(w =>
        w.receivingReady && ['lightning', 'lightning-shared'].includes(w.walletType)
      );
    },
    currencies() { return ['sats', ...hostCurrencies().currencies.filter(x => x !== 'sat' && x !== 'sats')]; },
    fiat(amount, currency) { return Number(fiatToSats({amount, currency}).amountSat); },
    id() { return randomId({prefix:'r'}).id; },
    now() { return Number(now().timestamp); },
    invoiceStatus(paymentHash, sourceId) { return invoiceStatus({paymentHash, sourceId}); },
    invoice(sourceId, amount, memo, expiry) {
      const r = createInvoicePublic({sourceId, amount, currency:'sat', memo, expiry, extra:[]});
      if (invoicePaymentHash({bolt11:r.paymentRequest}).paymentHash !== r.paymentHash)
        throw new Error('Invoice hash mismatch.');
      return {payment_hash:r.paymentHash, payment_request:r.paymentRequest,
        amount_msat:Number(invoiceAmountMsat({bolt11:r.paymentRequest}).amountMsat),
        expires_at:Number(invoiceExpiry({bolt11:r.paymentRequest}).expiresAt)};
    },
    
  };
}

const EXTENSION = 'invoiceswasm';
const KIND = 'invoices';
const MAX_PENDING = 16;
const EXPIRY_SECONDS = 300;

function createDomain(host) {
  function fail(message) { const e = new Error(message); e.public = true; throw e; }
  function text(value, label, max = 512, required = true) {
    if (value == null && !required) return '';
    if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(`Invalid ${label}.`);
    return value.trim();
  }
  function integer(value, label, min = 1, max = 100000000000) {
    const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) fail(`Invalid ${label}.`);
    return n;
  }
  function money(value) {
    if (!['number', 'string'].includes(typeof value)) fail('Invalid item price.');
    const s = String(value);
    if (!/^\d+(\.\d{1,2})?$/.test(s)) fail('Amounts must have at most two decimal places.');
    const [whole, fraction = ''] = s.split('.');
    return integer(Number(whole) * 100 + Number(fraction.padEnd(2, '0')), 'item price');
  }
  function row(table, id) {
    const value = host.get(table, text(id, 'ID', 160));
    if (!value) fail('Record not found.');
    return {...JSON.parse(value.data), id:value.id, ...(value.wallet ? {wallet:value.wallet} : {}), ...(value.source_id ? {source_id:value.source_id} : {}), ...(table === 'sources' ? {deleted:value.deleted} : {})};
  }
  function save(table, value) {
    const record = {id:value.id, data:JSON.stringify(value)};
    if (table === 'sources' || table === 'attempts') record.wallet = value.wallet;
    if (table === 'attempts' || table === 'receipts') record.source_id = value.source_id;
    if (table === 'receipts') record.hidden = value.hidden === true;
    if (table === 'sources') record.deleted = value.deleted === true;
    host.set(table, record);
    return value;
  }
  function all(table, filters = {}) {
    const result = [];
    for (let offset = 0; offset < 20000; offset += 1000) {
      const page = host.page(table, filters, offset, 1000);
      result.push(...page.rows.map(r => ({...JSON.parse(r.data), id:r.id})));
      if (offset + page.rows.length >= page.total) return result;
      if (!page.rows.length) break;
    }
    fail('Too many records for one request. Narrow the selection.');
  }
  function ownedWallet(id) {
    id = text(id, 'wallet', 128);
    if (!host.wallets().some(w => w.id === id)) fail('Not your wallet.');
    return id;
  }
  function source(id, allowDeleted = false) {
    const s = row('sources', id);
    if (s.deleted && !allowDeleted) fail('Record not found.');
    return s;
  }
  function receipts(id) { return all('receipts', id ? {source_id:id} : {}); }
  // The host serializes every path that reconciles or changes an invoice by
  // owner. Reservations and receipts are counted once, even after event replay.
  function balance(s, budget = {checks: MAX_PENDING}) {
    const history = receipts(s.id);
    const settled = new Set(history.map(r => r.attempt));
    const now = host.now();
    let reserved = 0, pending = 0, incomplete = false, firstExpiry = null;
    const attempts = all('attempts', {source_id:s.id});
    for (const attempt of attempts) {
      if (settled.has(attempt.id) || attempt.closed) continue;
      if (attempt.payment_hash && budget.checks === 0) {
        // A management page can span many invoices. Check the rest separately.
        incomplete = true;
      } else {
        if (attempt.payment_hash) budget.checks--;
        const result = reconcile(attempt, now);
        if (result.receipt) history.push(result.receipt);
        if (result.receipt || result.closed) continue;
      }
      firstExpiry = Math.min(firstExpiry ?? attempt.expires_at, attempt.expires_at);
      reserved += attempt.credit;
      pending++;
    }
    const payments = history.reduce((sum, r) =>
      integer(sum + r.credit, 'payment total', 0, Number.MAX_SAFE_INTEGER), 0);
    const remaining = Math.max(0, s.total - payments);
    return {
      payments, remaining, reserved, pending, incomplete,
      terms_locked:attempts.length > 0 || payments > 0,
      next_expiry:firstExpiry,
      awaiting_confirmation:firstExpiry !== null && firstExpiry <= now,
      available:Math.max(0, remaining - reserved),
      status:payments >= s.total ? 'paid' : s.status,
      payment_history:history.map(r => ({time:r.time, amount:r.credit}))
    };
  }
  function validateSource(r) {
    const currency = text(r.currency,'currency',8);
    if (!host.currencies().includes(currency)) fail('Unsupported currency.');
    const status = r.status || 'draft';
    if (!['draft','open','paid','canceled'].includes(status)) fail('Invalid invoice status.');
    if (!Array.isArray(r.items) || !r.items.length || r.items.length > 100) fail('An invoice needs 1–100 line items.');
    const items = r.items.map(i => ({id:host.id(),description:text(i.description,'item description',512),amount:currency === 'sats' ? integer(i.amount,'item price') : money(i.amount),quantity:integer(i.quantity,'quantity',1,1000000)}));
    const total = items.reduce((n,i) => integer(n + i.amount * i.quantity,'invoice total'),0);
    const details = {};
    for (const key of ['company_name','first_name','last_name','email','phone','address']) details[key] = text(r[key],key.replaceAll('_',' '),1024,false);
    return {currency,status,items,total,...details};
  }
  function publicSource(s) {
    const {wallet,deleted,...rest} = s;
    const {terms_locked, ...summary} = balance(s);
    return {...rest, ...summary};
  }
  function paymentMemo(s) { return `Payment for invoice ${s.id}`; }
  function paymentDetails(s,r) {
    if (s.status !== 'open') fail('This invoice is not open for payment.');
    const credit = integer(r.famount,'payment amount');
    if (credit > s.remaining) fail('Amount exceeds invoice due.');
    if (credit > s.available) fail('A pending payment covers this amount. Wait for settlement or expiry.');
    const sats = integer(s.currency === 'sats' ? credit : host.fiat(credit / 100,s.currency),'converted amount');
    return {sats,credit,data:{currency:s.currency}};
  }


  function begin(s, request) {
    const current = balance(s);
    if (current.pending >= MAX_PENDING || current.incomplete)
      fail('Too many pending payments. Wait for settlement or expiry.');
    const details = paymentDetails({...s, ...current}, request);
    const now = host.now();
    const id = host.id();
    // Persist the source before the external call. If no invoice returns, this
    // short provisional reservation still protects against an early event.
    const attempt = {id, source_id:s.id, wallet:s.wallet, credit:details.credit, sats:details.sats,
      amount_msat:integer(details.sats * 1000, 'invoice amount', 1, Number.MAX_SAFE_INTEGER),
      time:now, details:details.data, payment_hash:'', expires_at:now + EXPIRY_SECONDS};
    save('attempts', attempt);
    const invoice = host.invoice(id, details.sats, paymentMemo(s), EXPIRY_SECONDS);
    if (invoice.amount_msat !== attempt.amount_msat) fail('The returned invoice amount does not match the requested price.');
    if (!/^[a-f0-9]{64}$/.test(invoice.payment_hash) || !Number.isSafeInteger(invoice.expires_at) ||
        invoice.expires_at <= host.now()) fail('Invalid or expired payment request.');
    // Use the deadline embedded in the BOLT11. A backend can ignore the requested lifetime.
    save('attempts', {...attempt, payment_hash:invoice.payment_hash, expires_at:invoice.expires_at});
    return {...invoice, bolt11:invoice.payment_request, attempt:id, sats:details.sats};
  }
  function recordEvent(event) {
    const extra = event.extra || {};
    if (event.extension !== EXTENSION || event.status !== 'success' || event.pending !== false || !extra.source_id) fail('Invalid settlement event.');
    const attempt = row('attempts', extra.source_id);
    const hash = text(event.paymentHash, 'payment hash', 128);
    if (!/^[a-f0-9]{64}$/.test(hash) || event.amount !== attempt.amount_msat) fail('Settlement does not match the invoice.');
    if (attempt.payment_hash && attempt.payment_hash !== hash) fail('Settlement does not match the invoice.');
    // Core authenticates extension_context, including the original source wallet.
    const binding = event.payment?.extension_context;
    if (!binding || binding.source_id !== attempt.id || binding.extension_id !== EXTENSION ||
        !event.walletId || binding.wallet_id !== event.walletId) fail('Invalid payment binding.');
    if (!attempt.payment_hash) save('attempts', {...attempt, payment_hash:hash});
    recordReceipt(attempt, hash);
    return {paid:true, payment_hash:hash};
  }
  function reconcile(attempt, now) {
    const hash = attempt.payment_hash;
    const expired = now >= attempt.expires_at;
    if (hash) {
      // Core checks the immutable extension, wallet, owner, hash and source.
      const status = host.invoiceStatus(hash, attempt.id);
      if (Number(status.amountMsat) !== attempt.amount_msat) fail('Payment amount mismatch.');
      if (status.paid && !status.pending && !status.failed)
        return {receipt:recordReceipt(attempt, hash)};
      // Expiry alone cannot distinguish a missed settlement from a delayed
      // core update. Never offer the amount twice while it remains pending.
      if (!expired || !status.failed || status.pending || status.paid) return {};
    } else if (!expired) return {};
    if (!attempt.closed) save('attempts', {...attempt, closed:true});
    return {closed:true};
  }
  function recordReceipt(attempt, hash) {
    const existing = host.get('receipts', hash);
    if (existing) {
      const prior = JSON.parse(existing.data);
      if (prior.attempt !== attempt.id) fail('Payment already recorded for another attempt.');
      return prior;
    }
    return save('receipts', {id:hash, source_id:attempt.source_id, attempt:attempt.id,
      wallet:attempt.wallet, credit:attempt.credit, sats:attempt.sats, amount_msat:attempt.amount_msat,
      time:host.now(), paid:true, details:attempt.details});
  }
  function deliver(receipt) {
    const details = row('attempts', receipt.attempt).details;
    const url = details.webhook;
    if (!url) return {status:'not-configured'};
    const previous = host.get('deliveries', receipt.id);
    if (previous && JSON.parse(previous.data).status === 'delivered') return {status:'delivered'};
    let status = 'failed';
    try {
      const code = host.post(url, {form:receipt.source_id, name:details.name, email:details.email, content:details.ltext}, receipt.id);
      if (code >= 200 && code < 300) status = 'delivered';
    } catch (_) { /* Keep the paid receipt and expose a merchant retry. */ }
    save('deliveries', {id:receipt.id, status, time:host.now()});
    return {status};
  }
  return {
    listWallets() { return host.wallets(); },
    listCurrencies() { return host.currencies(); },
    listSources(request = {}) {
      const offset = integer(request.offset ?? 0, 'offset', 0);
      const page = host.page('sources', {deleted:false}, offset, 25);
      const budget = {checks:MAX_PENDING};
      return {data:page.rows.map(r => {
        const s = {...JSON.parse(r.data), id:r.id};
        const {payment_history, ...summary} = balance(s, budget);
        return {...s, ...summary};
      }), total:page.total};
    },
    createSource(request) {
      const s = validateSource(request);
      return save('sources', {...s, id:host.id(), wallet:ownedWallet(request.wallet), time:host.now(), deleted:false});
    },
    updateSource(request) {
      const previous = source(request.id);
      const next = validateSource(request);
      const wallet = ownedWallet(request.wallet);
      const current = balance(previous);
      if (current.incomplete) fail('Please reconcile outstanding payments before editing.');
      if (current.terms_locked &&
          (wallet !== previous.wallet || next.currency !== previous.currency))
        fail('Cannot change wallet or currency after a payment attempt.');
      if (next.total < current.payments + current.reserved && next.total !== previous.total)
        fail('Invoice total cannot be less than paid and pending amounts.');
      return save('sources', {...previous, ...next, wallet, id:previous.id});
    },
    deleteSource(request) {
      const s = source(request.id);
      // Preserve outstanding invoice bindings, but remove the public page and dashboard entry.
      save('sources', {...s, deleted:true});
      return {status:true};
    },
    getPublic(request) { return publicSource(source(request.id)); },
    createPayment(request) { return begin(source(request.id), request); },
    paymentStatus(request) {
      const attempt = row('attempts', request.attempt);
      const now = host.now();
      if (attempt.payment_hash) {
        const existing = host.get('receipts', attempt.payment_hash);
        if (existing && JSON.parse(existing.data).attempt === attempt.id) return {paid:true};
      }
      const result = reconcile(attempt, now);
      return {paid:!!result.receipt, expired:now >= attempt.expires_at, closed:!!result.closed};
    },
    listRecords(request = {}) {
      const offset = integer(request.offset ?? 0, 'offset', 0);
      const page = host.page('receipts', {hidden:false, ...(request.source ? {source_id:text(request.source,'source ID',160)} : {})}, offset, 25);
      return {data:page.rows.map(r => {
        const v = JSON.parse(r.data);
        const delivery = KIND === 'lnticket' ? host.get('deliveries', v.id) : null;
        return {...v, ...(KIND === 'lnticket' ? row('attempts',v.attempt).details : v.details), form:v.source_id, webhook_status:delivery ? JSON.parse(delivery.data).status : v.details.webhook ? 'failed' : 'not-configured'};
      }).filter(r => !r.hidden), total:page.total};
    },
    deleteRecord(request) {
      const r = row('receipts', request.id);
      // Keep the accounting receipt so deletion cannot make an event count twice.
      save('receipts', {...r, hidden:true, details:{...r.details, name:'', email:'', ltext:''}});
      const attempt = row('attempts', r.attempt);
      save('attempts', {...attempt, details:{...attempt.details, name:'', email:'', ltext:''}});
      return {status:true};
    },
    retryWebhook(request) { return deliver(row('receipts', request.id)); },
    handleInvoicePaid:recordEvent,
    lnurlPay(request) {
      const s = source(request.id);
      return {tag:'payRequest', callback:`${s.base_url}/api/v1/ext/${EXTENSION}/lnurl/paycb/${s.id}`,
        minSendable:s.lnurlpayamount * 1000, maxSendable:s.lnurlpayamount * 1000, metadata:metadata(s)};
    },
    lnurlCallback(request) {
      const s = source(request.id);
      if (integer(request.amount, 'LNURL amount') !== s.lnurlpayamount * 1000) fail('Amount does not match the Eightball price.');
      return begin(s, request, true);
    }
  };
}

const domain = createDomain(createHost())
function run(op, raw, lnurl = false) {
  try {
    const request = JSON.parse(raw || '{}');
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid request.');
    const data = domain[op](request);
    return JSON.stringify(lnurl ? data : {ok:true, data});
  } catch (error) {
    const message = error.public === true ? error.message : 'The request could not be completed.';
    return JSON.stringify(lnurl ? {status:'ERROR', reason:message} : {ok:false, error:message});
  }
}
export function listWallets(request) { return run('listWallets', request, false); }
export function listCurrencies(request) { return run('listCurrencies', request, false); }
export function listSources(request) { return run('listSources', request, false); }
export function createSource(request) { return run('createSource', request, false); }
export function updateSource(request) { return run('updateSource', request, false); }
export function deleteSource(request) { return run('deleteSource', request, false); }
export function getPublic(request) { return run('getPublic', request, false); }
export function createPayment(request) { return run('createPayment', request, false); }
export function paymentStatus(request) { return run('paymentStatus', request, false); }
export function listRecords(request) { return run('listRecords', request, false); }
export function handleInvoicePaid(request) { return run('handleInvoicePaid', request, false); }
