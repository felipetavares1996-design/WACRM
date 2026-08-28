/**
 * scripts/seed-verify-token.mjs
 *
 * Insere ou atualiza o verify_token na tabela whatsapp_config
 * usando a mesma lógica encrypt() (AES-256-GCM) do código da aplicação.
 *
 * Uso:
 *   node scripts/seed-verify-token.mjs
 */

import crypto from 'crypto'
import { createClient } from '@supabase/supabase-js'
import { readFileSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'

// ---------------------------------------------------------------------------
// Carrega .env.local manualmente (sem dependência de dotenv)
// ---------------------------------------------------------------------------
const __dirname = dirname(fileURLToPath(import.meta.url))
const envPath = resolve(__dirname, '..', '.env.local')

try {
  const raw = readFileSync(envPath, 'utf8')
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const val = trimmed.slice(eqIdx + 1).trim()
    if (!process.env[key]) process.env[key] = val
  }
  console.log('✅ .env.local carregado')
} catch {
  console.error('❌ Não foi possível ler .env.local em:', envPath)
  process.exit(1)
}

// ---------------------------------------------------------------------------
// Replica exata de encrypt() / decrypt() de src/lib/whatsapp/encryption.ts
// ---------------------------------------------------------------------------
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY
const GCM_IV_LENGTH = 12

if (!ENCRYPTION_KEY) {
  console.error('❌ ENCRYPTION_KEY não encontrada nas variáveis de ambiente')
  process.exit(1)
}

function encrypt(text) {
  const iv = crypto.randomBytes(GCM_IV_LENGTH)
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(ENCRYPTION_KEY, 'hex'), iv)
  let encrypted = cipher.update(text, 'utf8', 'hex')
  encrypted += cipher.final('hex')
  const authTag = cipher.getAuthTag()
  return `${iv.toString('hex')}:${encrypted}:${authTag.toString('hex')}`
}

function decrypt(encryptedText) {
  const parts = encryptedText.split(':')
  if (parts.length === 3) {
    const [ivHex, ctHex, tagHex] = parts
    const iv = Buffer.from(ivHex, 'hex')
    const authTag = Buffer.from(tagHex, 'hex')
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(ENCRYPTION_KEY, 'hex'), iv)
    decipher.setAuthTag(authTag)
    let decrypted = decipher.update(ctHex, 'hex', 'utf8')
    decrypted += decipher.final('utf8')
    return decrypted
  }
  throw new Error(`Formato não reconhecido (${parts.length - 1} separadores)`)
}

// ---------------------------------------------------------------------------
// Token que o Meta envia na verificação do webhook
// ---------------------------------------------------------------------------
const VERIFY_TOKEN_PLAIN = 'wacrm_webhook_secret_2025_xyz789'

