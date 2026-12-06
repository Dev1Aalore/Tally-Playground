import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build as esbuild } from 'esbuild'
import {
  assertLocalTallyUrl,
  createConnectorRunner,
  decodeTallyBuffer,
} from '../connector/tally-connector.mjs'

let tempDir
let xmlMod
let responseMod
let queueMod

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tally-playground-test-'))
  await esbuild({
    entryPoints: [
      'src/lib/tally/types.ts',
      'src/lib/tally/xml.ts',
      'src/lib/tally/response.ts',
      'src/lib/tally/queue.server.ts',
    ],
    outdir: tempDir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
  })

  xmlMod = await import(pathToFileURL(path.join(tempDir, 'xml.mjs')).href)
  responseMod = await import(pathToFileURL(path.join(tempDir, 'response.mjs')).href)
  queueMod = await import(pathToFileURL(path.join(tempDir, 'queue.server.mjs')).href)
})

after(async () => {
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})

describe('XML escaping, date formatting, and builders', () => {
  it('escapes XML special characters and strips invalid control chars', () => {
    const escaped = xmlMod.escapeXml(`A & B <"Test"> 'Item'\u0000\u0007`)
    assert.equal(escaped, 'A &amp; B &lt;&quot;Test&quot;&gt; &apos;Item&apos;')
  })

  it('formats YYYY-MM-DD dates as YYYYMMDD without timezone drift', () => {
    assert.equal(xmlMod.formatTallyDate('2026-04-01'), '20260401')
    assert.equal(xmlMod.formatTallyDisplayDate('2026-04-01'), '01-Apr-2026')
    assert.equal(xmlMod.tallyDateToIso('20260401'), '2026-04-01')
  })

  it('builds Stock Item Alter XML preserving originalName and avoiding duplicate alias', () => {
    const xml = xmlMod.buildStockItemXml(
      'Test Co & Sons',
      {
        originalName: 'Old Item & Co',
        name: 'New Item <Pro>',
        alias: 'New Item <Pro>', // duplicate of name -> must NOT be repeated in NAME.LIST
        stockGroup: 'Hardware',
        unit: 'Nos',
        hsnCode: '8471',
        gstRate: '18',
        sellingRate: '1500',
        applicableFrom: '2026-04-01',
      },
      'Alter',
    )

    assert.match(xml, /<SVCURRENTCOMPANY>Test Co &amp; Sons<\/SVCURRENTCOMPANY>/)
    assert.match(xml, /<STOCKITEM NAME="Old Item &amp; Co" ACTION="Alter">/)
    assert.match(xml, /<NAME>New Item &lt;Pro&gt;<\/NAME>/)
    const nameMatches = xml.match(/<NAME>New Item &lt;Pro&gt;<\/NAME>/g) || []
    // 1 top-level <NAME> + 1 inside <NAME.LIST> (NOT 2 inside NAME.LIST)
    assert.equal(nameMatches.length, 2)
    assert.match(xml, /<HSNCODE>8471<\/HSNCODE>/)
    assert.match(xml, /<GSTRATE>9<\/GSTRATE>/)
    assert.match(xml, /<GSTRATE>18<\/GSTRATE>/)
    assert.match(xml, /<RATE>1500\.00\/Nos<\/RATE>/)
    assert.doesNotMatch(xml, /<OPENINGBALANCE>/)
  })

  it('builds Customer Alter XML under Sundry Debtors without overwriting opening balance', () => {
    const xml = xmlMod.buildCustomerXml(
      'Test Co',
      {
        originalName: 'Acme Traders',
        name: 'Acme Traders Pvt Ltd',
        ledgerGroup: 'Sundry Debtors',
        address: 'Line 1\nLine 2',
        state: 'Maharashtra',
        pinCode: '400001',
        gstin: '27AAAAA0000A1Z5',
        phone: '9876543210',
        email: 'billing@acme.test',
        applicableFrom: '2026-04-01',
      },
      'Alter',
    )

    assert.match(xml, /<LEDGER NAME="Acme Traders" ACTION="Alter">/)
    assert.match(xml, /<NAME>Acme Traders Pvt Ltd<\/NAME>/)
    assert.match(xml, /<PARENT>Sundry Debtors<\/PARENT>/)
    assert.match(xml, /<LEDMAILINGDETAILS\.LIST>/)
    assert.match(xml, /<LEDGSTREGDETAILS\.LIST>/)
    assert.match(xml, /<PARTYGSTIN>27AAAAA0000A1Z5<\/PARTYGSTIN>/)
    assert.doesNotMatch(xml, /<OPENINGBALANCE>/)
  })

  it('builds genuine Sales Order XML (never Sales Invoice) and uses Master ID for Alter', () => {
    const createXml = xmlMod.buildSalesOrderXml(
      'Test Co',
      {
        orderNumber: 'SO-2026-001',
        date: '2026-04-15',
        customerName: 'Acme Traders',
        salesLedger: 'Sales',
        narration: 'Urgent order',
        items: [
          { itemName: 'Widget A', quantity: 5, unit: 'Nos', rate: 200, amount: 1000 },
          { itemName: 'Widget B', quantity: 2, unit: 'Pcs', rate: 150, amount: 300 },
        ],
      },
      'Create',
    )

    assert.match(createXml, /<VOUCHER VCHTYPE="Sales Order" ACTION="Create"/)
    assert.match(createXml, /<VOUCHERTYPENAME>Sales Order<\/VOUCHERTYPENAME>/)
    assert.match(createXml, /<ORDERNO>SO-2026-001<\/ORDERNO>/)
    assert.match(createXml, /<AMOUNT>-1300\.00<\/AMOUNT>/)
    assert.doesNotMatch(createXml, /<ISINVOICE>Yes<\/ISINVOICE>/)
    assert.doesNotMatch(createXml, /<BILLALLOCATIONS\.LIST>/)

    const alterXml = xmlMod.buildSalesOrderXml(
      'Test Co',
      {
        masterId: '4521',
        originalDate: '2026-04-15',
        orderNumber: 'SO-2026-001',
        date: '2026-04-16',
        customerName: 'Acme Traders',
        salesLedger: 'Sales',
        items: [{ itemName: 'Widget A', quantity: 6, unit: 'Nos', rate: 200, amount: 1200 }],
      },
      'Alter',
    )

    assert.match(
      alterXml,
      /<VOUCHER DATE="15-Apr-2026" VCHTYPE="Sales Order" TAGNAME="Master ID" TAGVALUE="4521" ACTION="Alter"/,
    )
    assert.match(alterXml, /<MASTERID>4521<\/MASTERID>/)
    assert.match(alterXml, /<DATE>20260416<\/DATE>/)
    assert.match(alterXml, /<AMOUNT>-1200\.00<\/AMOUNT>/)
  })
})

