export type TallyOperation =
  | 'test_connection'
  | 'list_companies'
  | 'alter_company'
  | 'list_stock_groups'
  | 'list_units'
  | 'list_stock_items'
  | 'create_stock_item'
  | 'alter_stock_item'
  | 'list_ledger_groups'
  | 'list_customers'
  | 'create_customer'
  | 'alter_customer'
  | 'list_sales_ledgers'
  | 'list_godowns'
  | 'check_sales_order_enabled'
  | 'list_sales_orders'
  | 'create_sales_order'
  | 'alter_sales_order'

export const ALLOWED_OPERATIONS: ReadonlySet<string> = new Set<TallyOperation>([
  'test_connection',
  'list_companies',
  'alter_company',
  'list_stock_groups',
  'list_units',
  'list_stock_items',
  'create_stock_item',
  'alter_stock_item',
  'list_ledger_groups',
  'list_customers',
  'create_customer',
  'alter_customer',
  'list_sales_ledgers',
  'list_godowns',
  'check_sales_order_enabled',
  'list_sales_orders',
  'create_sales_order',
  'alter_sales_order',
])

export const WRITE_OPERATIONS: ReadonlySet<TallyOperation> = new Set<TallyOperation>([
  'alter_company',
  'create_stock_item',
  'alter_stock_item',
  'create_customer',
  'alter_customer',
  'create_sales_order',
  'alter_sales_order',
])

export const COMPANY_SCOPED_OPERATIONS: ReadonlySet<TallyOperation> = new Set<TallyOperation>([
  'alter_company',
  'list_stock_groups',
  'list_units',
  'list_stock_items',
  'create_stock_item',
  'alter_stock_item',
  'list_ledger_groups',
  'list_customers',
  'create_customer',
  'alter_customer',
  'list_sales_ledgers',
  'list_godowns',
  'check_sales_order_enabled',
  'list_sales_orders',
  'create_sales_order',
  'alter_sales_order',
])

export function isTallyOperation(value: unknown): value is TallyOperation {
  return typeof value === 'string' && ALLOWED_OPERATIONS.has(value)
}

export function isWriteOperation(operation: TallyOperation): boolean {
  return WRITE_OPERATIONS.has(operation)
}

export type ConnectorAction = 'heartbeat' | 'claim' | 'complete' | 'fail'

export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'unknown'

export type TallyWriteCounts = {
  created: number
  altered: number
  errors: number
  exceptions: number
  ignored: number
}

export type TallyResultData =
  | TallyCompany[]
  | TallyStockItem[]
  | TallyCustomer[]
  | TallySalesOrder[]
  | SalesOrderEnabledResult
  | string[]
  | { companies: string[] }
  | TallyWriteCounts

export type TallyResult<T = TallyResultData> = {
  success: boolean
  message: string
  data?: T
  rawXml?: string
}

export interface TallyCompany {
  name: string
  mailingName: string
  address: string
  state: string
  country: string
  pinCode: string
  gstin: string
  financialYearFrom: string
  booksFrom: string
}

export interface AlterCompanyPayload {
  originalName: string
  mailingName?: string
  address?: string
  state?: string
  country?: string
  pinCode?: string
}

export interface TallyStockItem {
  masterId: string
  name: string
  alias: string
  stockGroup: string
  unit: string
  hsnCode: string
  gstRate: string
  sellingRate: string
  closingBalance: string
}

export interface StockItemPayload {
  originalName?: string
  name: string
  alias?: string
  stockGroup?: string
  unit: string
  hsnCode?: string
  gstRate?: string
  sellingRate?: string
  applicableFrom?: string
}

export interface TallyCustomer {
  masterId: string
  name: string
  ledgerGroup: string
  address: string
  state: string
  pinCode: string
  gstin: string
  phone: string
  email: string
}

export interface CustomerPayload {
  originalName?: string
  name: string
  ledgerGroup: string
  address?: string
  state?: string
  country?: string
  pinCode?: string
  gstin?: string
  phone?: string
  email?: string
  applicableFrom?: string
}

export interface SalesOrderItem {
  itemName: string
  quantity: number
  unit: string
  rate: number
  amount: number
  godown?: string
}

export interface TallySalesOrder {
  masterId: string
  guid: string
  orderNumber: string
  date: string
  customerName: string
  salesLedger: string
  narration: string
  totalAmount: number
  items: SalesOrderItem[]
}

export interface SalesOrderPayload {
  masterId?: string
  originalDate?: string
  orderNumber: string
  date: string
  customerName: string
  salesLedger: string
  narration?: string
  items: SalesOrderItem[]
}

export interface SalesOrderEnabledResult {
  enabled: boolean
  voucherTypeName: string
  message: string
}

export interface TallyJob {
  id: string
  company: string
  operation: TallyOperation
  payload: Record<string, unknown>
  requestXml: string
  status: JobStatus
  result?: TallyResult
  error?: string
  idempotencyKey?: string
  createdAt: number
  claimedAt?: number
  completedAt?: number
}

export interface ConnectorStatusSnapshot {
  online: boolean
  lastSeen: number
  tallyConnected: boolean
  lastTallyConnectedAt: number
  lastError: string
  storageMode?: 'memory' | 'supabase'
  serverlessMemoryWarning?: boolean
}

function requireNonEmptyString(val: unknown, label: string, maxLen = 250): string {
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`${label} is required.`)
  }
  const trimmed = val.trim()
  if (trimmed.length > maxLen) {
    throw new Error(`${label} exceeds maximum length of ${maxLen} characters.`)
  }
  return trimmed
}

