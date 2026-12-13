<template>
  <section class="billing-section">
    <h2>Billing & Payments</h2>
    <p>Pay outstanding invoices securely through Square.</p>

    <p v-if="paymentReturned" class="success" role="status">
      You returned from Square checkout. Your invoice will be marked paid after Square confirms the payment.
    </p>
    <p v-if="loadingInvoices" role="status">Loading invoices…</p>
    <p v-if="invoiceError" class="error" role="alert">{{ invoiceError }}</p>

    <div class="invoices-container">
      <h3>Outstanding Invoices</h3>
      <div v-if="!loadingInvoices && !invoiceError && invoices.length === 0" class="no-invoices">
        <p>No unpaid invoices at this time.</p>
      </div>

      <div v-if="invoices.length" class="invoices-list">
        <div v-for="invoice in invoices" :key="invoice.id" class="invoice-card">
          <div class="invoice-header">
            <span class="invoice-id">Invoice #{{ invoice.invoiceNumber }}</span>
            <span :class="['status', invoice.status.toLowerCase()]">{{ invoice.status }}</span>
          </div>
          <div class="invoice-details">
            <div class="detail-row">
              <span class="label">Amount Due:</span>
              <span class="amount">${{ formatAmount(invoice.amount) }}</span>
            </div>
            <div class="detail-row">
              <span class="label">Due Date:</span>
              <span>{{ formatDate(invoice.dueDate) }}</span>
            </div>
            <div class="detail-row">
              <span class="label">Description:</span>
              <span>{{ invoice.description }}</span>
            </div>
          </div>
          <template v-if="['Pending', 'Overdue'].includes(invoice.status)">
            <button type="button" :disabled="processingInvoiceId !== null" @click="startCheckout(invoice)" class="btn-pay">
              {{ processingInvoiceId === invoice.id ? 'Preparing checkout…' : 'Pay Now' }}
            </button>
            <p v-if="checkoutUrls[invoice.id]" class="checkout-link">
              <a :href="checkoutUrls[invoice.id]" target="_blank" rel="noopener noreferrer">Continue to Square checkout</a>
            </p>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import { getInvoices, createSquareCheckout } from '../../../services/invoiceApi.js'

const invoices = ref([])
const loadingInvoices = ref(false)
const processingInvoiceId = ref(null)
const invoiceError = ref('')
const checkoutUrls = ref({})
const paymentReturned = ref(false)
onMounted(() => {
  const query = new URLSearchParams(window.location.search)
  paymentReturned.value = query.get('payment') === 'complete'
  loadInvoices()
})

async function loadInvoices() {
  loadingInvoices.value = true
  invoiceError.value = ''
  try {
    const result = await getInvoices()
    if (!Array.isArray(result)) {
      throw new Error('The invoice service returned an invalid response.')
    }
    invoices.value = result
      .filter((invoice) => invoice.status !== 'Paid')
      .map((invoice) => ({ ...invoice, amount: Number(invoice.amount) }))
  } catch (error) {
    invoiceError.value = error.message || 'Unable to load invoices.'
  } finally {
    loadingInvoices.value = false
  }
}

function formatAmount(amount) {
  return Number.isFinite(amount) ? amount.toFixed(2) : '0.00'
}

function formatDate(dateString) {
  const options = { year: 'numeric', month: 'long', day: 'numeric' }
  return new Date(dateString).toLocaleDateString('en-US', options)
}

async function startCheckout(invoice) {
  processingInvoiceId.value = invoice.id
  invoiceError.value = ''
  try {
    const result = await createSquareCheckout(invoice.id)
    const checkoutUrl = new URL(result.checkoutUrl)
    if (checkoutUrl.protocol !== 'https:' ||
        !['square.link', 'checkout.square.site'].includes(checkoutUrl.hostname)) {
      throw new Error('Square returned an invalid checkout link.')
    }
    checkoutUrls.value = { ...checkoutUrls.value, [invoice.id]: checkoutUrl.toString() }
  } catch (error) {
    invoiceError.value = error.message || 'Unable to start checkout.'
  } finally {
    processingInvoiceId.value = null
  }
}
</script>

<style scoped>
.billing-section {
  margin-bottom: 3rem;
  padding: 1.5rem;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-background-soft);
}

.billing-section h2 {
  color: var(--color-heading);
  margin-bottom: 1rem;
}

.billing-section h3 {
  color: var(--color-heading);
  margin-bottom: 1rem;
  font-size: 1.1rem;
}

.invoices-container {
  margin-bottom: 2rem;
}

.no-invoices {
  padding: 2rem;
  text-align: center;
  background: var(--color-background);
  border-radius: 4px;
  color: var(--color-text-secondary);
}

.invoices-list {
  display: grid;
  gap: 1rem;
}

.invoice-card {
  border: 1px solid var(--color-border);
  border-radius: 8px;
  padding: 1rem;
  background: var(--color-background);
}

.invoice-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.75rem;
}

.invoice-id {
  font-weight: 600;
  color: var(--color-heading);
}

.status {
  padding: 0.25rem 0.5rem;
  border-radius: 999px;
  font-size: 0.8rem;
  font-weight: 700;
  text-transform: uppercase;
}

.status.pending { background: #334155; color: #ffffff; }
.status.overdue { background: #334155; color: #ffffff; }
.invoice-details {
  display: grid;
  gap: 0.5rem;
  margin-bottom: 1rem;
}

.detail-row {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
}

.label {
  font-weight: 600;
  color: var(--color-text);
}

.amount {
  font-weight: 700;
  color: var(--accent);
}

.btn-pay {
  padding: 0.6rem 1rem;
  border-radius: 6px;
  border: none;
  cursor: pointer;
  font-weight: 600;
  background: var(--vt-c-indigo);
  color: white;
}

.btn-pay:hover {
  background: #1e293b;
}

.error {
  color: #b02a1d;
}

.success {
  color: #0c7a3f;
}

</style>