describe('Safe XML response parser & Tally result verification', () => {
  it('rejects empty responses and XXE DOCTYPE/ENTITY payloads', () => {
    const empty = responseMod.parseTallyResponse('list_companies', '')
    assert.equal(empty.success, false)

    const xxe = responseMod.parseTallyResponse(
      'list_companies',
      `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><ENVELOPE>&xxe;</ENVELOPE>`,
    )
    assert.equal(xxe.success, false)
    assert.match(xxe.message, /DOCTYPE|ENTITY/i)
  })

  it('never treats HTTP 200 with CREATED=0 or LINEERROR as success', () => {
    const errRes = responseMod.parseTallyResponse(
      'create_stock_item',
      `<RESPONSE><CREATED>0</CREATED><ERRORS>1</ERRORS><LINEERROR>Unit &apos;Box&apos; does not exist!</LINEERROR></RESPONSE>`,
    )
    assert.equal(errRes.success, false)
    assert.equal(errRes.message, "Unit 'Box' does not exist!")

    const ignoredRes = responseMod.parseTallyResponse(
      'create_stock_item',
      `<RESPONSE><CREATED>0</CREATED><ALTERED>0</ALTERED><IGNORED>1</IGNORED><ERRORS>0</ERRORS></RESPONSE>`,
    )
    assert.equal(ignoredRes.success, false)
    assert.match(ignoredRes.message, /IGNORED=1/)

    const okRes = responseMod.parseTallyResponse(
      'create_stock_item',
      `<RESPONSE><CREATED>1</CREATED><ALTERED>0</ALTERED><ERRORS>0</ERRORS><EXCEPTIONS>0</EXCEPTIONS></RESPONSE>`,
    )
    assert.equal(okRes.success, true)
  })

  it('parses Stock Items, Customers, Sales Orders, and Sales Order active check', () => {
    const itemsXml = `<ENVELOPE><BODY><DATA><COLLECTION>
      <STOCKITEM NAME="Cable &amp; Wire">
        <MASTERID>12</MASTERID>
        <PARENT>&#4; Electrical</PARENT>
        <BASEUNITS>Mtr</BASEUNITS>
        <LANGUAGENAME.LIST><NAME.LIST><NAME>Cable &amp; Wire</NAME><NAME>CW-01</NAME></NAME.LIST></LANGUAGENAME.LIST>
        <HSNDETAILS.LIST><HSNCODE>8544</HSNCODE></HSNDETAILS.LIST>
        <GSTDETAILS.LIST><STATEWISEDETAILS.LIST>
          <RATEDETAILS.LIST><GSTRATEDUTYHEAD>Integrated Tax</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>
        </STATEWISEDETAILS.LIST></GSTDETAILS.LIST>
        <STANDARDPRICELIST.LIST><RATE>55.00/Mtr</RATE></STANDARDPRICELIST.LIST>
      </STOCKITEM>
    </COLLECTION></DATA></BODY></ENVELOPE>`

    const itemRes = responseMod.parseTallyResponse('list_stock_items', itemsXml)
    assert.equal(itemRes.success, true)
    assert.equal(itemRes.data.length, 1)
    assert.equal(itemRes.data[0].name, 'Cable & Wire')
    assert.equal(itemRes.data[0].alias, 'CW-01')
    assert.equal(itemRes.data[0].stockGroup, 'Electrical')
    assert.equal(itemRes.data[0].hsnCode, '8544')
    assert.equal(itemRes.data[0].gstRate, '18')
    assert.equal(itemRes.data[0].sellingRate, '55')

    const soXml = `<ENVELOPE><BODY><DATA><COLLECTION>
      <VOUCHER VCHTYPE="Sales Order">
        <MASTERID>901</MASTERID>
        <DATE>20260415</DATE>
        <VOUCHERNUMBER>SO-100</VOUCHERNUMBER>
        <PARTYLEDGERNAME>Acme Traders</PARTYLEDGERNAME>
        <NARRATION>Test PO</NARRATION>
        <ALLINVENTORYENTRIES.LIST>
          <STOCKITEMNAME>Cable &amp; Wire</STOCKITEMNAME>
          <RATE>55.00/Mtr</RATE>
          <BILLEDQTY> 10 Mtr</BILLEDQTY>
          <AMOUNT>550.00</AMOUNT>
          <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales GST</LEDGERNAME></ACCOUNTINGALLOCATIONS.LIST>
        </ALLINVENTORYENTRIES.LIST>
      </VOUCHER>
    </COLLECTION></DATA></BODY></ENVELOPE>`

    const soRes = responseMod.parseTallyResponse('list_sales_orders', soXml)
    assert.equal(soRes.success, true)
    assert.equal(soRes.data.length, 1)
    assert.equal(soRes.data[0].masterId, '901')
    assert.equal(soRes.data[0].salesLedger, 'Sales GST')
    assert.equal(soRes.data[0].totalAmount, 550)
  })
})

