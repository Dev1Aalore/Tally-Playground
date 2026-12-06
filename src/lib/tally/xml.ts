import type {
  AlterCompanyPayload,
  CustomerPayload,
  SalesOrderItem,
  SalesOrderPayload,
  StockItemPayload,
  TallyOperation,
} from './types'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * Escapes user-provided text for Tally XML and strips invalid XML 1.0 control chars.
 */
export function escapeXml(unsafe: string | number | undefined | null): string {
  if (unsafe === undefined || unsafe === null) return ''
  return String(unsafe)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/[<>&'"]/g, (ch) => {
      switch (ch) {
        case '<':
          return '&lt;'
        case '>':
          return '&gt;'
        case '&':
          return '&amp;'
        case "'":
          return '&apos;'
        case '"':
          return '&quot;'
        default:
          return ch
      }
    })
}

/**
 * Formats YYYY-MM-DD, YYYYMMDD, or ISO strings into Tally's YYYYMMDD format without UTC drift.
 */
export function formatTallyDate(dateStr?: string): string {
  if (dateStr) {
    const trimmed = dateStr.trim()
    const ymdCompact = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/)
    if (ymdCompact) return `${ymdCompact[1]}${ymdCompact[2]}${ymdCompact[3]}`

    const ymdDash = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (ymdDash) return `${ymdDash[1]}${ymdDash[2]}${ymdDash[3]}`

    const parsed = new Date(trimmed)
    if (!Number.isNaN(parsed.getTime())) {
      const y = parsed.getFullYear()
      const m = String(parsed.getMonth() + 1).padStart(2, '0')
      const d = String(parsed.getDate()).padStart(2, '0')
      return `${y}${m}${d}`
    }
  }
  const now = new Date()
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
}

/**
 * Formats YYYY-MM-DD or YYYYMMDD into DD-MMM-YYYY (required by Tally's VOUCHER DATE attribute & ORDERDUEDATE).
 */
export function formatTallyDisplayDate(dateStr?: string): string {
  const ymd = formatTallyDate(dateStr)
  const year = ymd.slice(0, 4)
  const monthIdx = Math.max(0, Math.min(11, Number(ymd.slice(4, 6)) - 1))
  const day = ymd.slice(6, 8)
  return `${day}-${MONTHS[monthIdx]}-${year}`
}

/**
 * Converts YYYYMMDD to YYYY-MM-DD for HTML date inputs.
 */
export function tallyDateToIso(tallyDate?: string): string {
  if (!tallyDate) return ''
  const trimmed = tallyDate.trim()
  const compact = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`
  const dash = trimmed.match(/^(\d{4}-\d{2}-\d{2})/)
  if (dash && dash[1]) return dash[1]
  return trimmed
}

function defaultFinancialYearStart(): string {
  const now = new Date()
  const year = now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1
  return `${year}0401`
}

function companyStaticVar(company?: string): string {
  if (!company || !company.trim()) return ''
  return `<SVCURRENTCOMPANY>${escapeXml(company.trim())}</SVCURRENTCOMPANY>`
}

function buildCollectionExportXml(options: {
  id: string
  type: string
  company?: string
  fetch?: string[]
  nativeMethods?: string[]
  filterName?: string
  filterFormula?: string
  fromDate?: string
  toDate?: string
}): string {
  const staticVars = [
    '<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>',
    companyStaticVar(options.company),
    options.fromDate ? `<SVFROMDATE TYPE="Date">${formatTallyDate(options.fromDate)}</SVFROMDATE>` : '',
    options.toDate ? `<SVTODATE TYPE="Date">${formatTallyDate(options.toDate)}</SVTODATE>` : '',
  ]
    .filter(Boolean)
    .join('\n        ')

  const collectionLines = [
    `<TYPE>${escapeXml(options.type)}</TYPE>`,
    options.filterName ? `<FILTERS>${escapeXml(options.filterName)}</FILTERS>` : '',
    options.fetch?.length ? `<FETCH>${options.fetch.join(', ')}</FETCH>` : '',
    options.nativeMethods?.length
      ? `<NATIVEMETHOD>${options.nativeMethods.join(', ')}</NATIVEMETHOD>`
      : '',
  ]
    .filter(Boolean)
    .join('\n            ')

  const systemFormula =
    options.filterName && options.filterFormula
      ? `\n          <SYSTEM TYPE="Formulae" NAME="${escapeXml(options.filterName)}">${escapeXml(options.filterFormula)}</SYSTEM>`
      : ''

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>${escapeXml(options.id)}</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        ${staticVars}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="${escapeXml(options.id)}" ISMODIFY="No" ISFIXED="No" ISINITIALIZE="Yes" ISOPTION="No" ISINTERNAL="No">
            ${collectionLines}
          </COLLECTION>${systemFormula}
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`
}

