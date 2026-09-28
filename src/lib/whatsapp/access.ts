import { canEditSettings, isAccountRole, type AccountRole } from '@/lib/auth/roles'
import type { SupabaseClient } from '@supabase/supabase-js'

export type WhatsAppActor = {
  accountId: string
  accountRole: AccountRole
}

export async function resolveWhatsAppActor(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient<any>,
  userId: string,
): Promise<WhatsAppActor | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('account_id, account_role')
    .eq('user_id', userId)
    .maybeSingle()

  if (error || !data?.account_id || !isAccountRole(data.account_role)) return null
  return { accountId: data.account_id, accountRole: data.account_role }
}

export function canManageWhatsApp(actor: WhatsAppActor): boolean {
  return canEditSettings(actor.accountRole)
}
