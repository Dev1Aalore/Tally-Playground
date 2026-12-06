import { useCallback, useEffect, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import {
  createTallyJob,
  getConnectorStatus,
  getTallyJobStatus,
} from '@/server/tally'
import {
  isWriteOperation,
  type ConnectorStatusSnapshot,
  type JobStatus,
  type SalesOrderEnabledResult,
  type SalesOrderItem,
  type TallyCompany,
  type TallyCustomer,
  type TallyOperation,
  type TallyResult,
  type TallySalesOrder,
  type TallyStockItem,
} from '@/lib/tally/types'

export const Route = createFileRoute('/')({
  component: TallyPlaygroundPage,
})

type TabKey = 'companies' | 'items' | 'customers' | 'sales_orders'

interface BannerState {
  kind: 'info' | 'ok' | 'err' | 'warn'
  text: string
  needsVerify?: boolean
}

interface DebugState {
  operation: string
  status: string
  requestXml: string
  responseXml: string
}

interface CompanyFormState {
  mode: 'create' | 'edit'
  originalName: string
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

interface ItemFormState {
  mode: 'create' | 'edit'
  originalName: string
  name: string
  alias: string
  stockGroup: string
  unit: string
  hsnCode: string
  gstRate: string
  sellingRate: string
}

interface CustomerFormState {
  mode: 'create' | 'edit'
  originalName: string
  name: string
  ledgerGroup: string
  address: string
  state: string
  pinCode: string
  gstin: string
  phone: string
  email: string
}

interface SalesOrderFormState {
  mode: 'create' | 'edit'
  masterId: string
  originalDate: string
  orderNumber: string
  date: string
  customerName: string
  salesLedger: string
  narration: string
  items: SalesOrderItem[]
}

const POLL_MS = 700
const MAX_WAIT_MS = 65_000

function todayIso(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatTime(ms: number): string {
  if (!ms) return 'Never'
  return new Date(ms).toLocaleTimeString()
}

function formatMoney(val: number): string {
  return Number.isFinite(val) ? val.toFixed(2) : '0.00'
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function emptyOrderRow(defaultUnit = 'Pcs'): SalesOrderItem {
  return { itemName: '', quantity: 1, unit: defaultUnit, rate: 0, amount: 0, godown: '' }
}

function TallyPlaygroundPage() {
  const [activeTab, setActiveTab] = useState<TabKey>('companies')
  const [search, setSearch] = useState('')

  // Connection state
  const [conn, setConn] = useState<ConnectorStatusSnapshot>({
    online: false,
    lastSeen: 0,
    tallyConnected: false,
    lastTallyConnectedAt: 0,
    lastError: '',
  })
  const [testingConn, setTestingConn] = useState(false)

  // Tally data (fetched live — never persisted in the app)
  const [companies, setCompanies] = useState<TallyCompany[]>([])
  const [activeCompany, setActiveCompany] = useState('')
  const [stockItems, setStockItems] = useState<TallyStockItem[]>([])
  const [stockGroups, setStockGroups] = useState<string[]>([])
  const [units, setUnits] = useState<string[]>([])
  const [customers, setCustomers] = useState<TallyCustomer[]>([])
  const [ledgerGroups, setLedgerGroups] = useState<string[]>([])
  const [salesOrders, setSalesOrders] = useState<TallySalesOrder[]>([])
  const [salesLedgers, setSalesLedgers] = useState<string[]>([])
  const [godowns, setGodowns] = useState<string[]>([])
  const [soEnabled, setSoEnabled] = useState<SalesOrderEnabledResult | null>(null)

  // UI operation states
  const [busy, setBusy] = useState(false)
  const [banner, setBanner] = useState<BannerState | null>(null)
  const [debug, setDebug] = useState<DebugState>({
    operation: '',
    status: '',
    requestXml: '',
    responseXml: '',
  })

  // Active form / view modals (inline panels)
  const [companyForm, setCompanyForm] = useState<CompanyFormState | null>(null)
  const [itemForm, setItemForm] = useState<ItemFormState | null>(null)
  const [customerForm, setCustomerForm] = useState<CustomerFormState | null>(null)
  const [soForm, setSoForm] = useState<SalesOrderFormState | null>(null)
  const [viewingOrder, setViewingOrder] = useState<TallySalesOrder | null>(null)
  const [submitKey, setSubmitKey] = useState<string>('')

  const pollConnectorStatus = useCallback(async () => {
    try {
      const status = await getConnectorStatus()
      setConn(status)
    } catch {
      setConn((prev) => ({
        ...prev,
        online: false,
        tallyConnected: false,
        lastError: 'Website server is currently unavailable.',
      }))
    }
  }, [])

  useEffect(() => {
    pollConnectorStatus()
    const id = setInterval(pollConnectorStatus, 4000)
    return () => clearInterval(id)
  }, [pollConnectorStatus])

  const runJob = useCallback(
    async <T = unknown>(
      operation: TallyOperation,
      options?: {
        company?: string
        payload?: Record<string, unknown>
        idempotencyKey?: string
        quiet?: boolean
      },
    ): Promise<{
      ok: boolean
      status: JobStatus | 'missing'
      result?: TallyResult<T>
      error?: string
    }> => {
      const company = options?.company ?? activeCompany
      const isWrite = isWriteOperation(operation)

      let created
      try {
        created = await createTallyJob({
          data: {
            operation,
            company,
            payload: options?.payload,
            idempotencyKey: options?.idempotencyKey,
          },
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to queue Tally job.'
        if (!options?.quiet) setBanner({ kind: 'err', text: msg })
        return { ok: false, status: 'failed', error: msg }
      }

      setDebug({
        operation,
        status: created.status,
        requestXml: created.requestXml,
        responseXml: '',
      })

      if (!options?.quiet) {
        setBanner({
          kind: 'info',
          text: conn.online
            ? `Queued ${operation} — waiting for local connector...`
            : `Queued ${operation} — local connector appears offline. Waiting for connector to pick up the job...`,
        })
      }

      const started = Date.now()
      while (Date.now() - started < MAX_WAIT_MS) {
        await new Promise((r) => setTimeout(r, POLL_MS))

        let snap
        try {
          snap = await getTallyJobStatus({ data: { jobId: created.jobId } })
        } catch {
          const msg = isWrite
            ? 'Lost connection to the website while waiting for a write operation. Verify in TallyPrime before retrying.'
            : 'Website server is temporarily unavailable.'
          if (!options?.quiet) {
            setBanner({ kind: isWrite ? 'warn' : 'err', text: msg, needsVerify: isWrite })
          }
          return { ok: false, status: isWrite ? 'unknown' : 'failed', error: msg }
        }

        if (!snap.found || snap.status === 'missing') {
          const msg =
            snap.error ||
            'Job disappeared because the website server restarted. Verify in TallyPrime before retrying.'
          setDebug((prev) => ({ ...prev, status: 'missing' }))
          if (!options?.quiet) {
            setBanner({ kind: isWrite ? 'warn' : 'err', text: msg, needsVerify: isWrite })
          }
          return { ok: false, status: 'missing', error: msg }
        }

        setDebug({
          operation,
          status: snap.status,
          requestXml: snap.requestXml || created.requestXml,
          responseXml: snap.result?.rawXml || '',
        })

        if (snap.status === 'processing') {
          if (!options?.quiet) {
            setBanner({ kind: 'info', text: `Processing ${operation} in TallyPrime...` })
          }
          continue
        }

        if (snap.status === 'pending') {
          continue
        }

        await pollConnectorStatus()

        if (snap.status === 'completed' && snap.result?.success) {
          if (!options?.quiet) {
            setBanner({ kind: 'ok', text: snap.result.message })
          }
          return {
            ok: true,
            status: 'completed',
            result: snap.result as TallyResult<T>,
          }
        }

        if (snap.status === 'unknown') {
          const msg =
            snap.error ||
            'Result unknown — verification required. Check TallyPrime before retrying.'
          if (!options?.quiet) {
            setBanner({ kind: 'warn', text: msg, needsVerify: true })
          }
          return { ok: false, status: 'unknown', error: msg }
        }

        const errMsg = snap.error || snap.result?.message || 'Operation failed in TallyPrime.'
        if (!options?.quiet) {
          setBanner({ kind: 'err', text: errMsg })
        }
        return {
          ok: false,
          status: 'failed',
          result: snap.result as TallyResult<T> | undefined,
          error: errMsg,
        }
      }

      const timeoutMsg = isWrite
        ? 'Timed out waiting for write result. Result unknown — verify in TallyPrime before retrying.'
        : 'Timed out waiting for the local connector. Ensure `node connector/tally-connector.mjs` and TallyPrime are running.'
      if (!options?.quiet) {
        setBanner({ kind: isWrite ? 'warn' : 'err', text: timeoutMsg, needsVerify: isWrite })
      }
      return { ok: false, status: isWrite ? 'unknown' : 'failed', error: timeoutMsg }
    },
    [activeCompany, conn.online, pollConnectorStatus],
  )

  const handleTestConnection = async () => {
    setTestingConn(true)
    const res = await runJob<{ companies: string[] }>('test_connection', { company: '' })
    if (res.ok) {
      // Also refresh full company list when connection succeeds
      const listRes = await runJob<TallyCompany[]>('list_companies', { company: '', quiet: true })
      if (listRes.ok && Array.isArray(listRes.result?.data)) {
        const fetched = listRes.result.data
        setCompanies(fetched)
        if (!activeCompany && fetched.length > 0 && fetched[0]) {
          setActiveCompany(fetched[0].name)
        }
      }
    }
    setTestingConn(false)
  }

  const refreshCompanies = async () => {
    setBusy(true)
    const res = await runJob<TallyCompany[]>('list_companies', { company: '' })
    if (res.ok && Array.isArray(res.result?.data)) {
      const list = res.result.data
      setCompanies(list)
      if (!activeCompany && list.length > 0 && list[0]) {
        setActiveCompany(list[0].name)
      } else if (activeCompany && !list.some((c) => c.name === activeCompany) && list[0]) {
        setActiveCompany(list[0].name)
      }
    }
    setBusy(false)
  }

  const refreshItems = async (companyOverride?: string) => {
    const targetCompany = companyOverride ?? activeCompany
    if (!targetCompany) {
      setBanner({ kind: 'warn', text: 'Select an active Tally company first.' })
      return
    }
    setBusy(true)
    const itemsRes = await runJob<TallyStockItem[]>('list_stock_items', { company: targetCompany })
    if (itemsRes.ok && Array.isArray(itemsRes.result?.data)) {
      setStockItems(itemsRes.result.data)
      const groupsRes = await runJob<string[]>('list_stock_groups', {
        company: targetCompany,
        quiet: true,
      })
      if (groupsRes.ok && Array.isArray(groupsRes.result?.data)) {
        setStockGroups(groupsRes.result.data)
      }
      const unitsRes = await runJob<string[]>('list_units', {
        company: targetCompany,
        quiet: true,
      })
      if (unitsRes.ok && Array.isArray(unitsRes.result?.data)) {
        setUnits(unitsRes.result.data)
      }
    }
    setBusy(false)
  }

  const refreshCustomers = async (companyOverride?: string) => {
    const targetCompany = companyOverride ?? activeCompany
    if (!targetCompany) {
      setBanner({ kind: 'warn', text: 'Select an active Tally company first.' })
      return
    }
    setBusy(true)
    const custRes = await runJob<TallyCustomer[]>('list_customers', { company: targetCompany })
    if (custRes.ok && Array.isArray(custRes.result?.data)) {
      setCustomers(custRes.result.data)
      const groupsRes = await runJob<string[]>('list_ledger_groups', {
        company: targetCompany,
        quiet: true,
      })
      if (groupsRes.ok && Array.isArray(groupsRes.result?.data)) {
        setLedgerGroups(groupsRes.result.data)
      }
    }
    setBusy(false)
  }

  const refreshSalesOrders = async (companyOverride?: string) => {
    const targetCompany = companyOverride ?? activeCompany
    if (!targetCompany) {
      setBanner({ kind: 'warn', text: 'Select an active Tally company first.' })
      return
    }
    setBusy(true)
    const checkRes = await runJob<SalesOrderEnabledResult>('check_sales_order_enabled', {
      company: targetCompany,
      quiet: true,
    })
    if (checkRes.ok && checkRes.result?.data) {
      setSoEnabled(checkRes.result.data)
    }

    const ordersRes = await runJob<TallySalesOrder[]>('list_sales_orders', {
      company: targetCompany,
    })
    if (ordersRes.ok && Array.isArray(ordersRes.result?.data)) {
      setSalesOrders(ordersRes.result.data)

      // Fetch dependent masters for Sales Order form dropdowns
      const [custRes, itemRes, slRes, gdRes] = [
        await runJob<TallyCustomer[]>('list_customers', { company: targetCompany, quiet: true }),
        await runJob<TallyStockItem[]>('list_stock_items', { company: targetCompany, quiet: true }),
        await runJob<string[]>('list_sales_ledgers', { company: targetCompany, quiet: true }),
        await runJob<string[]>('list_godowns', { company: targetCompany, quiet: true }),
      ]
      if (custRes.ok && Array.isArray(custRes.result?.data)) setCustomers(custRes.result.data)
      if (itemRes.ok && Array.isArray(itemRes.result?.data)) setStockItems(itemRes.result.data)
      if (slRes.ok && Array.isArray(slRes.result?.data)) setSalesLedgers(slRes.result.data)
      if (gdRes.ok && Array.isArray(gdRes.result?.data)) setGodowns(gdRes.result.data)
    }
    setBusy(false)
  }

  const refreshActiveTab = async () => {
    if (activeTab === 'companies') await refreshCompanies()
    else if (activeTab === 'items') await refreshItems()
    else if (activeTab === 'customers') await refreshCustomers()
    else await refreshSalesOrders()
  }

  const handleCompanyChange = (newCompany: string) => {
    setActiveCompany(newCompany)
    setStockItems([])
    setStockGroups([])
    setUnits([])
    setCustomers([])
    setLedgerGroups([])
    setSalesOrders([])
    setSalesLedgers([])
    setGodowns([])
    setSoEnabled(null)
    setItemForm(null)
    setCustomerForm(null)
    setSoForm(null)
    setViewingOrder(null)
  }

  // ---- Company Actions ----
  const openCreateCompany = () => {
    setCompanyForm({
      mode: 'create',
      originalName: '',
      name: '',
      mailingName: '',
      address: '',
      state: '',
      country: 'India',
      pinCode: '',
      gstin: '',
      financialYearFrom: todayIso(),
      booksFrom: todayIso(),
    })
  }

  const openEditCompany = (c: TallyCompany) => {
    setSubmitKey(newIdempotencyKey())
    setCompanyForm({
      mode: 'edit',
      originalName: c.name,
      name: c.name,
      mailingName: c.mailingName,
      address: c.address,
      state: c.state,
      country: c.country || 'India',
      pinCode: c.pinCode,
      gstin: c.gstin,
      financialYearFrom: c.financialYearFrom,
      booksFrom: c.booksFrom,
    })
  }

  const submitCompanyEdit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!companyForm || companyForm.mode !== 'edit') return
    setBusy(true)
    const res = await runJob('alter_company', {
      company: companyForm.originalName,
      payload: {
        originalName: companyForm.originalName,
        mailingName: companyForm.mailingName,
        address: companyForm.address,
        state: companyForm.state,
        country: companyForm.country,
        pinCode: companyForm.pinCode,
      },
      idempotencyKey: submitKey,
    })
    setBusy(false)
    if (res.ok) {
      setCompanyForm(null)
      await refreshCompanies()
    } else if (res.status === 'failed') {
      // Fresh key only on definite failure so user can correct and resubmit
      setSubmitKey(newIdempotencyKey())
    }
  }

  // ---- Stock Item Actions ----
  const openCreateItem = () => {
    setSubmitKey(newIdempotencyKey())
    setItemForm({
      mode: 'create',
      originalName: '',
      name: '',
      alias: '',
      stockGroup: stockGroups[0] || '',
      unit: units[0] || 'Pcs',
      hsnCode: '',
      gstRate: '',
      sellingRate: '',
    })
  }

  const openEditItem = (item: TallyStockItem) => {
    setSubmitKey(newIdempotencyKey())
    setItemForm({
      mode: 'edit',
      originalName: item.name,
      name: item.name,
      alias: item.alias,
      stockGroup: item.stockGroup,
      unit: item.unit,
      hsnCode: item.hsnCode,
      gstRate: item.gstRate,
      sellingRate: item.sellingRate,
    })
  }

  const submitItemForm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!itemForm) return
    const selectedComp = companies.find((c) => c.name === activeCompany)
    setBusy(true)
    const res = await runJob(
      itemForm.mode === 'create' ? 'create_stock_item' : 'alter_stock_item',
      {
        company: activeCompany,
        payload: {
          originalName: itemForm.mode === 'edit' ? itemForm.originalName : undefined,
          name: itemForm.name,
          alias: itemForm.alias,
          stockGroup: itemForm.stockGroup,
          unit: itemForm.unit,
          hsnCode: itemForm.hsnCode,
          gstRate: itemForm.gstRate,
          sellingRate: itemForm.sellingRate,
          applicableFrom: selectedComp?.booksFrom || selectedComp?.financialYearFrom || undefined,
        },
        idempotencyKey: submitKey,
      },
    )
    setBusy(false)
    if (res.ok) {
      setItemForm(null)
      await refreshItems()
    } else if (res.status === 'failed') {
      setSubmitKey(newIdempotencyKey())
    }
  }

  // ---- Customer Actions ----
  const openCreateCustomer = () => {
    setSubmitKey(newIdempotencyKey())
    setCustomerForm({
      mode: 'create',
      originalName: '',
      name: '',
      ledgerGroup: ledgerGroups.includes('Sundry Debtors') ? 'Sundry Debtors' : ledgerGroups[0] || 'Sundry Debtors',
      address: '',
      state: '',
      pinCode: '',
      gstin: '',
      phone: '',
      email: '',
    })
  }

  const openEditCustomer = (c: TallyCustomer) => {
    setSubmitKey(newIdempotencyKey())
    setCustomerForm({
      mode: 'edit',
      originalName: c.name,
      name: c.name,
      ledgerGroup: c.ledgerGroup || 'Sundry Debtors',
      address: c.address,
      state: c.state,
      pinCode: c.pinCode,
      gstin: c.gstin,
      phone: c.phone,
      email: c.email,
    })
  }

  const submitCustomerForm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!customerForm) return
    const selectedComp = companies.find((c) => c.name === activeCompany)
    setBusy(true)
    const res = await runJob(
      customerForm.mode === 'create' ? 'create_customer' : 'alter_customer',
      {
        company: activeCompany,
        payload: {
          originalName: customerForm.mode === 'edit' ? customerForm.originalName : undefined,
          name: customerForm.name,
          ledgerGroup: customerForm.ledgerGroup,
          address: customerForm.address,
          state: customerForm.state,
          pinCode: customerForm.pinCode,
          gstin: customerForm.gstin,
          phone: customerForm.phone,
          email: customerForm.email,
          applicableFrom: selectedComp?.booksFrom || selectedComp?.financialYearFrom || undefined,
        },
        idempotencyKey: submitKey,
      },
    )
    setBusy(false)
    if (res.ok) {
      setCustomerForm(null)
      await refreshCustomers()
    } else if (res.status === 'failed') {
      setSubmitKey(newIdempotencyKey())
    }
  }

  // ---- Sales Order Actions ----
  const openCreateSalesOrder = () => {
    setViewingOrder(null)
    setSubmitKey(newIdempotencyKey())
    setSoForm({
      mode: 'create',
      masterId: '',
      originalDate: '',
      orderNumber: `SO-${Date.now().toString().slice(-5)}`,
      date: todayIso(),
      customerName: customers[0]?.name || '',
      salesLedger: salesLedgers[0] || 'Sales',
      narration: '',
      items: [emptyOrderRow(units[0] || 'Pcs')],
    })
  }

  const openEditSalesOrder = (order: TallySalesOrder) => {
    if (!order.masterId) {
      setBanner({
        kind: 'err',
        text: 'Cannot edit this Sales Order because Tally did not return a verified Master ID. Refresh Sales Orders and try again.',
      })
      return
    }
    setViewingOrder(null)
    setSubmitKey(newIdempotencyKey())
    setSoForm({
      mode: 'edit',
      masterId: order.masterId,
      originalDate: order.date,
      orderNumber: order.orderNumber,
      date: order.date || todayIso(),
      customerName: order.customerName,
      salesLedger: order.salesLedger || salesLedgers[0] || 'Sales',
      narration: order.narration,
      items:
        order.items.length > 0
          ? order.items.map((i) => ({ ...i }))
          : [emptyOrderRow(units[0] || 'Pcs')],
    })
  }

  const updateSoRow = (idx: number, patch: Partial<SalesOrderItem>) => {
    setSoForm((prev) => {
      if (!prev) return prev
      const next = prev.items.map((row, i) => {
        if (i !== idx) return row
        const merged = { ...row, ...patch }
        if (patch.itemName !== undefined) {
          const found = stockItems.find((si) => si.name === patch.itemName)
          if (found) {
            if (found.unit) merged.unit = found.unit
            if (found.sellingRate && Number(found.sellingRate) > 0 && row.rate === 0) {
              merged.rate = Number(found.sellingRate)
            }
          }
        }
        const qty = Number(merged.quantity) || 0
        const rate = Number(merged.rate) || 0
        merged.amount = Number((qty * rate).toFixed(2))
        return merged
      })
      return { ...prev, items: next }
    })
  }

  const submitSalesOrderForm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!soForm) return
    setBusy(true)
    const res = await runJob(
      soForm.mode === 'create' ? 'create_sales_order' : 'alter_sales_order',
      {
        company: activeCompany,
        payload: {
          masterId: soForm.mode === 'edit' ? soForm.masterId : undefined,
          originalDate: soForm.mode === 'edit' ? soForm.originalDate : undefined,
          orderNumber: soForm.orderNumber,
          date: soForm.date,
          customerName: soForm.customerName,
          salesLedger: soForm.salesLedger,
          narration: soForm.narration,
          items: soForm.items,
        },
        idempotencyKey: submitKey,
      },
    )
    setBusy(false)
    if (res.ok) {
      setSoForm(null)
      await refreshSalesOrders()
    } else if (res.status === 'failed') {
      setSubmitKey(newIdempotencyKey())
    }
  }

  // Filtered lists
  const q = search.trim().toLowerCase()
  const filteredCompanies = companies.filter(
    (c) =>
      !q ||
      c.name.toLowerCase().includes(q) ||
      c.mailingName.toLowerCase().includes(q) ||
      c.state.toLowerCase().includes(q) ||
      c.gstin.toLowerCase().includes(q),
  )
  const filteredItems = stockItems.filter(
    (i) =>
      !q ||
      i.name.toLowerCase().includes(q) ||
      i.alias.toLowerCase().includes(q) ||
      i.stockGroup.toLowerCase().includes(q) ||
      i.hsnCode.toLowerCase().includes(q),
  )
  const filteredCustomers = customers.filter(
    (c) =>
      !q ||
      c.name.toLowerCase().includes(q) ||
      c.ledgerGroup.toLowerCase().includes(q) ||
      c.state.toLowerCase().includes(q) ||
      c.gstin.toLowerCase().includes(q) ||
      c.phone.toLowerCase().includes(q),
  )
  const filteredOrders = salesOrders.filter(
    (o) =>
      !q ||
      o.orderNumber.toLowerCase().includes(q) ||
      o.customerName.toLowerCase().includes(q) ||
      o.masterId.toLowerCase().includes(q) ||
      o.narration.toLowerCase().includes(q),
  )

  const soFormTotal = soForm
    ? soForm.items.reduce((sum, r) => sum + Number((Number(r.quantity) * Number(r.rate)).toFixed(2)), 0)
    : 0

  return (
    <div className="page">
      {/* Header */}
      <header className="app-header">
        <div className="container">
          <div className="header-row">
            <div>
              <h1 className="header-title">Tally Playground</h1>
              <div className="header-meta">
                Last heartbeat: {formatTime(conn.lastSeen)} · Last Tally OK:{' '}
                {formatTime(conn.lastTallyConnectedAt)}
              </div>
            </div>

            <div className="header-controls">
              <div className="status-group">
                <span className={`badge ${conn.online ? 'badge-ok' : 'badge-err'}`}>
                  <span className="dot" />
                  Local Connector: {conn.online ? 'Online' : 'Offline'}
                </span>
                <span
                  className={`badge ${
                    testingConn
                      ? 'badge-info'
                      : conn.tallyConnected
                        ? 'badge-ok'
                        : 'badge-err'
                  }`}
                >
                  <span className="dot" />
                  TallyPrime:{' '}
                  {testingConn ? 'Checking...' : conn.tallyConnected ? 'Connected' : 'Disconnected'}
                </span>
              </div>

              <select
                className="select company-select"
                aria-label="Active Tally Company"
                value={activeCompany}
                onChange={(e) => handleCompanyChange(e.target.value)}
              >
                <option value="">
                  {companies.length === 0 ? '-- Fetch companies first --' : '-- Select company --'}
                </option>
                {companies.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="btn btn-primary"
                disabled={testingConn || busy}
                onClick={handleTestConnection}
              >
                {testingConn ? 'Testing...' : 'Test Connection'}
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Tabs */}
      <nav className="tabs-bar">
        <div className="container">
          <div className="tabs-list">
            {(
              [
                ['companies', 'Companies'],
                ['items', 'Items'],
                ['customers', 'Customers'],
                ['sales_orders', 'Sales Orders'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`tab-btn ${activeTab === key ? 'active' : ''}`}
                onClick={() => {
                  setActiveTab(key)
                  setSearch('')
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </nav>

      {/* Main Content */}
      <main className="main">
        <div className="container">
          {/* Vercel serverless memory warning if Supabase env vars not configured */}
          {conn.serverlessMemoryWarning && (
            <div className="alert alert-info">
              <span>
                Running on Vercel with in-memory queue. For reliable serverless production across
                cold starts, run <code>supabase-schema.sql</code> in Supabase and add{' '}
                <code>SUPABASE_URL</code> and <code>SUPABASE_SERVICE_ROLE_KEY</code> in Vercel
                Environment Variables.
              </span>
            </div>
          )}

          {/* Connection troubleshooting notice when offline or Tally disconnected */}
          {(!conn.online || !conn.tallyConnected) && conn.lastError && (
            <div className="alert alert-warn">
              <span>{conn.lastError}</span>
            </div>
          )}

          {/* Operation status banner */}
          {banner && (
            <div className={`alert alert-${banner.kind}`}>
              <span>{banner.text}</span>
              <div className="alert-actions">
                {banner.needsVerify && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={refreshActiveTab}
                  >
                    Verify in Tally
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setBanner(null)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* ================= COMPANIES TAB ================= */}
          {activeTab === 'companies' && (
            <section>
              <div className="toolbar">
                <div className="toolbar-left">
                  <input
                    type="text"
                    className="input search-input"
                    placeholder="Search companies..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <span className="count-label">{filteredCompanies.length} loaded</span>
                </div>
                <div className="toolbar-right">
                  <button type="button" className="btn" disabled={busy} onClick={refreshCompanies}>
                    {busy ? 'Loading...' : 'Refresh'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={openCreateCompany}
                  >
                    Add Company
                  </button>
                </div>
              </div>

              {companyForm && (
                <div className="panel">
                  <div className="panel-header">
                    <h2 className="panel-title">
                      {companyForm.mode === 'create'
                        ? 'Create Company (TallyPrime Limitation)'
                        : `Edit Company: ${companyForm.originalName}`}
                    </h2>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setCompanyForm(null)}
                    >
                      Close
                    </button>
                  </div>
                  <div className="panel-body">
                    {companyForm.mode === 'create' ? (
                      <div className="alert alert-warn">
                        <span>
                          <strong>TallyPrime XML/TDL Limitation:</strong> TallyPrime does not
                          support creating a new company database folder on disk via external XML or
                          TDL requests. Create the test company manually inside TallyPrime (
                          <code>Alt+K → Create</code>), keep it open, and click{' '}
                          <strong>Refresh</strong>. This app will never simulate company creation.
                        </span>
                      </div>
                    ) : (
                      <div className="alert alert-info">
                        <span>
                          Sends <code>&lt;COMPANY ACTION=&quot;Alter&quot;&gt;</code> for supported
                          profile fields (Mailing Name, Address, State, Country, PIN Code). Company
                          name, GSTIN (TallyPrime 3+ Tax Unit), and financial/books dates must be
                          altered inside TallyPrime (<code>Alt+K → Alter</code> / <code>F11</code>).
                        </span>
                      </div>
                    )}

                    <form onSubmit={submitCompanyEdit}>
                      <div className="form-grid">
                        <div className="form-field">
                          <label className="form-label">Company Name</label>
                          <input
                            className="input"
                            value={companyForm.name}
                            readOnly={companyForm.mode === 'edit'}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, name: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Mailing Name</label>
                          <input
                            className="input"
                            value={companyForm.mailingName}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, mailingName: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">GSTIN</label>
                          <input
                            className="input"
                            value={companyForm.gstin}
                            readOnly={companyForm.mode === 'edit'}
                            placeholder="Set in Tally F11 → GST"
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, gstin: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field span-3">
                          <label className="form-label">Address (one line per address line)</label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={companyForm.address}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, address: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">State</label>
                          <input
                            className="input"
                            value={companyForm.state}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, state: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Country</label>
                          <input
                            className="input"
                            value={companyForm.country}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, country: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">PIN Code</label>
                          <input
                            className="input"
                            value={companyForm.pinCode}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, pinCode: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Financial Year Beginning</label>
                          <input
                            type="date"
                            className="input"
                            value={companyForm.financialYearFrom}
                            readOnly={companyForm.mode === 'edit'}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, financialYearFrom: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Books Beginning Date</label>
                          <input
                            type="date"
                            className="input"
                            value={companyForm.booksFrom}
                            readOnly={companyForm.mode === 'edit'}
                            onChange={(e) =>
                              setCompanyForm({ ...companyForm, booksFrom: e.target.value })
                            }
                          />
                        </div>
                      </div>

                      <div className="form-footer">
                        <span className="text-muted">
                          {companyForm.mode === 'create'
                            ? 'Create in TallyPrime (Alt+K → Create), then click Refresh.'
                            : 'Updates are verified against TallyPrime ALTERED count.'}
                        </span>
                        <div className="form-footer-actions">
                          <button
                            type="button"
                            className="btn"
                            onClick={() => setCompanyForm(null)}
                          >
                            Cancel
                          </button>
                          {companyForm.mode === 'edit' && (
                            <button type="submit" className="btn btn-primary" disabled={busy}>
                              {busy ? 'Saving...' : 'Save Changes'}
                            </button>
                          )}
                        </div>
                      </div>
                    </form>
                  </div>
                </div>
              )}

              {filteredCompanies.length === 0 ? (
                <div className="state-box">
                  No loaded companies yet. Open a company in TallyPrime and click{' '}
                  <strong>Refresh</strong> or <strong>Test Connection</strong>.
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Company Name</th>
                        <th>Mailing Name</th>
                        <th>State</th>
                        <th>PIN</th>
                        <th>GSTIN</th>
                        <th>FY From</th>
                        <th>Books From</th>
                        <th className="cell-actions">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredCompanies.map((c) => {
                        const isActive = c.name === activeCompany
                        return (
                          <tr key={c.name} className={isActive ? 'row-selected' : undefined}>
                            <td>
                              <strong>{c.name}</strong>
                              {isActive && <span className="text-muted"> (Active)</span>}
                            </td>
                            <td>{c.mailingName || '—'}</td>
                            <td>{c.state || '—'}</td>
                            <td>{c.pinCode || '—'}</td>
                            <td className="cell-mono">{c.gstin || '—'}</td>
                            <td>{c.financialYearFrom || '—'}</td>
                            <td>{c.booksFrom || '—'}</td>
                            <td className="cell-actions">
                              {!isActive && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => handleCompanyChange(c.name)}
                                >
                                  Select
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busy}
                                onClick={() => openEditCompany(c)}
                              >
                                Edit
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {/* ================= STOCK ITEMS TAB ================= */}
          {activeTab === 'items' && (
            <section>
              {!activeCompany && (
                <div className="alert alert-warn">
                  <span>Select an active company from the header dropdown first.</span>
                </div>
              )}

              <div className="toolbar">
                <div className="toolbar-left">
                  <input
                    type="text"
                    className="input search-input"
                    placeholder="Search items by name, alias, group, HSN..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <span className="count-label">{filteredItems.length} item(s)</span>
                </div>
                <div className="toolbar-right">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !activeCompany}
                    onClick={() => refreshItems()}
                  >
                    {busy ? 'Loading...' : 'Refresh'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !activeCompany}
                    onClick={openCreateItem}
                  >
                    Add Item
                  </button>
                </div>
              </div>

              {itemForm && (
                <div className="panel">
                  <div className="panel-header">
                    <h2 className="panel-title">
                      {itemForm.mode === 'create'
                        ? 'Create Stock Item'
                        : `Edit Stock Item: ${itemForm.originalName}`}
                    </h2>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setItemForm(null)}
                    >
                      Close
                    </button>
                  </div>
                  <div className="panel-body">
                    <form onSubmit={submitItemForm}>
                      <div className="form-grid">
                        <div className="form-field">
                          <label className="form-label">
                            Item Name<span className="form-required">*</span>
                          </label>
                          <input
                            className="input"
                            required
                            value={itemForm.name}
                            onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })}
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Item Code / Alias</label>
                          <input
                            className="input"
                            value={itemForm.alias}
                            onChange={(e) => setItemForm({ ...itemForm, alias: e.target.value })}
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Stock Group</label>
                          {stockGroups.length > 0 ? (
                            <select
                              className="select"
                              value={itemForm.stockGroup}
                              onChange={(e) =>
                                setItemForm({ ...itemForm, stockGroup: e.target.value })
                              }
                            >
                              <option value="">Primary (Default)</option>
                              {stockGroups.map((g) => (
                                <option key={g} value={g}>
                                  {g}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              className="input"
                              placeholder="Primary (or click Refresh to load groups)"
                              value={itemForm.stockGroup}
                              onChange={(e) =>
                                setItemForm({ ...itemForm, stockGroup: e.target.value })
                              }
                            />
                          )}
                        </div>
                        <div className="form-field">
                          <label className="form-label">
                            Unit of Measurement<span className="form-required">*</span>
                          </label>
                          {units.length > 0 ? (
                            <select
                              className="select"
                              required
                              value={itemForm.unit}
                              onChange={(e) => setItemForm({ ...itemForm, unit: e.target.value })}
                            >
                              <option value="">-- Select unit --</option>
                              {!units.includes(itemForm.unit) && itemForm.unit && (
                                <option value={itemForm.unit}>{itemForm.unit}</option>
                              )}
                              {units.map((u) => (
                                <option key={u} value={u}>
                                  {u}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              className="input"
                              required
                              placeholder="e.g. Nos, Pcs (must exist in Tally)"
                              value={itemForm.unit}
                              onChange={(e) => setItemForm({ ...itemForm, unit: e.target.value })}
                            />
                          )}
                        </div>
                        <div className="form-field">
                          <label className="form-label">HSN Code</label>
                          <input
                            className="input"
                            value={itemForm.hsnCode}
                            onChange={(e) => setItemForm({ ...itemForm, hsnCode: e.target.value })}
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">GST Rate (%)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            max="100"
                            className="input"
                            placeholder="e.g. 18"
                            value={itemForm.gstRate}
                            onChange={(e) => setItemForm({ ...itemForm, gstRate: e.target.value })}
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Standard Selling Rate</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            className="input"
                            placeholder="Optional"
                            value={itemForm.sellingRate}
                            onChange={(e) =>
                              setItemForm({ ...itemForm, sellingRate: e.target.value })
                            }
                          />
                        </div>
                      </div>

                      <div className="form-footer">
                        <span className="text-muted">
                          {itemForm.mode === 'edit'
                            ? `Altering existing master "${itemForm.originalName}" (renaming preserves identity).`
                            : 'Dependent Stock Group and Unit must exist in TallyPrime.'}
                        </span>
                        <div className="form-footer-actions">
                          <button type="button" className="btn" onClick={() => setItemForm(null)}>
                            Cancel
                          </button>
                          <button type="submit" className="btn btn-primary" disabled={busy}>
                            {busy ? 'Saving...' : itemForm.mode === 'create' ? 'Create Item' : 'Save Changes'}
                          </button>
                        </div>
                      </div>
                    </form>
                  </div>
                </div>
              )}

              {filteredItems.length === 0 ? (
                <div className="state-box">
                  No stock items loaded. Click <strong>Refresh</strong> to fetch stock items,
                  groups, and units from TallyPrime.
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Item Name</th>
                        <th>Alias / Code</th>
                        <th>Stock Group</th>
                        <th>Unit</th>
                        <th>HSN</th>
                        <th className="cell-num">GST %</th>
                        <th className="cell-num">Selling Rate</th>
                        <th className="cell-num">Closing</th>
                        <th className="cell-actions">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredItems.map((item) => (
                        <tr key={item.masterId || item.name}>
                          <td>
                            <strong>{item.name}</strong>
                          </td>
                          <td>{item.alias || '—'}</td>
                          <td>{item.stockGroup || 'Primary'}</td>
                          <td>{item.unit || '—'}</td>
                          <td className="cell-mono">{item.hsnCode || '—'}</td>
                          <td className="cell-num">{item.gstRate ? `${item.gstRate}%` : '—'}</td>
                          <td className="cell-num">{item.sellingRate || '—'}</td>
                          <td className="cell-num">{item.closingBalance || '—'}</td>
                          <td className="cell-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => openEditItem(item)}
                            >
                              Edit
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {/* ================= CUSTOMERS TAB ================= */}
          {activeTab === 'customers' && (
            <section>
              {!activeCompany && (
                <div className="alert alert-warn">
                  <span>Select an active company from the header dropdown first.</span>
                </div>
              )}

              <div className="toolbar">
                <div className="toolbar-left">
                  <input
                    type="text"
                    className="input search-input"
                    placeholder="Search customers by name, state, GSTIN, phone..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <span className="count-label">{filteredCustomers.length} customer(s)</span>
                </div>
                <div className="toolbar-right">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !activeCompany}
                    onClick={() => refreshCustomers()}
                  >
                    {busy ? 'Loading...' : 'Refresh'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !activeCompany}
                    onClick={openCreateCustomer}
                  >
                    Add Customer
                  </button>
                </div>
              </div>

              {customerForm && (
                <div className="panel">
                  <div className="panel-header">
                    <h2 className="panel-title">
                      {customerForm.mode === 'create'
                        ? 'Create Customer Ledger'
                        : `Edit Customer: ${customerForm.originalName}`}
                    </h2>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setCustomerForm(null)}
                    >
                      Close
                    </button>
                  </div>
                  <div className="panel-body">
                    <form onSubmit={submitCustomerForm}>
                      <div className="form-grid">
                        <div className="form-field">
                          <label className="form-label">
                            Customer Name<span className="form-required">*</span>
                          </label>
                          <input
                            className="input"
                            required
                            value={customerForm.name}
                            onChange={(e) =>
                              setCustomerForm({ ...customerForm, name: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">
                            Ledger Group<span className="form-required">*</span>
                          </label>
                          {ledgerGroups.length > 0 ? (
                            <select
                              className="select"
                              required
                              value={customerForm.ledgerGroup}
                              onChange={(e) =>
                                setCustomerForm({ ...customerForm, ledgerGroup: e.target.value })
                              }
                            >
                              {!ledgerGroups.includes(customerForm.ledgerGroup) && (
                                <option value={customerForm.ledgerGroup}>
                                  {customerForm.ledgerGroup}
                                </option>
                              )}
                              {ledgerGroups.map((g) => (
                                <option key={g} value={g}>
                                  {g}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              className="input"
                              required
                              value={customerForm.ledgerGroup}
                              onChange={(e) =>
                                setCustomerForm({ ...customerForm, ledgerGroup: e.target.value })
                              }
                            />
                          )}
                        </div>
                        <div className="form-field">
                          <label className="form-label">GSTIN</label>
                          <input
                            className="input"
                            placeholder="15-char GSTIN (optional)"
                            value={customerForm.gstin}
                            onChange={(e) =>
                              setCustomerForm({ ...customerForm, gstin: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field span-3">
                          <label className="form-label">Address</label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={customerForm.address}
                            onChange={(e) =>
                              setCustomerForm({ ...customerForm, address: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">State</label>
                          <input
                            className="input"
                            value={customerForm.state}
                            onChange={(e) =>
                              setCustomerForm({ ...customerForm, state: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">PIN Code</label>
                          <input
                            className="input"
                            value={customerForm.pinCode}
                            onChange={(e) =>
                              setCustomerForm({ ...customerForm, pinCode: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Phone Number</label>
                          <input
                            className="input"
                            value={customerForm.phone}
                            onChange={(e) =>
                              setCustomerForm({ ...customerForm, phone: e.target.value })
                            }
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">Email Address</label>
                          <input
                            type="email"
                            className="input"
                            value={customerForm.email}
                            onChange={(e) =>
                              setCustomerForm({ ...customerForm, email: e.target.value })
                            }
                          />
                        </div>
                      </div>

                      <div className="form-footer">
                        <span className="text-muted">
                          {customerForm.mode === 'edit'
                            ? `Altering ledger "${customerForm.originalName}" (preserves opening balance and identity).`
                            : 'Creates a Ledger master under Sundry Debtors (or selected group).'}
                        </span>
                        <div className="form-footer-actions">
                          <button
                            type="button"
                            className="btn"
                            onClick={() => setCustomerForm(null)}
                          >
                            Cancel
                          </button>
                          <button type="submit" className="btn btn-primary" disabled={busy}>
                            {busy
                              ? 'Saving...'
                              : customerForm.mode === 'create'
                                ? 'Create Customer'
                                : 'Save Changes'}
                          </button>
                        </div>
                      </div>
                    </form>
                  </div>
                </div>
              )}

              {filteredCustomers.length === 0 ? (
                <div className="state-box">
                  No customer ledgers loaded. Click <strong>Refresh</strong> to fetch Sundry
                  Debtors from TallyPrime.
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Customer Name</th>
                        <th>Ledger Group</th>
                        <th>State</th>
                        <th>PIN</th>
                        <th>GSTIN</th>
                        <th>Phone</th>
                        <th>Email</th>
                        <th className="cell-actions">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredCustomers.map((c) => (
                        <tr key={c.masterId || c.name}>
                          <td>
                            <strong>{c.name}</strong>
                          </td>
                          <td>{c.ledgerGroup}</td>
                          <td>{c.state || '—'}</td>
                          <td>{c.pinCode || '—'}</td>
                          <td className="cell-mono">{c.gstin || '—'}</td>
                          <td>{c.phone || '—'}</td>
                          <td>{c.email || '—'}</td>
                          <td className="cell-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => openEditCustomer(c)}
                            >
                              Edit
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {/* ================= SALES ORDERS TAB ================= */}
          {activeTab === 'sales_orders' && (
            <section>
              {!activeCompany && (
                <div className="alert alert-warn">
                  <span>Select an active company from the header dropdown first.</span>
                </div>
              )}

              {soEnabled && !soEnabled.enabled && (
                <div className="alert alert-err">
                  <span>{soEnabled.message}</span>
                </div>
              )}

              <div className="toolbar">
                <div className="toolbar-left">
                  <input
                    type="text"
                    className="input search-input"
                    placeholder="Search by order no., customer, Master ID..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <span className="count-label">{filteredOrders.length} order(s)</span>
                </div>
                <div className="toolbar-right">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !activeCompany}
                    onClick={() => refreshSalesOrders()}
                  >
                    {busy ? 'Loading...' : 'Refresh'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !activeCompany}
                    onClick={openCreateSalesOrder}
                  >
                    Add Sales Order
                  </button>
                </div>
              </div>

              {/* View Sales Order Details */}
              {viewingOrder && (
                <div className="panel">
                  <div className="panel-header">
                    <h2 className="panel-title">
                      Sales Order: {viewingOrder.orderNumber} (Master ID: {viewingOrder.masterId || 'N/A'})
                    </h2>
                    <div className="form-footer-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => openEditSalesOrder(viewingOrder)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setViewingOrder(null)}
                      >
                        Close
                      </button>
                    </div>
                  </div>
                  <div className="panel-body">
                    <div className="detail-grid">
                      <div>
                        <div className="detail-item-label">Order Number</div>
                        <div className="detail-item-value">{viewingOrder.orderNumber}</div>
                      </div>
                      <div>
                        <div className="detail-item-label">Date</div>
                        <div className="detail-item-value">{viewingOrder.date}</div>
                      </div>
                      <div>
                        <div className="detail-item-label">Customer</div>
                        <div className="detail-item-value">{viewingOrder.customerName}</div>
                      </div>
                      <div>
                        <div className="detail-item-label">Sales Ledger</div>
                        <div className="detail-item-value">{viewingOrder.salesLedger}</div>
                      </div>
                    </div>
                    {viewingOrder.narration && (
                      <div style={{ marginBottom: 10 }}>
                        <span className="detail-item-label">Narration: </span>
                        <span>{viewingOrder.narration}</span>
                      </div>
                    )}
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Item Name</th>
                            <th className="cell-num">Qty</th>
                            <th>Unit</th>
                            <th className="cell-num">Rate</th>
                            <th className="cell-num">Amount</th>
                          </tr>
                        </thead>
                        <tbody>
                          {viewingOrder.items.map((item, idx) => (
                            <tr key={`${item.itemName}-${idx}`}>
                              <td>{item.itemName}</td>
                              <td className="cell-num">{item.quantity}</td>
                              <td>{item.unit}</td>
                              <td className="cell-num">{formatMoney(item.rate)}</td>
                              <td className="cell-num">{formatMoney(item.amount)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="so-total-row">
                      <span>Order Total: {formatMoney(viewingOrder.totalAmount)}</span>
                    </div>
                  </div>
                </div>
              )}

              {/* Create / Edit Sales Order Form */}
              {soForm && (
                <div className="panel">
                  <div className="panel-header">
                    <h2 className="panel-title">
                      {soForm.mode === 'create'
                        ? 'Create Sales Order'
                        : `Edit Sales Order: ${soForm.orderNumber} (Master ID: ${soForm.masterId})`}
                    </h2>
                    <button type="button" className="btn btn-sm" onClick={() => setSoForm(null)}>
                      Close
                    </button>
                  </div>
                  <div className="panel-body">
                    <form onSubmit={submitSalesOrderForm}>
                      <div className="form-grid">
                        <div className="form-field">
                          <label className="form-label">
                            Order Number<span className="form-required">*</span>
                          </label>
                          <input
                            className="input"
                            required
                            value={soForm.orderNumber}
                            onChange={(e) => setSoForm({ ...soForm, orderNumber: e.target.value })}
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">
                            Date<span className="form-required">*</span>
                          </label>
                          <input
                            type="date"
                            className="input"
                            required
                            value={soForm.date}
                            onChange={(e) => setSoForm({ ...soForm, date: e.target.value })}
                          />
                        </div>
                        <div className="form-field">
                          <label className="form-label">
                            Customer<span className="form-required">*</span>
                          </label>
                          {customers.length > 0 ? (
                            <select
                              className="select"
                              required
                              value={soForm.customerName}
                              onChange={(e) =>
                                setSoForm({ ...soForm, customerName: e.target.value })
                              }
                            >
                              <option value="">-- Select customer --</option>
                              {!customers.some((c) => c.name === soForm.customerName) &&
                                soForm.customerName && (
                                  <option value={soForm.customerName}>{soForm.customerName}</option>
                                )}
                              {customers.map((c) => (
                                <option key={c.name} value={c.name}>
                                  {c.name}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              className="input"
                              required
                              placeholder="Exact Tally customer ledger name"
                              value={soForm.customerName}
                              onChange={(e) =>
                                setSoForm({ ...soForm, customerName: e.target.value })
                              }
                            />
                          )}
                        </div>
                        <div className="form-field">
                          <label className="form-label">
                            Sales Ledger<span className="form-required">*</span>
                          </label>
                          {salesLedgers.length > 0 ? (
                            <select
                              className="select"
                              required
                              value={soForm.salesLedger}
                              onChange={(e) =>
                                setSoForm({ ...soForm, salesLedger: e.target.value })
                              }
                            >
                              {!salesLedgers.includes(soForm.salesLedger) && soForm.salesLedger && (
                                <option value={soForm.salesLedger}>{soForm.salesLedger}</option>
                              )}
                              {salesLedgers.map((l) => (
                                <option key={l} value={l}>
                                  {l}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              className="input"
                              required
                              placeholder="e.g. Sales"
                              value={soForm.salesLedger}
                              onChange={(e) =>
                                setSoForm({ ...soForm, salesLedger: e.target.value })
                              }
                            />
                          )}
                        </div>
                        <div className="form-field span-2">
                          <label className="form-label">Narration</label>
                          <input
                            className="input"
                            value={soForm.narration}
                            onChange={(e) => setSoForm({ ...soForm, narration: e.target.value })}
                          />
                        </div>
                      </div>

                      {/* Stock item rows */}
                      <div style={{ marginTop: 14 }}>
                        <div className="toolbar" style={{ marginBottom: 4 }}>
                          <strong style={{ fontSize: 12.5 }}>Stock Items</strong>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              setSoForm({
                                ...soForm,
                                items: [...soForm.items, emptyOrderRow(units[0] || 'Pcs')],
                              })
                            }
                          >
                            + Add Item
                          </button>
                        </div>

                        <table className="so-lines-table">
                          <thead>
                            <tr>
                              <th style={{ width: '34%' }}>Item Name</th>
                              <th style={{ width: '11%' }}>Qty</th>
                              <th style={{ width: '11%' }}>Unit</th>
                              <th style={{ width: '14%' }}>Rate</th>
                              {godowns.length > 0 && <th style={{ width: '14%' }}>Godown</th>}
                              <th style={{ width: '11%', textAlign: 'right' }}>Amount</th>
                              <th style={{ width: '70px' }} />
                            </tr>
                          </thead>
                          <tbody>
                            {soForm.items.map((row, idx) => (
                              <tr key={idx}>
                                <td>
                                  {stockItems.length > 0 ? (
                                    <select
                                      className="select"
                                      required
                                      value={row.itemName}
                                      onChange={(e) =>
                                        updateSoRow(idx, { itemName: e.target.value })
                                      }
                                    >
                                      <option value="">-- Select item --</option>
                                      {!stockItems.some((s) => s.name === row.itemName) &&
                                        row.itemName && (
                                          <option value={row.itemName}>{row.itemName}</option>
                                        )}
                                      {stockItems.map((s) => (
                                        <option key={s.name} value={s.name}>
                                          {s.name}
                                        </option>
                                      ))}
                                    </select>
                                  ) : (
                                    <input
                                      className="input"
                                      required
                                      placeholder="Exact Tally stock item"
                                      value={row.itemName}
                                      onChange={(e) =>
                                        updateSoRow(idx, { itemName: e.target.value })
                                      }
                                    />
                                  )}
                                </td>
                                <td>
                                  <input
                                    type="number"
                                    className="input"
                                    min="0.001"
                                    step="any"
                                    required
                                    value={row.quantity}
                                    onChange={(e) =>
                                      updateSoRow(idx, { quantity: Number(e.target.value) })
                                    }
                                  />
                                </td>
                                <td>
                                  <input
                                    className="input"
                                    required
                                    value={row.unit}
                                    onChange={(e) => updateSoRow(idx, { unit: e.target.value })}
                                  />
                                </td>
                                <td>
                                  <input
                                    type="number"
                                    className="input"
                                    min="0"
                                    step="any"
                                    required
                                    value={row.rate}
                                    onChange={(e) =>
                                      updateSoRow(idx, { rate: Number(e.target.value) })
                                    }
                                  />
                                </td>
                                {godowns.length > 0 && (
                                  <td>
                                    <select
                                      className="select"
                                      value={row.godown || ''}
                                      onChange={(e) =>
                                        updateSoRow(idx, { godown: e.target.value })
                                      }
                                    >
                                      <option value="">Default</option>
                                      {godowns.map((g) => (
                                        <option key={g} value={g}>
                                          {g}
                                        </option>
                                      ))}
                                    </select>
                                  </td>
                                )}
                                <td className="cell-num">{formatMoney(row.amount)}</td>
                                <td className="cell-actions">
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger"
                                    disabled={soForm.items.length <= 1}
                                    onClick={() =>
                                      setSoForm({
                                        ...soForm,
                                        items: soForm.items.filter((_, i) => i !== idx),
                                      })
                                    }
                                  >
                                    Remove
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>

                        <div className="so-total-row">
                          <span>Order Total: {formatMoney(soFormTotal)}</span>
                        </div>
                      </div>

                      <div className="form-footer">
                        <span className="text-muted">
                          {soForm.mode === 'edit'
                            ? `Altering Sales Order via Master ID ${soForm.masterId} (VCHTYPE="Sales Order").`
                            : 'Creates a genuine Sales Order voucher (VCHTYPE="Sales Order", not a Sales Invoice).'}
                        </span>
                        <div className="form-footer-actions">
                          <button type="button" className="btn" onClick={() => setSoForm(null)}>
                            Cancel
                          </button>
                          <button type="submit" className="btn btn-primary" disabled={busy}>
                            {busy
                              ? 'Saving...'
                              : soForm.mode === 'create'
                                ? 'Create Sales Order'
                                : 'Save Changes'}
                          </button>
                        </div>
                      </div>
                    </form>
                  </div>
                </div>
              )}

              {filteredOrders.length === 0 ? (
                <div className="state-box">
                  No Sales Orders loaded. Click <strong>Refresh</strong> to check Sales Order
                  status and fetch existing orders from TallyPrime.
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Master ID</th>
                        <th>Order No.</th>
                        <th>Date</th>
                        <th>Customer</th>
                        <th>Sales Ledger</th>
                        <th className="cell-num">Items</th>
                        <th className="cell-num">Total</th>
                        <th className="cell-actions">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredOrders.map((o) => (
                        <tr key={o.masterId || `${o.orderNumber}-${o.date}`}>
                          <td className="cell-mono">{o.masterId || '—'}</td>
                          <td>
                            <strong>{o.orderNumber}</strong>
                          </td>
                          <td>{o.date || '—'}</td>
                          <td>{o.customerName}</td>
                          <td>{o.salesLedger}</td>
                          <td className="cell-num">{o.items.length}</td>
                          <td className="cell-num">{formatMoney(o.totalAmount)}</td>
                          <td className="cell-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                setSoForm(null)
                                setViewingOrder(o)
                              }}
                            >
                              View
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => openEditSalesOrder(o)}
                            >
                              Edit
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {/* Collapsible XML Debug Section */}
          <details className="debug-box">
            <summary>
              XML Debug{debug.operation ? ` — Last: ${debug.operation} (${debug.status})` : ''}
            </summary>
            <div className="debug-grid">
              <div>
                <div className="form-label">Last XML Request</div>
                <pre className="debug-pre">{debug.requestXml || '(No request sent yet)'}</pre>
              </div>
              <div>
                <div className="form-label">Last XML Response</div>
                <pre className="debug-pre">{debug.responseXml || '(No response received yet)'}</pre>
              </div>
            </div>
          </details>
        </div>
      </main>
    </div>
  )
}