function buildLanguageNameBlock(primaryName: string, alias?: string): string {
  const cleanPrimary = primaryName.trim()
  const cleanAlias = alias?.trim() || ''
  const includeAlias = cleanAlias.length > 0 && cleanAlias.toLowerCase() !== cleanPrimary.toLowerCase()

  return `<LANGUAGENAME.LIST>
            <NAME.LIST TYPE="String">
              <NAME>${escapeXml(cleanPrimary)}</NAME>${
                includeAlias ? `\n              <NAME>${escapeXml(cleanAlias)}</NAME>` : ''
              }
            </NAME.LIST>
            <LANGUAGEID>1033</LANGUAGEID>
          </LANGUAGENAME.LIST>`
}

function splitAddressLines(address?: string): string[] {
  if (!address) return []
  return address
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * Verified read-only TallyPrime XML request using the built-in "List of Companies" collection.
 */
export function buildConnectionTestXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>List of Companies</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
    </DESC>
  </BODY>
</ENVELOPE>`
}

export function buildListCompaniesXml(): string {
  return buildCollectionExportXml({
    id: 'LoadedCompanies',
    type: 'Company',
    nativeMethods: [
      'NAME',
      'BASICCOMPANYFORMALNAME',
      'ADDRESS',
      'STATENAME',
      'COUNTRYNAME',
      'PINCODE',
      'STARTINGFROM',
      'BOOKSFROM',
      'COMPANYGSTIN',
      'EMAIL',
    ],
  })
}

/**
 * Alters supported profile fields of an already-loaded TallyPrime company.
 * Note: TallyPrime does NOT support creating a new company container on disk via XML/TDL.
 */
export function buildAlterCompanyXml(company: string, input: AlterCompanyPayload): string {
  const targetName = (input.originalName || company).trim()
  const addressLines = splitAddressLines(input.address)

  const parts: string[] = []
  if (input.mailingName?.trim()) {
    parts.push(`<BASICCOMPANYFORMALNAME>${escapeXml(input.mailingName.trim())}</BASICCOMPANYFORMALNAME>`)
  }
  if (addressLines.length > 0) {
    parts.push(
      `<ADDRESS.LIST TYPE="String">\n${addressLines
        .map((line) => `              <ADDRESS>${escapeXml(line)}</ADDRESS>`)
        .join('\n')}\n            </ADDRESS.LIST>`,
    )
  }
  if (input.state?.trim()) {
    parts.push(`<STATENAME>${escapeXml(input.state.trim())}</STATENAME>`)
  }
  if (input.country?.trim()) {
    parts.push(`<COUNTRYNAME>${escapeXml(input.country.trim())}</COUNTRYNAME>`)
  }
  if (input.pinCode?.trim()) {
    parts.push(`<PINCODE>${escapeXml(input.pinCode.trim())}</PINCODE>`)
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>All Masters</REPORTNAME>
        <STATICVARIABLES>
          ${companyStaticVar(targetName)}
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <COMPANY NAME="${escapeXml(targetName)}" ACTION="Alter">
            ${parts.join('\n            ')}
          </COMPANY>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`
}

export function buildListStockGroupsXml(company: string): string {
  return buildCollectionExportXml({
    id: 'AllStockGroups',
    type: 'Stock Group',
    company,
    fetch: ['NAME', 'PARENT', 'MASTERID'],
  })
}

export function buildListUnitsXml(company: string): string {
  return buildCollectionExportXml({
    id: 'AllUnits',
    type: 'Unit',
    company,
    fetch: ['NAME', 'SYMBOL', 'FORMALNAME', 'ORIGINALNAME', 'MASTERID'],
  })
}

export function buildListStockItemsXml(company: string): string {
  return buildCollectionExportXml({
    id: 'AllStockItems',
    type: 'Stock Item',
    company,
    fetch: [
      'NAME',
      'MASTERID',
      'PARENT',
      'BASEUNITS',
      'LANGUAGENAME.LIST',
      'GSTAPPLICABLE',
      'HSNDETAILS.LIST',
      'GSTDETAILS.LIST',
      'STANDARDPRICELIST.LIST',
      'CLOSINGBALANCE',
    ],
  })
}

