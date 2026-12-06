import type {
  SalesOrderEnabledResult,
  SalesOrderItem,
  TallyCompany,
  TallyCustomer,
  TallyOperation,
  TallyResult,
  TallySalesOrder,
  TallyStockItem,
} from './types'
import { tallyDateToIso } from './xml'

interface XmlNode {
  tag: string
  attrs: Record<string, string>
  text: string
  children: XmlNode[]
}

/**
 * Decodes Tally XML entities safely (&amp; decoded last) and strips Tally's &#4; sysname prefix.
 */
export function cleanTallyText(text: string | undefined | null): string {
  if (!text) return ''
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return code === 4 ? '' : String.fromCharCode(code)
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return code === 4 ? '' : String.fromCharCode(code)
    })
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\u0004/g, '')
    .trim()
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = attrRegex.exec(rawAttrs)) !== null) {
    const key = match[1]?.toUpperCase()
    const value = match[2] ?? match[3] ?? ''
    if (key) {
      attrs[key] = cleanTallyText(value)
    }
  }
  return attrs
}

/**
 * Lightweight, dependency-free XML tree parser with XXE disabled (rejects DOCTYPE / ENTITY).
 */
export function parseXmlSafe(rawXml: string): XmlNode {
  if (!rawXml || !rawXml.trim()) {
    throw new Error('Empty response received from TallyPrime.')
  }

  const cleaned = rawXml.replace(/^\uFEFF/, '').trim()
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(cleaned)) {
    throw new Error('Rejected XML response containing DOCTYPE or ENTITY declarations.')
  }

  const root: XmlNode = { tag: '#ROOT', attrs: {}, text: '', children: [] }
  const stack: XmlNode[] = [root]

  const tokenRegex =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/)?\s*([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/)?>|([^<]+)/g

  let match: RegExpExecArray | null
  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const top = stack[stack.length - 1]
    if (!top) break

    const cdata = match[1]
    const isClosing = match[2] === '/'
    const tagName = match[3]
    const rawAttrs = match[4] || ''
    const isSelfClosing = match[5] === '/'
    const textChunk = match[6]

    if (cdata !== undefined) {
      top.text += cdata
      continue
    }

    if (textChunk !== undefined) {
      top.text += textChunk
      continue
    }

    if (!tagName) continue

    const upperTag = tagName.toUpperCase()
    if (isClosing) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i]?.tag === upperTag) {
          stack.length = i
          break
        }
      }
      continue
    }

    const node: XmlNode = {
      tag: upperTag,
      attrs: rawAttrs ? parseAttributes(rawAttrs) : {},
      text: '',
      children: [],
    }
    top.children.push(node)
    if (!isSelfClosing) {
      stack.push(node)
    }
  }

  if (root.children.length === 0) {
    throw new Error('Malformed or non-XML response received from TallyPrime.')
  }

  return root
}

function findAll(node: XmlNode, tag: string): XmlNode[] {
  const upper = tag.toUpperCase()
  const out: XmlNode[] = []
  const visit = (cur: XmlNode) => {
    for (const child of cur.children) {
      if (child.tag === upper) out.push(child)
      visit(child)
    }
  }
  visit(node)
  return out
}

function findFirst(node: XmlNode, tag: string): XmlNode | undefined {
  const upper = tag.toUpperCase()
  const queue: XmlNode[] = [...node.children]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (!cur) continue
    if (cur.tag === upper) return cur
    queue.push(...cur.children)
  }
  return undefined
}

function childText(node: XmlNode, tag: string): string {
  const upper = tag.toUpperCase()
  const direct = node.children.find((c) => c.tag === upper)
  if (direct) return cleanTallyText(direct.text)
  const nested = findFirst(node, upper)
  return nested ? cleanTallyText(nested.text) : ''
}

function directChildren(node: XmlNode, tag: string): XmlNode[] {
  const upper = tag.toUpperCase()
  return node.children.filter((c) => c.tag === upper)
}

