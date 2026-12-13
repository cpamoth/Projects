import { apiRequest } from './apiClient.js'

export const getInvoices = () => apiRequest('/api/invoices')

export const createSquareCheckout = (invoiceId) => apiRequest(
  `/api/invoices/${encodeURIComponent(invoiceId)}/square-checkout`,
  { method: 'POST' }
)