export function buildStockItemXml(
  company: string,
  input: StockItemPayload,
  action: 'Create' | 'Alter',
): string {
  const targetName = action === 'Alter' ? (input.originalName || input.name).trim() : input.name.trim()
  const applicableFrom = input.applicableFrom
    ? formatTallyDate(input.applicableFrom)
    : defaultFinancialYearStart()

  const hsnCode = input.hsnCode?.trim() || ''
  const hasGstRate = input.gstRate !== undefined && String(input.gstRate).trim() !== ''
  const gstRateNum = hasGstRate ? Number(input.gstRate) : null
  const halfRate = gstRateNum !== null ? Number((gstRateNum / 2).toFixed(4)) : null

  const hasSellingRate = input.sellingRate !== undefined && String(input.sellingRate).trim() !== ''
  const sellingRateStr = hasSellingRate ? Number(input.sellingRate).toFixed(2) : ''

  const gstBlocks: string[] = []
  if (hsnCode || gstRateNum !== null) {
    gstBlocks.push('<GSTAPPLICABLE>&#4; Applicable</GSTAPPLICABLE>')
    gstBlocks.push('<GSTTYPEOFSUPPLY>Goods</GSTTYPEOFSUPPLY>')
  }

  if (hsnCode) {
    gstBlocks.push(`<HSNDETAILS.LIST>
            <APPLICABLEFROM>${applicableFrom}</APPLICABLEFROM>
            <SRCOFHSNDETAILS>Specify Details Here</SRCOFHSNDETAILS>
            <HSNCODE>${escapeXml(hsnCode)}</HSNCODE>
          </HSNDETAILS.LIST>`)
  }

  if (gstRateNum !== null && halfRate !== null) {
    const taxability = gstRateNum > 0 ? 'Taxable' : 'Nil Rated'
    gstBlocks.push(`<GSTDETAILS.LIST>
            <APPLICABLEFROM>${applicableFrom}</APPLICABLEFROM>
            <SRCOFGSTDETAILS>Specify Details Here</SRCOFGSTDETAILS>
            <CALCULATIONTYPE>On Value</CALCULATIONTYPE>${
              hsnCode ? `\n            <HSNCODE>${escapeXml(hsnCode)}</HSNCODE>` : ''
            }
            <TAXABILITY>${taxability}</TAXABILITY>
            <STATEWISEDETAILS.LIST>
              <STATENAME>&#4; Any</STATENAME>
              <RATEDETAILS.LIST>
                <GSTRATEDUTYHEAD>Central Tax</GSTRATEDUTYHEAD>
                <GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE>
                <GSTRATE>${halfRate}</GSTRATE>
              </RATEDETAILS.LIST>
              <RATEDETAILS.LIST>
                <GSTRATEDUTYHEAD>State Tax</GSTRATEDUTYHEAD>
                <GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE>
                <GSTRATE>${halfRate}</GSTRATE>
              </RATEDETAILS.LIST>
              <RATEDETAILS.LIST>
                <GSTRATEDUTYHEAD>Integrated Tax</GSTRATEDUTYHEAD>
                <GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE>
                <GSTRATE>${gstRateNum}</GSTRATE>
              </RATEDETAILS.LIST>
            </STATEWISEDETAILS.LIST>
          </GSTDETAILS.LIST>`)
  }

  const priceListBlock = sellingRateStr
    ? `<STANDARDPRICELIST.LIST>
            <DATE>${applicableFrom}</DATE>
            <RATE>${sellingRateStr}/${escapeXml(input.unit.trim())}</RATE>
          </STANDARDPRICELIST.LIST>`
    : ''

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>All Masters</REPORTNAME>
        <STATICVARIABLES>
          ${companyStaticVar(company)}
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <STOCKITEM NAME="${escapeXml(targetName)}" ACTION="${action}">
            <NAME>${escapeXml(input.name.trim())}</NAME>
            ${buildLanguageNameBlock(input.name, input.alias)}
            ${input.stockGroup?.trim() ? `<PARENT>${escapeXml(input.stockGroup.trim())}</PARENT>` : ''}
            <BASEUNITS>${escapeXml(input.unit.trim())}</BASEUNITS>
            ${gstBlocks.join('\n            ')}
            ${priceListBlock}
          </STOCKITEM>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`
}

export function buildListLedgerGroupsXml(company: string): string {
  return buildCollectionExportXml({
    id: 'AllLedgerGroups',
    type: 'Group',
    company,
    fetch: ['NAME', 'PARENT', 'MASTERID'],
  })
}

export function buildListCustomersXml(company: string): string {
  return buildCollectionExportXml({
    id: 'CustomerLedgers',
    type: 'Ledger',
    company,
    filterName: 'IsSundryDebtor',
    filterFormula: '$$IsBelongsTo:$$GroupSundryDebtors',
    fetch: [
      'NAME',
      'MASTERID',
      'PARENT',
      'MAILINGNAME',
      'ADDRESS.LIST',
      'LEDMAILINGDETAILS.LIST',
      'LEDSTATENAME',
      'COUNTRYNAME',
      'PINCODE',
      'PARTYGSTIN',
      'GSTREGISTRATIONTYPE',
      'LEDGSTREGDETAILS.LIST',
      'LEDGERPHONE',
      'LEDGERMOBILE',
      'EMAIL',
    ],
  })
}

export function buildCustomerXml(
  company: string,
  input: CustomerPayload,
  action: 'Create' | 'Alter',
): string {
  const targetName = action === 'Alter' ? (input.originalName || input.name).trim() : input.name.trim()
  const applicableFrom = input.applicableFrom
    ? formatTallyDate(input.applicableFrom)
    : defaultFinancialYearStart()
  const addressLines = splitAddressLines(input.address)
  const state = input.state?.trim() || ''
  const country = input.country?.trim() || 'India'
  const pinCode = input.pinCode?.trim() || ''
  const gstin = input.gstin?.trim().toUpperCase() || ''
  const phone = input.phone?.trim() || ''
  const email = input.email?.trim() || ''
  const gstRegType = gstin ? 'Regular' : 'Unregistered/Consumer'

  const addressBlock =
    addressLines.length > 0
      ? `<ADDRESS.LIST TYPE="String">\n${addressLines
          .map((line) => `                <ADDRESS>${escapeXml(line)}</ADDRESS>`)
          .join('\n')}\n              </ADDRESS.LIST>`
      : ''

  const mailingBlock =
    addressLines.length > 0 || state || pinCode || action === 'Create'
      ? `<LEDMAILINGDETAILS.LIST>
              <APPLICABLEFROM>${applicableFrom}</APPLICABLEFROM>
              <MAILINGNAME>${escapeXml(input.name.trim())}</MAILINGNAME>
              ${addressBlock}
              ${state ? `<STATE>${escapeXml(state)}</STATE>` : ''}
              ${country ? `<COUNTRY>${escapeXml(country)}</COUNTRY>` : ''}
              ${pinCode ? `<PINCODE>${escapeXml(pinCode)}</PINCODE>` : ''}
            </LEDMAILINGDETAILS.LIST>`
      : ''

  const gstBlock =
    gstin || action === 'Create'
      ? `<LEDGSTREGDETAILS.LIST>
              <APPLICABLEFROM>${applicableFrom}</APPLICABLEFROM>
              <GSTREGISTRATIONTYPE>${escapeXml(gstRegType)}</GSTREGISTRATIONTYPE>
              ${state ? `<STATE>${escapeXml(state)}</STATE>` : ''}
              ${state ? `<PLACEOFSUPPLY>${escapeXml(state)}</PLACEOFSUPPLY>` : ''}
              ${gstin ? `<PARTYGSTIN>${escapeXml(gstin)}</PARTYGSTIN>` : ''}
            </LEDGSTREGDETAILS.LIST>`
      : ''

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>All Masters</REPORTNAME>
        <STATICVARIABLES>
          ${companyStaticVar(company)}
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <LEDGER NAME="${escapeXml(targetName)}" ACTION="${action}">
            <NAME>${escapeXml(input.name.trim())}</NAME>
            ${buildLanguageNameBlock(input.name)}
            <PARENT>${escapeXml((input.ledgerGroup || 'Sundry Debtors').trim())}</PARENT>
            ${mailingBlock}
            ${state ? `<LEDSTATENAME>${escapeXml(state)}</LEDSTATENAME>` : ''}
            ${country ? `<COUNTRYNAME>${escapeXml(country)}</COUNTRYNAME>` : ''}
            ${pinCode ? `<PINCODE>${escapeXml(pinCode)}</PINCODE>` : ''}
            ${gstBlock}
            ${gstin ? `<PARTYGSTIN>${escapeXml(gstin)}</PARTYGSTIN>` : ''}
            ${gstin ? `<GSTREGISTRATIONTYPE>${escapeXml(gstRegType)}</GSTREGISTRATIONTYPE>` : ''}
            ${phone ? `<LEDGERPHONE>${escapeXml(phone)}</LEDGERPHONE>` : ''}
            ${email ? `<EMAIL>${escapeXml(email)}</EMAIL>` : ''}
          </LEDGER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`
}