function parseIntTag(root: XmlNode, tag: string): number {
  const value = childText(root, tag)
  const num = Number.parseInt(value, 10)
  return Number.isNaN(num) ? 0 : num
}

function extractTallyError(root: XmlNode): string {
  const lineErrors = findAll(root, 'LINEERROR')
    .map((n) => cleanTallyText(n.text))
    .filter(Boolean)
  if (lineErrors.length > 0) return lineErrors.join('; ')

  const lastException = childText(root, 'LASTEXCEPTION')
  if (lastException) return lastException

  const lastVchError = childText(root, 'LASTVCHERROR')
  if (lastVchError) return lastVchError

  const descNodes = findAll(root, 'DESC')
  for (const desc of descNodes) {
    const text = cleanTallyText(desc.text)
    if (text && desc.children.length === 0) {
      return text
    }
  }

  return ''
}

function parseNumberFromTally(text: string): number {
  const cleaned = text.replace(/,/g, '').trim()
  const match = cleaned.match(/-?\d+(?:\.\d+)?/)
  return match ? Number(match[0]) : 0
}

function parseQtyAndUnit(qtyText: string): { quantity: number; unit: string } {
  const cleaned = cleanTallyText(qtyText)
  const match = cleaned.match(/(-?\d+(?:\.\d+)?)\s*(.*)$/)
  if (!match) return { quantity: 0, unit: '' }
  return {
    quantity: Math.abs(Number(match[1])),
    unit: (match[2] || '').trim(),
  }
}

function parseRateAndUnit(rateText: string): { rate: number; unit: string } {
  const cleaned = cleanTallyText(rateText)
  const parts = cleaned.split('/')
  return {
    rate: Math.abs(parseNumberFromTally(parts[0] || '0')),
    unit: (parts[1] || '').trim(),
  }
}

function parseWriteResponse(
  rawXml: string,
  expected: 'Create' | 'Alter',
  entityLabel: string,
): TallyResult {
  let root: XmlNode
  try {
    root = parseXmlSafe(rawXml)
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : 'Invalid XML response from TallyPrime.',
      rawXml,
    }
  }

  const created = parseIntTag(root, 'CREATED')
  const altered = parseIntTag(root, 'ALTERED')
  const errors = parseIntTag(root, 'ERRORS')
  const exceptions = parseIntTag(root, 'EXCEPTIONS')
  const ignored = parseIntTag(root, 'IGNORED')
  const detailedError = extractTallyError(root)

  const counts = { created, altered, errors, exceptions, ignored }

  if (detailedError) {
    return { success: false, message: detailedError, data: counts, rawXml }
  }
  if (exceptions > 0) {
    return {
      success: false,
      message: `TallyPrime rejected ${entityLabel} with ${exceptions} exception(s). Verify master names and company settings in Tally.`,
      data: counts,
      rawXml,
    }
  }
  if (errors > 0) {
    return {
      success: false,
      message: `TallyPrime rejected ${entityLabel} with ${errors} error(s).`,
      data: counts,
      rawXml,
    }
  }

  if (expected === 'Create') {
    if (created > 0) {
      return {
        success: true,
        message: `${entityLabel} created successfully in TallyPrime (CREATED=${created}).`,
        data: counts,
        rawXml,
      }
    }
    if (ignored > 0) {
      return {
        success: false,
        message: `TallyPrime ignored the ${entityLabel} create request (IGNORED=${ignored}, CREATED=0). It may already exist.`,
        data: counts,
        rawXml,
      }
    }
    return {
      success: false,
      message: `TallyPrime did not report creation for ${entityLabel} (CREATED=0, ALTERED=${altered}). Verify in TallyPrime.`,
      data: counts,
      rawXml,
    }
  }

  if (altered > 0) {
    return {
      success: true,
      message: `${entityLabel} updated successfully in TallyPrime (ALTERED=${altered}).`,
      data: counts,
      rawXml,
    }
  }

  if (ignored > 0) {
    return {
      success: false,
      message: `TallyPrime ignored the ${entityLabel} update (IGNORED=${ignored}, ALTERED=0). Confirm the record exists or is alterable via XML.`,
      data: counts,
      rawXml,
    }
  }

  return {
    success: false,
    message: `TallyPrime did not report any alteration for ${entityLabel} (ALTERED=0, CREATED=${created}).`,
    data: counts,
    rawXml,
  }
}

