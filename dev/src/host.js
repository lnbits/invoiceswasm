import {storageGet, storageSet, storageGetPaginated, createInvoicePublic, invoiceStatus, listUserWallets, randomId, now} from 'lnbits:extension/host'
import {listCurrencies as hostCurrencies, fiatToSats} from 'lnbits:extension/utils-currencies'
import {invoiceAmountMsat, invoiceExpiry, invoicePaymentHash} from 'lnbits:extension/utils-lightning'

export function createHost() {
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