export function buildListSalesLedgersXml(company: string): string {
  return buildCollectionExportXml({
    id: 'SalesAccountLedgers',
    type: 'Ledger',
    company,
    filterName: 'IsSalesLedger',
    filterFormula: '$$IsBelongsTo:$$GroupSales',
    fetch: ['NAME', 'PARENT', 'MASTERID'],
  })
}

export function buildListGodownsXml(company: string): string {
  return buildCollectionExportXml({
    id: 'AllGodowns',
    type: 'Godown',
    company,
    fetch: ['NAME', 'PARENT', 'MASTERID'],
  })
}

export function buildCheckSalesOrderEnabledXml(company: string): string {
  return buildCollectionExportXml({
    id: 'SalesOrderVoucherTypes',
    type: 'VoucherType',
    company,
    filterName: 'IsSalesOrderType',
    filterFormula: '$Name = "Sales Order"',
    fetch: ['NAME', 'PARENT', 'ISACTIVE'],
  })
}

export function buildListSalesOrdersXml(
  company: string,
  fromDate?: string,
  toDate?: string,
): string {
  return buildCollectionExportXml({
    id: 'ExportSalesOrders',
    type: 'Voucher',
    company,
    fromDate,
    toDate,
    filterName: 'IsSalesOrderVoucher',
    filterFormula: '$VoucherTypeName = "Sales Order"',
    fetch: [
      'MASTERID',
      'GUID',
      'DATE',
      'VOUCHERNUMBER',
      'VOUCHERTYPENAME',
      'REFERENCE',
      'PARTYNAME',
      'PARTYLEDGERNAME',
      'NARRATION',
      'AMOUNT',
      'ALLINVENTORYENTRIES.LIST',
      'INVENTORYENTRIES.LIST',
      'LEDGERENTRIES.LIST',
      'ALLLEDGERENTRIES.LIST',
    ],
  })
}