function getDataScope(root: XmlNode): XmlNode {
  return findFirst(root, 'COLLECTION') || findFirst(root, 'DATA') || root
}

function parseCompanies(root: XmlNode): TallyCompany[] {
  const scope = getDataScope(root)
  const nodes = findAll(scope, 'COMPANY')
  const companies: TallyCompany[] = []
  const seen = new Set<string>()

  for (const node of nodes) {
    const name = node.attrs.NAME || childText(node, 'NAME')
    if (!name || seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())

    const addrNodes = findAll(node, 'ADDRESS')
    const address = addrNodes
      .map((a) => cleanTallyText(a.text))
      .filter(Boolean)
      .join('\n')

    companies.push({
      name,
      mailingName: childText(node, 'BASICCOMPANYFORMALNAME') || childText(node, 'MAILINGNAME') || name,
      address,
      state: childText(node, 'STATENAME') || childText(node, 'PRIORSTATENAME'),
      country: childText(node, 'COUNTRYNAME'),
      pinCode: childText(node, 'PINCODE'),
      gstin: childText(node, 'COMPANYGSTIN') || childText(node, 'GSTREGISTRATIONNUMBER'),
      financialYearFrom: tallyDateToIso(childText(node, 'STARTINGFROM')),
      booksFrom: tallyDateToIso(childText(node, 'BOOKSFROM')),
    })
  }

  // Fallback for standard "List of Companies" report (<COMPANYNAME>)
  if (companies.length === 0) {
    for (const node of findAll(root, 'COMPANYNAME')) {
      const name = cleanTallyText(node.text)
      if (!name || seen.has(name.toLowerCase())) continue
      seen.add(name.toLowerCase())
      companies.push({
        name,
        mailingName: name,
        address: '',
        state: '',
        country: '',
        pinCode: '',
        gstin: '',
        financialYearFrom: '',
        booksFrom: '',
      })
    }
  }

  return companies
}

function parseSimpleNameList(root: XmlNode, tag: string): string[] {
  const scope = getDataScope(root)
  const out: string[] = []
  const seen = new Set<string>()
  for (const node of findAll(scope, tag)) {
    const name = node.attrs.NAME || childText(node, 'NAME') || childText(node, 'SYMBOL')
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase())
      out.push(name)
    }
  }
  return out.sort((a, b) => a.localeCompare(b))
}

