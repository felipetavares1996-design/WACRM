import { createHash } from 'node:crypto'

// Gera um hash SHA-256 simples para dados de usuário do CAPI.
function hashSHA256(value: string): string {
  if (!value || !value.trim()) {
    return ''
  }

  const normalized = value.trim().toLowerCase()
  return createHash('sha256').update(normalized).digest('hex')
}

// Normaliza telefone para hashing, preservando apenas dígitos.
function normalizePhoneForHash(phone: string): string {
  return phone.replace(/\D/g, '')
}

export type CapiPurchaseInput = {
  orderId: string
  value: number
  currency: string
  email?: string
  phone?: string
  cpf?: string
  firstName?: string
  ctwaClid?: string
  eventSourceUrl?: string
}

// Envia um evento Purchase para o Facebook Conversions API.
export async function sendPurchaseToCapi(
  input: CapiPurchaseInput
): Promise<{ ok: boolean; status: number; body: any }> {
  const pixelId = process.env.META_PIXEL_ID
  const token = process.env.META_CAPI_TOKEN

  if (!pixelId || !token) {
    console.warn(
      '[CAPI] META_PIXEL_ID ou META_CAPI_TOKEN ausentes — evento nao enviado'
    )
    return { ok: false, status: 0, body: { error: 'missing_env' } }
  }

  // Monta os dados do usuário apenas quando houver valor original.
  const userData: Record<string, string | string[]> = {}

  if (input.email) {
    userData.em = [hashSHA256(input.email)]
  }

  if (input.phone) {
    userData.ph = [hashSHA256(normalizePhoneForHash(input.phone))]
  }

  if (input.cpf) {
    userData.external_id = [hashSHA256(input.cpf)]
  }

  if (input.firstName) {
    userData.fn = [hashSHA256(input.firstName)]
  }

  if (input.ctwaClid) {
    userData.ctwa_clid = input.ctwaClid
  }

  // Monta o payload do evento Purchase.
  const payload: Record<string, any> = {
    data: [
      {
        event_name: 'Purchase',
        event_time: Math.floor(Date.now() / 1000),
        action_source: 'business_messaging',
        event_id: input.orderId,
        user_data: userData,
        custom_data: {
          currency: input.currency,
          value: input.value,
          order_id: input.orderId,
        },
      },
    ],
  }

  if (input.eventSourceUrl) {
    payload.data[0].event_source_url = input.eventSourceUrl
  }

  try {
    const url = `https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${token}`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })

    let body: any
    try {
      body = await response.json()
    } catch {
      body = await response.text()
    }

    console.log('[CAPI] Resposta Facebook:', response.status, body)
    return { ok: response.ok, status: response.status, body }
  } catch (err) {
    console.error('[CAPI] Erro de rede:', err)
    return { ok: false, status: 0, body: { error: String(err) } }
  }
}