function buildSalesOrderInventoryEntry(
  item: SalesOrderItem,
  salesLedger: string,
  orderNumber: string,
  displayDate: string,
): string {
  const unit = item.unit.trim() || 'Pcs'
  const amount = Number((item.quantity * item.rate).toFixed(2)).toFixed(2)
  const qtyText = `${item.quantity} ${unit}`
  const rateText = `${item.rate}/${unit}`

  return `<ALLINVENTORYENTRIES.LIST>
              <STOCKITEMNAME>${escapeXml(item.itemName.trim())}</STOCKITEMNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <RATE>${escapeXml(rateText)}</RATE>
              <AMOUNT>${amount}</AMOUNT>
              <ACTUALQTY> ${escapeXml(qtyText)}</ACTUALQTY>
              <BILLEDQTY> ${escapeXml(qtyText)}</BILLEDQTY>
              <BATCHALLOCATIONS.LIST>
                ${item.godown?.trim() ? `<GODOWNNAME>${escapeXml(item.godown.trim())}</GODOWNNAME>` : ''}
                <BATCHNAME>Primary Batch</BATCHNAME>
                <ORDERNO>${escapeXml(orderNumber)}</ORDERNO>
                <ORDERDUEDATE P="${escapeXml(displayDate)}">${escapeXml(displayDate)}</ORDERDUEDATE>
                <AMOUNT>${amount}</AMOUNT>
                <ACTUALQTY> ${escapeXml(qtyText)}</ACTUALQTY>
                <BILLEDQTY> ${escapeXml(qtyText)}</BILLEDQTY>
              </BATCHALLOCATIONS.LIST>
              <ACCOUNTINGALLOCATIONS.LIST>
                <LEDGERNAME>${escapeXml(salesLedger.trim())}</LEDGERNAME>
                <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
                <ISPARTYLEDGER>No</ISPARTYLEDGER>
                <AMOUNT>${amount}</AMOUNT>
              </ACCOUNTINGALLOCATIONS.LIST>
            </ALLINVENTORYENTRIES.LIST>`
}

/**
 * Builds actual Sales Order voucher XML (VCHTYPE="Sales Order") — never a Sales Invoice.
 * For Alter, identifies the exact voucher using TAGNAME="Master ID" and TAGVALUE="<masterId>".
 */