function optionalString(val: unknown, maxLen = 500): string {
  if (val === undefined || val === null) return ''
  const s = String(val).trim()
  if (s.length > maxLen) {
    throw new Error(`Text field exceeds maximum length of ${maxLen} characters.`)
  }
  return s
}

export function validateOperationPayload(
  operation: TallyOperation,
  company: string,
  rawPayload: unknown,
): Record<string, unknown> {
  if (COMPANY_SCOPED_OPERATIONS.has(operation) && !company.trim()) {
    throw new Error('Select an active Tally company first.')
  }

  const payload =
    rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : {}

  switch (operation) {
    case 'test_connection':
    case 'list_companies':
    case 'list_stock_groups':
    case 'list_units':
    case 'list_stock_items':
    case 'list_ledger_groups':
    case 'list_customers':
    case 'list_sales_ledgers':
    case 'list_godowns':
    case 'check_sales_order_enabled':
      return {}

    case 'list_sales_orders':
      return {
        fromDate: optionalString(payload.fromDate, 20),
        toDate: optionalString(payload.toDate, 20),
      }

    case 'alter_company':
      return {
        originalName: requireNonEmptyString(payload.originalName || company, 'Original company name'),
        mailingName: optionalString(payload.mailingName, 250),
        address: optionalString(payload.address, 500),
        state: optionalString(payload.state, 120),
        country: optionalString(payload.country, 120),
        pinCode: optionalString(payload.pinCode, 20),
      }

    case 'create_stock_item':
    case 'alter_stock_item': {
      const name = requireNonEmptyString(payload.name, 'Item name')
      const unit = requireNonEmptyString(payload.unit, 'Unit of measurement', 60)
      const gstRate = optionalString(payload.gstRate, 20)
      if (gstRate && (Number.isNaN(Number(gstRate)) || Number(gstRate) < 0 || Number(gstRate) > 100)) {
        throw new Error('GST rate must be a number between 0 and 100.')
      }
      const sellingRate = optionalString(payload.sellingRate, 30)
      if (sellingRate && (Number.isNaN(Number(sellingRate)) || Number(sellingRate) < 0)) {
        throw new Error('Selling rate must be a non-negative number.')
      }
      return {
        originalName:
          operation === 'alter_stock_item'
            ? requireNonEmptyString(payload.originalName, 'Original item name')
            : undefined,
        name,
        alias: optionalString(payload.alias, 150),
        stockGroup: optionalString(payload.stockGroup, 150),
        unit,
        hsnCode: optionalString(payload.hsnCode, 30),
        gstRate,
        sellingRate,
        applicableFrom: optionalString(payload.applicableFrom, 20),
      }
    }

    case 'create_customer':
    case 'alter_customer':
      return {
        originalName:
          operation === 'alter_customer'
            ? requireNonEmptyString(payload.originalName, 'Original customer name')
            : undefined,
        name: requireNonEmptyString(payload.name, 'Customer name'),
        ledgerGroup: requireNonEmptyString(payload.ledgerGroup || 'Sundry Debtors', 'Ledger group', 150),
        address: optionalString(payload.address, 500),
        state: optionalString(payload.state, 120),
        country: optionalString(payload.country || 'India', 120),
        pinCode: optionalString(payload.pinCode, 20),
        gstin: optionalString(payload.gstin, 25),
        phone: optionalString(payload.phone, 40),
        email: optionalString(payload.email, 150),
        applicableFrom: optionalString(payload.applicableFrom, 20),
      }

    case 'create_sales_order':
    case 'alter_sales_order': {
      const orderNumber = requireNonEmptyString(payload.orderNumber, 'Order number', 80)
      const date = requireNonEmptyString(payload.date, 'Order date', 20)
      const customerName = requireNonEmptyString(payload.customerName, 'Customer')
      const salesLedger = requireNonEmptyString(payload.salesLedger, 'Sales ledger')
      const rawItems = Array.isArray(payload.items) ? payload.items : []
      if (rawItems.length === 0) {
        throw new Error('Add at least one stock item row to the Sales Order.')
      }
      if (rawItems.length > 200) {
        throw new Error('Sales Order cannot exceed 200 item rows.')
      }

      const items: SalesOrderItem[] = rawItems.map((entry, idx) => {
        const row = (entry || {}) as Record<string, unknown>
        const itemName = requireNonEmptyString(row.itemName, `Item name (row ${idx + 1})`)
        const unit = requireNonEmptyString(row.unit, `Unit (row ${idx + 1})`, 60)
        const quantity = Number(row.quantity)
        const rate = Number(row.rate)
        if (!Number.isFinite(quantity) || quantity <= 0) {
          throw new Error(`Quantity must be greater than 0 (row ${idx + 1}).`)
        }
        if (!Number.isFinite(rate) || rate < 0) {
          throw new Error(`Rate must be 0 or greater (row ${idx + 1}).`)
        }
        const amount = Number((quantity * rate).toFixed(2))
        return {
          itemName,
          quantity,
          unit,
          rate,
          amount,
          godown: optionalString(row.godown, 150) || undefined,
        }
      })

      return {
        masterId:
          operation === 'alter_sales_order'
            ? requireNonEmptyString(payload.masterId, 'Sales Order Master ID', 50)
            : undefined,
        originalDate: optionalString(payload.originalDate, 20) || undefined,
        orderNumber,
        date,
        customerName,
        salesLedger,
        narration: optionalString(payload.narration, 500),
        items,
      }
    }
  }
}
