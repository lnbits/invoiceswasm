import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import vm from 'node:vm'

const app = readFileSync(
  new URL('../../static/app.js', import.meta.url),
  'utf8'
)

async function printPublicInvoice(invoice) {
  let render, click, request
  const client = {
    onThemeChange() {},
    context: async () => ({public: true, routeParams: {id: invoice.id}}),
    api: async () => invoice,
    request(action, payload) {
      request = {action, payload}
    }
  }
  vm.runInNewContext(app, {
    location: {origin: 'https://test.invalid'},
    document: {
      body: {dataset: {extension: 'invoiceswasm'}},
      querySelector: () => ({toDataURL: () => 'data:image/png;base64,abc='})
    },
    window: {QrcodeVue: {}, createLNbitsExtensionClient: () => client, addEventListener() {}},
    Quasar: {},
    Vue: {
      reactive: state => state,
      createApp(component) {
        render = component.render
        return {use() {}, mount() {}}
      },
      h(tag, props) {
        if (props?.icon === 'print') click = props.onClick
      }
    }
  })
  await new Promise(resolve => setImmediate(resolve))
  render()
  await click()
  assert.equal(request.action, 'ui.print_document')
  assert.deepEqual(Object.keys(request.payload), ['html'])
  return request.payload.html
}

const invoice = {
  id: 'A&B',
  time: 100,
  status: 'open',
  company_name: 'Tea & Co',
  first_name: 'Pat',
  last_name: 'Lee',
  email: 'pat@example.org',
  phone: '123',
  address: '<img src=x>',
  currency: 'USD',
  total: 250,
  payments: 100,
  remaining: 150,
  payment_history: [{time:100, amount:100}],
  items: [
    {description: 'Tea </td><script>1</script>', quantity: 2, amount: 125}
  ]
}

test('public print button submits escaped invoice HTML and partial payment amounts', async () => {
  const html = await printPublicInvoice(invoice)
  for (const value of [
    'Invoice A&amp;B',
    'Tea &amp; Co',
    'Pat Lee',
    'pat@example.org',
    '123',
    '&lt;img src=x&gt;',
    'Status: open',
    'Total: 2.50 USD',
    'Paid: 1.00 USD',
    'Due: 1.50 USD',
    'Tea &lt;/td&gt;&lt;script&gt;',
    '<td>2</td>',
    '<td>1.25</td>',
    '<td>2.50</td>'
  ])
    assert.ok(html.includes(value), value)
  assert.doesNotMatch(html, /<img src=x|<script/)
  assert.match(html, /<td>1.00 USD<\/td>/)
  assert.match(html, /src="data:image\/png;base64,abc="/)
  assert.ok(html.includes('https://test.invalid/ext/invoiceswasm/A%26B'))
})

test('satoshi amounts remain integer sats in the printed invoice', async () => {
  const html = await printPublicInvoice({...invoice, currency: 'sats'})
  assert.match(html, /Due: 150 sats/)
  assert.match(html, /<td>125<\/td>/)
  assert.match(html, /<td>250<\/td>/)
})