export function buildSalesOrderXml(
  company: string,
  input: SalesOrderPayload,
  action: 'Create' | 'Alter',
): string {
  const tallyDate = formatTallyDate(input.date)
  const displayDate = formatTallyDisplayDate(input.date)
  const lookupDate = formatTallyDisplayDate(input.originalDate || input.date)
  const totalAmount = input.items
    .reduce((sum, item) => sum + Number((item.quantity * item.rate).toFixed(2)), 0)
    .toFixed(2)

  const inventoryXml = input.items
    .map((item) =>
      buildSalesOrderInventoryEntry(item, input.salesLedger, input.orderNumber.trim(), displayDate),
    )
    .join('\n            ')

  const voucherOpenTag =
    action === 'Alter'
      ? `<VOUCHER DATE="${escapeXml(lookupDate)}" VCHTYPE="Sales Order" TAGNAME="Master ID" TAGVALUE="${escapeXml(input.masterId)}" ACTION="Alter" OBJVIEW="Invoice Voucher View">`
      : `<VOUCHER VCHTYPE="Sales Order" ACTION="Create" OBJVIEW="Invoice Voucher View">`

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          ${companyStaticVar(company)}
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          ${voucherOpenTag}
            ${action === 'Alter' && input.masterId ? `<MASTERID>${escapeXml(input.masterId)}</MASTERID>` : ''}
            <DATE>${tallyDate}</DATE>
            <VOUCHERTYPENAME>Sales Order</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${escapeXml(input.orderNumber.trim())}</VOUCHERNUMBER>
            <REFERENCE>${escapeXml(input.orderNumber.trim())}</REFERENCE>
            <PARTYNAME>${escapeXml(input.customerName.trim())}</PARTYNAME>
            <PARTYLEDGERNAME>${escapeXml(input.customerName.trim())}</PARTYLEDGERNAME>
            ${input.narration?.trim() ? `<NARRATION>${escapeXml(input.narration.trim())}</NARRATION>` : ''}
            <PERSISTEDVIEW>Invoice Voucher View</PERSISTEDVIEW>
            <VCHENTRYMODE>Item Invoice</VCHENTRYMODE>
            <ISOPTIONAL>No</ISOPTIONAL>
            <LEDGERENTRIES.LIST>
              <LEDGERNAME>${escapeXml(input.customerName.trim())}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <ISPARTYLEDGER>Yes</ISPARTYLEDGER>
              <AMOUNT>-${totalAmount}</AMOUNT>
            </LEDGERENTRIES.LIST>
            ${inventoryXml}
          </VOUCHER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`
}

/**
 * Central dispatcher: builds the exact XML request for any whitelisted TallyOperation.
 */
export function buildTallyRequestXml(
  operation: TallyOperation,
  company: string,
  payload: Record<string, unknown>,
): string {
  switch (operation) {
    case 'test_connection':
      return buildConnectionTestXml()
    case 'list_companies':
      return buildListCompaniesXml()
    case 'alter_company':
      return buildAlterCompanyXml(company, payload as unknown as AlterCompanyPayload)
    case 'list_stock_groups':
      return buildListStockGroupsXml(company)
    case 'list_units':
      return buildListUnitsXml(company)
    case 'list_stock_items':
      return buildListStockItemsXml(company)
    case 'create_stock_item':
      return buildStockItemXml(company, payload as unknown as StockItemPayload, 'Create')
    case 'alter_stock_item':
      return buildStockItemXml(company, payload as unknown as StockItemPayload, 'Alter')
    case 'list_ledger_groups':
      return buildListLedgerGroupsXml(company)
    case 'list_customers':
      return buildListCustomersXml(company)
    case 'create_customer':
      return buildCustomerXml(company, payload as unknown as CustomerPayload, 'Create')
    case 'alter_customer':
      return buildCustomerXml(company, payload as unknown as CustomerPayload, 'Alter')
    case 'list_sales_ledgers':
      return buildListSalesLedgersXml(company)
    case 'list_godowns':
      return buildListGodownsXml(company)
    case 'check_sales_order_enabled':
      return buildCheckSalesOrderEnabledXml(company)
    case 'list_sales_orders':
      return buildListSalesOrdersXml(
        company,
        typeof payload.fromDate === 'string' && payload.fromDate ? payload.fromDate : undefined,
        typeof payload.toDate === 'string' && payload.toDate ? payload.toDate : undefined,
      )
    case 'create_sales_order':
      return buildSalesOrderXml(company, payload as unknown as SalesOrderPayload, 'Create')
    case 'alter_sales_order':
      return buildSalesOrderXml(company, payload as unknown as SalesOrderPayload, 'Alter')
  }
}
