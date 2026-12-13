import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/vue'
import BillingOptions from '../features/profile/components/BillingOptions.vue'
import { createSquareCheckout, getInvoices } from '../services/invoiceApi.js'

vi.mock('../services/invoiceApi.js', () => ({
  createSquareCheckout: vi.fn(),
  getInvoices: vi.fn(),
}))

const invoices = [
  {
    id: 41,
    invoiceNumber: 'INV-041',
    amount: '125.50',
    dueDate: '2026-12-01',
    description: 'Consulting services',
    status: 'Pending',
  },
  {
    id: 42,
    invoiceNumber: 'INV-042',
    amount: '75.00',
    dueDate: '2026-11-01',
    description: 'Additional consulting',
    status: 'Overdue',
  },
]

describe('BillingOptions', () => {
  beforeEach(() => {
    vi.mocked(getInvoices).mockReset().mockResolvedValue(invoices)
    vi.mocked(createSquareCheckout).mockReset().mockResolvedValue({
      checkoutUrl: 'https://square.link/u/test-checkout',
    })
  })

  afterEach(cleanup)

  it('loads invoices from the account API and creates a Square-hosted checkout link', async () => {
    render(BillingOptions)

    expect(await screen.findByText('Invoice #INV-041')).toBeTruthy()
    expect(screen.getByText('$125.50')).toBeTruthy()
    expect(screen.getByText('Invoice #INV-042')).toBeTruthy()

    await fireEvent.click(screen.getAllByRole('button', { name: /pay now/i })[0])

    expect(createSquareCheckout).toHaveBeenCalledWith(41)
    expect(await screen.findByRole('link', { name: /continue to square checkout/i })).toHaveProperty(
      'href',
      'https://square.link/u/test-checkout',
    )
  })

  it('shows invoice loading failures instead of substituting local demo invoices', async () => {
    vi.mocked(getInvoices).mockRejectedValueOnce(new Error('Please sign in again'))
    render(BillingOptions)

    expect((await screen.findByRole('alert')).textContent).toContain('Please sign in again')
    expect(screen.queryByRole('button', { name: /pay now/i })).toBeNull()
    expect(screen.queryByText(/no unpaid invoices/i)).toBeNull()
  })

  it('does not offer payment for invoices already marked paid', async () => {
    vi.mocked(getInvoices).mockResolvedValueOnce([
      { ...invoices[0], status: 'Paid' },
    ])
    render(BillingOptions)

    expect(await screen.findByText(/no unpaid invoices/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /pay now/i })).toBeNull()
  })
})