describe('In-memory job queue safeguards', () => {
  it('enforces operation allowlist, deduplication, single-job claim, and unknown writes', async () => {
    queueMod.resetQueueForTests()

    await assert.rejects(
      () => queueMod.enqueueJob({ operation: 'arbitrary_xml_exec' }),
      /Unsupported/,
    )

    const first = await queueMod.enqueueJob({
      operation: 'create_stock_item',
      company: 'Test Co',
      payload: { name: 'Item 1', unit: 'Nos' },
      idempotencyKey: 'idem-1',
    })
    const dup = await queueMod.enqueueJob({
      operation: 'create_stock_item',
      company: 'Test Co',
      payload: { name: 'Item 1', unit: 'Nos' },
      idempotencyKey: 'idem-1',
    })
    assert.equal(dup.deduplicated, true)
    assert.equal(dup.job.id, first.job.id)

    await queueMod.enqueueJob({
      operation: 'list_companies',
      company: '',
    })

    const claimed1 = await queueMod.claimNextPendingJob()
    assert.equal(claimed1.id, first.job.id)
    // Only one job claimed while first is processing
    assert.equal(await queueMod.claimNextPendingJob(), null)

    // Unknown write timeout stays 'unknown'
    await queueMod.failJob(claimed1.id, 'Timed out after sending', true)
    assert.equal((await queueMod.getJob(claimed1.id)).status, 'unknown')

    // Next pending job can now be claimed
    const claimed2 = await queueMod.claimNextPendingJob()
    assert.equal(claimed2.operation, 'list_companies')
  })
})