// ---------------------------------------------------------------------------
// Cliente Supabase com service role (bypassa RLS — igual ao webhook GET)
// ---------------------------------------------------------------------------
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log('\n🔍 Verificando registros em whatsapp_config...')

  const { data: configs, error: fetchError } = await supabase
    .from('whatsapp_config')
    .select('id, account_id, phone_number_id, verify_token')

  if (fetchError) {
    console.error('❌ Erro ao buscar whatsapp_config:', fetchError.message)
    process.exit(1)
  }

  console.log(`   Registros encontrados: ${configs?.length ?? 0}`)

  // ── CASO A: registro já existe → só atualiza o verify_token ───────────────
  if (configs && configs.length > 0) {
    const existing = configs[0]
    console.log(`\n📋 Registro existente:`)
    console.log(`   id:              ${existing.id}`)
    console.log(`   account_id:      ${existing.account_id}`)
    console.log(`   phone_number_id: ${existing.phone_number_id ?? '(null)'}`)

    if (existing.verify_token) {
      try {
        const current = decrypt(existing.verify_token)
        if (current === VERIFY_TOKEN_PLAIN) {
          console.log('\n✅ verify_token já está correto — nenhuma alteração necessária!')
          console.log(`   ID do registro: ${existing.id}`)
          printNextSteps()
          return
        }
        console.log(`\n⚠️  verify_token atual decripta para: "${current}"`)
        console.log(`   Será substituído por: "${VERIFY_TOKEN_PLAIN}"`)
      } catch {
        console.log('\n⚠️  verify_token atual está malformado. Será substituído.')
      }
    } else {
      console.log('\n   verify_token atual: (vazio/null)')
    }

    const encryptedToken = encrypt(VERIFY_TOKEN_PLAIN)
    const { error: updateError } = await supabase
      .from('whatsapp_config')
      .update({ verify_token: encryptedToken })
      .eq('id', existing.id)

    if (updateError) {
      console.error('❌ Erro ao atualizar:', updateError.message)
      process.exit(1)
    }

    console.log('\n✅ verify_token atualizado com sucesso!')
    console.log(`   ID do registro: ${existing.id}`)
    console.log(`   Token (plain):  ${VERIFY_TOKEN_PLAIN}`)
    console.log(`   Token (GCM):    ${encryptedToken.substring(0, 48)}...`)
    printNextSteps()
    return
  }

  // ── CASO B: nenhum registro → insere um novo ──────────────────────────────
  console.log('\n📭 Nenhum registro encontrado. Criando novo...')

  const { data: accounts, error: accErr } = await supabase
    .from('accounts')
    .select('id')
    .limit(1)

  if (accErr || !accounts?.length) {
    console.error('❌ Nenhuma conta encontrada na tabela accounts.')
    console.error('   Faça login no sistema primeiro para criar uma conta.')
    if (accErr) console.error('   Erro:', accErr.message)
    process.exit(1)
  }

  const accountId = accounts[0].id
  console.log(`   account_id: ${accountId}`)

  const { data: profiles, error: profErr } = await supabase
    .from('profiles')
    .select('user_id')
    .eq('account_id', accountId)
    .limit(1)

  if (profErr || !profiles?.length) {
    console.error('❌ Nenhum perfil encontrado para account_id:', accountId)
    if (profErr) console.error('   Erro:', profErr.message)
    process.exit(1)
  }

  const userId = profiles[0].user_id
  console.log(`   user_id:    ${userId}`)

  const encryptedToken = encrypt(VERIFY_TOKEN_PLAIN)

  const { data: inserted, error: insertError } = await supabase
    .from('whatsapp_config')
    .insert({
      account_id: accountId,
      user_id: userId,
      phone_number_id: 'PENDING_SETUP',
      access_token: 'PENDING_SETUP',
      verify_token: encryptedToken,
      status: 'disconnected',
    })
    .select('id')
    .single()

  if (insertError) {
    console.error('❌ Erro ao inserir registro:', insertError.message)
    console.error('   Detalhes:', JSON.stringify(insertError, null, 2))
    process.exit(1)
  }

  console.log('\n✅ Registro criado com sucesso!')
  console.log(`   ID do registro:  ${inserted.id}`)
  console.log(`   account_id:      ${accountId}`)
  console.log(`   Token (plain):   ${VERIFY_TOKEN_PLAIN}`)
  console.log(`   Token (GCM):     ${encryptedToken.substring(0, 48)}...`)
  console.log('\n⚠️  phone_number_id e access_token estão como "PENDING_SETUP".')
  console.log('   Complete a configuração em Settings → WhatsApp no painel.')
  printNextSteps()
}

function printNextSteps() {
  console.log('\n' + '─'.repeat(62))
  console.log('📋 PRÓXIMOS PASSOS NO PAINEL DO META:')
  console.log('─'.repeat(62))
  console.log('  Webhook URL:   https://wacrm-ten-ashy.vercel.app/api/whatsapp/webhook')
  console.log('  Verify Token:  wacrm_webhook_secret_2025_xyz789')
  console.log('  → Clique em "Verify and Save"')
  console.log('\n⚠️  IMPORTANTE: a ENCRYPTION_KEY no Vercel deve ser IDÊNTICA')
  console.log('  à do .env.local para o token ser decriptado corretamente.')
  console.log('  Valor atual: ' + process.env.ENCRYPTION_KEY?.substring(0, 16) + '...')
  console.log('─'.repeat(62))
}

main().catch((err) => {
  console.error('❌ Erro inesperado:', err)
  process.exit(1)
})