function parseStockItems(root: XmlNode): TallyStockItem[] {
  const scope = getDataScope(root)
  const items: TallyStockItem[] = []
  for (const node of findAll(scope, 'STOCKITEM')) {
    const name = node.attrs.NAME || childText(node, 'NAME')
    if (!name) continue

    // Extract alias from LANGUAGENAME.LIST -> NAME.LIST -> NAME[1]
    let alias = ''
    const langList = findFirst(node, 'LANGUAGENAME.LIST')
    if (langList) {
      const names = findAll(langList, 'NAME')
        .map((n) => cleanTallyText(n.text))
        .filter(Boolean)
      const second = names.find((n) => n.toLowerCase() !== name.toLowerCase())
      if (second) alias = second
    }

    // HSN from HSNDETAILS.LIST (TallyPrime 3+) or GSTDETAILS.LIST
    const hsnLists = findAll(node, 'HSNDETAILS.LIST')
    const latestHsn = hsnLists[hsnLists.length - 1]
    const gstLists = findAll(node, 'GSTDETAILS.LIST')
    const latestGst = gstLists[gstLists.length - 1]
    const hsnCode =
      (latestHsn ? childText(latestHsn, 'HSNCODE') : '') ||
      (latestGst ? childText(latestGst, 'HSNCODE') : '')

    // GST rate: prefer Integrated Tax, otherwise Central Tax + State Tax
    let gstRate = ''
    if (latestGst) {
      const rateLists = findAll(latestGst, 'RATEDETAILS.LIST')
      let igst: number | null = null
      let cgst = 0
      let sgst = 0
      for (const rl of rateLists) {
        const head = childText(rl, 'GSTRATEDUTYHEAD').toLowerCase()
        const rateVal = parseNumberFromTally(childText(rl, 'GSTRATE'))
        if (head.includes('integrated') || head === 'igst') {
          igst = rateVal
        } else if (head.includes('central') || head === 'cgst') {
          cgst = rateVal
        } else if (head.includes('state') || head === 'sgst') {
          sgst = rateVal
        }
      }
      if (igst !== null && igst > 0) {
        gstRate = String(igst)
      } else if (cgst + sgst > 0) {
        gstRate = String(cgst + sgst)
      }
    }

    // Standard selling rate (latest entry)
    const priceLists = findAll(node, 'STANDARDPRICELIST.LIST')
    const latestPrice = priceLists[priceLists.length - 1]
    const sellingRateRaw = latestPrice ? childText(latestPrice, 'RATE') : ''
    const sellingRate = sellingRateRaw ? String(parseRateAndUnit(sellingRateRaw).rate) : ''

    items.push({
      masterId: childText(node, 'MASTERID'),
      name,
      alias,
      stockGroup: childText(node, 'PARENT'),
      unit: childText(node, 'BASEUNITS'),
      hsnCode,
      gstRate,
      sellingRate,
      closingBalance: childText(node, 'CLOSINGBALANCE'),
    })
  }
  return items.sort((a, b) => a.name.localeCompare(b.name))
}

function parseCustomers(root: XmlNode): TallyCustomer[] {
  const scope = getDataScope(root)
  const customers: TallyCustomer[] = []
  for (const node of findAll(scope, 'LEDGER')) {
    const name = node.attrs.NAME || childText(node, 'NAME')
    if (!name) continue

    const mailingLists = findAll(node, 'LEDMAILINGDETAILS.LIST')
    const latestMailing = mailingLists[mailingLists.length - 1]
    const addressSource = latestMailing || node
    const address = findAll(addressSource, 'ADDRESS')
      .map((a) => cleanTallyText(a.text))
      .filter(Boolean)
      .join('\n')

    const gstLists = findAll(node, 'LEDGSTREGDETAILS.LIST')
    const latestGst = gstLists[gstLists.length - 1]

    customers.push({
      masterId: childText(node, 'MASTERID'),
      name,
      ledgerGroup: childText(node, 'PARENT') || 'Sundry Debtors',
      address,
      state:
        (latestMailing ? childText(latestMailing, 'STATE') : '') ||
        childText(node, 'LEDSTATENAME') ||
        childText(node, 'PRIORSTATENAME'),
      pinCode: (latestMailing ? childText(latestMailing, 'PINCODE') : '') || childText(node, 'PINCODE'),
      gstin: (latestGst ? childText(latestGst, 'PARTYGSTIN') : '') || childText(node, 'PARTYGSTIN'),
      phone: childText(node, 'LEDGERPHONE') || childText(node, 'LEDGERMOBILE'),
      email: childText(node, 'EMAIL'),
    })
  }
  return customers.sort((a, b) => a.name.localeCompare(b.name))
}

function parseSalesOrderEnabled(root: XmlNode): SalesOrderEnabledResult {
  const scope = getDataScope(root)
  const types = findAll(scope, 'VOUCHERTYPE')
  const match =
    types.find((n) => (n.attrs.NAME || childText(n, 'NAME')).toLowerCase() === 'sales order') ||
    types[0]

  if (!match) {
    return {
      enabled: false,
      voucherTypeName: 'Sales Order',
      message: 'Sales Order voucher type was not found in this company.',
    }
  }

  const name = match.attrs.NAME || childText(match, 'NAME') || 'Sales Order'
  const isActiveRaw = childText(match, 'ISACTIVE').toLowerCase()
  const enabled = isActiveRaw === '' || isActiveRaw === 'yes'

  return {
    enabled,
    voucherTypeName: name,
    message: enabled
      ? `${name} voucher type is active in TallyPrime.`
      : `${name} voucher type is inactive. Enable it in TallyPrime (Alter → Voucher Type → Sales Order → Activate this Voucher Type: Yes).`,
  }
}