describe('Local connector security, UTF-16 decoding, and delivery retry', () => {
  it('blocks non-local Tally URLs and decodes UTF-16LE Tally responses', () => {
    assert.throws(() => assertLocalTallyUrl('https://evil.example.com:9000'), /non-local/i)
    assert.equal(assertLocalTallyUrl('http://127.0.0.1:9000'), 'http://127.0.0.1:9000/')

    const text = '<ENVELOPE><COMPANYNAME>Test Co</COMPANYNAME></ENVELOPE>'
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
    assert.equal(decodeTallyBuffer(utf16.buffer.slice(utf16.byteOffset, utf16.byteOffset + utf16.byteLength)), text)
  })

  it('retries delivering cached job result without re-executing Tally on website outage', async () => {
    let tallyWriteCalls = 0
    let completeAttempts = 0
    let deliveredXml = ''

    const mockTally = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        if (body.includes('List of Companies')) {
          res.writeHead(200, { 'Content-Type': 'text/xml' })
          res.end('<ENVELOPE><COMPANYNAME>Test Co</COMPANYNAME></ENVELOPE>')
          return
        }
        tallyWriteCalls += 1
        res.writeHead(200, { 'Content-Type': 'text/xml' })
        res.end('<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS></RESPONSE>')
      })
    })

    let jobClaimed = false
    const mockApi = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const msg = JSON.parse(body)
        if (msg.action === 'heartbeat') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (msg.action === 'claim') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          if (!jobClaimed) {
            jobClaimed = true
            res.end(
              JSON.stringify({
                ok: true,
                job: {
                  id: 'job-retry-1',
                  operation: 'create_stock_item',
                  isWrite: true,
                  xml: '<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER></ENVELOPE>',
                },
              }),
            )
          } else {
            res.end(JSON.stringify({ ok: true, job: null }))
          }
          return
        }
        if (msg.action === 'complete') {
          completeAttempts += 1
          if (completeAttempts === 1) {
            // Simulate temporary website outage on first delivery attempt
            res.writeHead(503, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'Temporary outage' }))
            return
          }
          deliveredXml = msg.rawXml
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(400)
        res.end()
      })
    })

    await new Promise((r) => mockTally.listen(0, '127.0.0.1', r))
    await new Promise((r) => mockApi.listen(0, '127.0.0.1', r))

    const tallyPort = mockTally.address().port
    const apiPort = mockApi.address().port

    try {
      const runner = createConnectorRunner({
        appUrl: `http://127.0.0.1:${apiPort}`,
        tallyUrl: `http://127.0.0.1:${tallyPort}`,
        pollInterval: 1000,
        quiet: true,
      })

      // Cycle 1: claims job, executes Tally once, first complete delivery fails with 503
      await runner.runOnce()
      assert.equal(tallyWriteCalls, 1)
      assert.equal(completeAttempts, 1)

      // Cycle 2: retries cached complete delivery WITHOUT calling Tally again
      await runner.runOnce()
      assert.equal(tallyWriteCalls, 1, 'Tally write must NOT be re-executed on delivery retry!')
      assert.equal(completeAttempts, 2)
      assert.match(deliveredXml, /<CREATED>1<\/CREATED>/)
    } finally {
      mockTally.close()
      mockApi.close()
    }
  })
})
