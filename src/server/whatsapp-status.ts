import { eq } from 'drizzle-orm'
import { db } from '#/db'
import { whatsappGatewayState } from '#/db/schema'

const HEARTBEAT_FRESH_MS = 45_000

export async function getWhatsappGatewayConnection() {
  const state = await db.query.whatsappGatewayState.findFirst({
    where: eq(whatsappGatewayState.id, 'primary'),
  })
  const heartbeat = state?.lastHeartbeatAt?.getTime() ?? 0
  const isOnline = heartbeat > Date.now() - HEARTBEAT_FRESH_MS
  const status = isOnline ? (state?.status ?? 'OFFLINE') : 'OFFLINE'
  return {
    status,
    open: status === 'OPEN',
  }
}

export async function isWhatsappGatewayOpen() {
  const { open } = await getWhatsappGatewayConnection()
  return open
}