function parseSalesOrders(root: XmlNode): TallySalesOrder[] {
  const scope = getDataScope(root)
  const orders: TallySalesOrder[] = []
  for (const vch of findAll(scope, 'VOUCHER')) {
    const vchType = vch.attrs.VCHTYPE || childText(vch, 'VOUCHERTYPENAME')
    if (vchType && vchType.toLowerCase() !== 'sales order') continue

    const invNodes = [
      ...directChildren(vch, 'ALLINVENTORYENTRIES.LIST'),
      ...directChildren(vch, 'INVENTORYENTRIES.LIST'),
    ]

    let detectedSalesLedger = ''
    const items: SalesOrderItem[] = []

    for (const inv of invNodes) {
      const itemName = childText(inv, 'STOCKITEMNAME')
      if (!itemName) continue

      const qtyInfo = parseQtyAndUnit(childText(inv, 'BILLEDQTY') || childText(inv, 'ACTUALQTY'))
      const rateInfo = parseRateAndUnit(childText(inv, 'RATE'))
      const rawAmount = Math.abs(parseNumberFromTally(childText(inv, 'AMOUNT')))
      const batch = findFirst(inv, 'BATCHALLOCATIONS.LIST')
      const acct = findFirst(inv, 'ACCOUNTINGALLOCATIONS.LIST')
      const lineLedger = acct ? childText(acct, 'LEDGERNAME') : ''
      if (!detectedSalesLedger && lineLedger) detectedSalesLedger = lineLedger

      const unit = qtyInfo.unit || rateInfo.unit || 'Pcs'
      const amount =
        rawAmount > 0 ? rawAmount : Number((qtyInfo.quantity * rateInfo.rate).toFixed(2))

      items.push({
        itemName,
        quantity: qtyInfo.quantity,
        unit,
        rate: rateInfo.rate,
        amount,
        godown: batch ? childText(batch, 'GODOWNNAME') || undefined : undefined,
      })
    }

    const totalFromItems = Number(items.reduce((sum, i) => sum + i.amount, 0).toFixed(2))
    const ledgerNodes = [
      ...directChildren(vch, 'LEDGERENTRIES.LIST'),
      ...directChildren(vch, 'ALLLEDGERENTRIES.LIST'),
    ]
    const partyAmount = ledgerNodes.length > 0 ? Math.abs(parseNumberFromTally(childText(ledgerNodes[0]!, 'AMOUNT'))) : 0

    const orderNumber =
      childText(vch, 'VOUCHERNUMBER') ||
      childText(vch, 'REFERENCE') ||
      (invNodes[0] ? childText(invNodes[0], 'ORDERNO') : '')

    orders.push({
      masterId: childText(vch, 'MASTERID'),
      guid: childText(vch, 'GUID'),
      orderNumber,
      date: tallyDateToIso(childText(vch, 'DATE')),
      customerName: childText(vch, 'PARTYLEDGERNAME') || childText(vch, 'PARTYNAME'),
      salesLedger: detectedSalesLedger || 'Sales',
      narration: childText(vch, 'NARRATION'),
      totalAmount: totalFromItems > 0 ? totalFromItems : partyAmount,
      items,
    })
  }

  return orders.sort((a, b) => b.date.localeCompare(a.date) || b.masterId.localeCompare(a.masterId))
}

/**
 * Parses and verifies any TallyPrime XML response for the given operation.
 */
export function parseTallyResponse(operation: TallyOperation, rawXml: string): TallyResult {
  switch (operation) {
    case 'alter_company':
      return parseWriteResponse(rawXml, 'Alter', 'Company')
    case 'create_stock_item':
      return parseWriteResponse(rawXml, 'Create', 'Stock Item')
    case 'alter_stock_item':
      return parseWriteResponse(rawXml, 'Alter', 'Stock Item')
    case 'create_customer':
      return parseWriteResponse(rawXml, 'Create', 'Customer Ledger')
    case 'alter_customer':
      return parseWriteResponse(rawXml, 'Alter', 'Customer Ledger')
    case 'create_sales_order':
      return parseWriteResponse(rawXml, 'Create', 'Sales Order')
    case 'alter_sales_order':
      return parseWriteResponse(rawXml, 'Alter', 'Sales Order')
    default:
      break
  }

  let root: XmlNode
  try {
    root = parseXmlSafe(rawXml)
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : 'Invalid XML response from TallyPrime.',
      rawXml,
    }
  }

  const tallyError = extractTallyError(root)
  if (tallyError) {
    return { success: false, message: tallyError, rawXml }
  }

  if (!findFirst(root, 'ENVELOPE') && !findFirst(root, 'RESPONSE')) {
    return {
      success: false,
      message: 'Unexpected response from TallyPrime (missing ENVELOPE).',
      rawXml,
    }
  }

  switch (operation) {
    case 'test_connection': {
      const companies = parseCompanies(root)
      return {
        success: true,
        message:
          companies.length > 0
            ? `Connected to TallyPrime (${companies.length} loaded company(ies)).`
            : 'Connected to TallyPrime (no company currently open in TallyPrime).',
        data: { companies: companies.map((c) => c.name) },
        rawXml,
      }
    }
    case 'list_companies': {
      const companies = parseCompanies(root)
      return {
        success: true,
        message: `Fetched ${companies.length} company(ies) from TallyPrime.`,
        data: companies,
        rawXml,
      }
    }
    case 'list_stock_groups': {
      const groups = parseSimpleNameList(root, 'STOCKGROUP')
      return {
        success: true,
        message: `Fetched ${groups.length} stock group(s).`,
        data: groups,
        rawXml,
      }
    }
    case 'list_units': {
      const units = parseSimpleNameList(root, 'UNIT')
      return {
        success: true,
        message: `Fetched ${units.length} unit(s).`,
        data: units,
        rawXml,
      }
    }
    case 'list_stock_items': {
      const items = parseStockItems(root)
      return {
        success: true,
        message: `Fetched ${items.length} stock item(s).`,
        data: items,
        rawXml,
      }
    }
    case 'list_ledger_groups': {
      const groups = parseSimpleNameList(root, 'GROUP')
      return {
        success: true,
        message: `Fetched ${groups.length} ledger group(s).`,
        data: groups,
        rawXml,
      }
    }
    case 'list_customers': {
      const customers = parseCustomers(root)
      return {
        success: true,
        message: `Fetched ${customers.length} customer ledger(s).`,
        data: customers,
        rawXml,
      }
    }
    case 'list_sales_ledgers': {
      const ledgers = parseSimpleNameList(root, 'LEDGER')
      return {
        success: true,
        message: `Fetched ${ledgers.length} sales ledger(s).`,
        data: ledgers,
        rawXml,
      }
    }
    case 'list_godowns': {
      const godowns = parseSimpleNameList(root, 'GODOWN')
      return {
        success: true,
        message: `Fetched ${godowns.length} godown(s).`,
        data: godowns,
        rawXml,
      }
    }
    case 'check_sales_order_enabled': {
      const status = parseSalesOrderEnabled(root)
      return {
        success: true,
        message: status.message,
        data: status,
        rawXml,
      }
    }
    case 'list_sales_orders': {
      const orders = parseSalesOrders(root)
      return {
        success: true,
        message: `Fetched ${orders.length} Sales Order(s).`,
        data: orders,
        rawXml,
      }
    }
  }
}
