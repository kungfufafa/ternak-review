import {
  and,
  count,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm'
import { db } from '#/db'
import {
  clicks,
  outlets,
  owners,
  reviewFeedbacks,
  stockBatches,
  units,
} from '#/db/schema'
import { sqlDayBucket } from '#/db/sql'
import { getAppUrl } from '#/lib/env'
import {
  REPORTING_TIME_ZONE,
  reportingDayKey,
  reportingDayStart,
  reportingMonthStart,
  shiftReportingDay,
} from '#/lib/reporting-time'
import { collectProspectForUnit } from './prospects'
import { listUnitFeedback } from './review'
import { getServicePackages } from './service-packages'
import { isWhatsappGatewayOpen } from './whatsapp-status'

export type UnitStatus = 'IN_STOCK' | 'ACTIVE' | 'INACTIVE'

const DEFAULT_PAGE_SIZE = 20

function searchNeedle(q?: string) {
  return (q ?? '').trim().toLowerCase().replace(/[%_]/g, '')
}

function stamp(value: Date | number | null | undefined) {
  if (value == null) return null
  return value instanceof Date ? value.getTime() : Number(value)
}

const MAX_RANGE_COUNT_DAYS = 45

async function queryClickStats(
  days: number,
  now: number,
  monthStart?: Date,
): Promise<{
  buckets: Array<{ date: string; count: number }>
  clicksThisMonth: number
}> {
  const today = reportingDayKey(now)
  const firstDay = shiftReportingDay(today, -(days - 1))
  const dates = Array.from({ length: days }, (_, i) =>
    shiftReportingDay(firstDay, i),
  )

  if (days <= MAX_RANGE_COUNT_DAYS) {
    // Each day becomes a covering-index range count on clicks_at_idx instead of
    // running strftime() + a temp B-tree GROUP BY over every click row.
    const fields: Record<string, ReturnType<typeof sql<number>>> = {}
    if (monthStart) {
      fields.monthTotal = sql<number>`(select count(*) from ${clicks} where ${gte(clicks.at, monthStart)})`
    }
    for (let i = 0; i < dates.length; i += 1) {
      const start = reportingDayStart(dates[i]!)
      const end = reportingDayStart(shiftReportingDay(dates[i]!, 1))
      fields[`d${i}`] = sql<number>`(select count(*) from ${clicks} where ${and(gte(clicks.at, start), lt(clicks.at, end))})`
    }
    const [row] = await db.select(fields).from(sql`(select 1)`)
    return {
      clicksThisMonth: Number(row?.monthTotal ?? 0),
      buckets: dates.map((date, i) => ({
        date,
        count: Number(row?.[`d${i}`] ?? 0),
      })),
    }
  }

  const since = reportingDayStart(firstDay)
  const day = sqlDayBucket(clicks.at)
  const [rows, monthRows] = await Promise.all([
    db
      .select({ day, total: count() })
      .from(clicks)
      .where(gte(clicks.at, since))
      .groupBy(day)
      .orderBy(day),
    monthStart
      ? db.select({ total: count() }).from(clicks).where(gte(clicks.at, monthStart))
      : Promise.resolve([]),
  ])

  const map = new Map(rows.map((r) => [r.day, Number(r.total)]))
  return {
    clicksThisMonth: Number(monthRows[0]?.total ?? 0),
    buckets: dates.map((date) => ({
      date,
      count: map.get(date) ?? 0,
    })),
  }
}

export async function getAdminDashboardSummary() {
  const generatedAt = Date.now()
  const monthStart = reportingMonthStart(generatedAt)

  const [clickStats, [unitStats], recent] = await Promise.all([
    queryClickStats(15, generatedAt, monthStart),
    db
      .select({
        unitCount: count(),
        activeCount: sql<number>`coalesce(sum(case when ${units.status} = 'ACTIVE' then 1 else 0 end), 0)`,
        activeOutletCount: sql<number>`count(distinct case when ${units.status} = 'ACTIVE' then ${units.outletId} end)`,
        inactiveCount: sql<number>`coalesce(sum(case when ${units.status} = 'INACTIVE' then 1 else 0 end), 0)`,
        stockCount: sql<number>`coalesce(sum(case when ${units.status} = 'IN_STOCK' then 1 else 0 end), 0)`,
        availableStockCount: sql<number>`coalesce(sum(case when ${units.status} = 'IN_STOCK' and ${units.ownerId} is null then 1 else 0 end), 0)`,
        assignedStockCount: sql<number>`coalesce(sum(case when ${units.status} = 'IN_STOCK' and ${units.ownerId} is not null then 1 else 0 end), 0)`,
        readyStockCount: sql<number>`coalesce(sum(case when ${units.status} = 'IN_STOCK' and ${units.ownerId} is null and ${units.nfcEncodedAt} is not null then 1 else 0 end), 0)`,
      })
      .from(units),
    db
      .select({
        id: units.id,
        publicId: units.publicId,
        partnerRef: units.partnerRef,
        activatedAt: units.activatedAt,
        outletName: outlets.name,
      })
      .from(units)
      .leftJoin(outlets, eq(units.outletId, outlets.id))
      .where(eq(units.status, 'ACTIVE'))
      .orderBy(desc(units.activatedAt))
      .limit(8),
  ])

  const {
    clicksToday,
    clicksLast7Days,
    clicksPrevious7Days,
    daily,
  } = summarizeClickBuckets(clickStats.buckets)

  return {
    generatedAt,
    reportingTimeZone: REPORTING_TIME_ZONE,
    unitCount: Number(unitStats?.unitCount ?? 0),
    activeCount: Number(unitStats?.activeCount ?? 0),
    activeOutletCount: Number(unitStats?.activeOutletCount ?? 0),
    stockCount: Number(unitStats?.stockCount ?? 0),
    availableStockCount: Number(unitStats?.availableStockCount ?? 0),
    assignedStockCount: Number(unitStats?.assignedStockCount ?? 0),
    readyStockCount: Number(unitStats?.readyStockCount ?? 0),
    inactiveCount: Number(unitStats?.inactiveCount ?? 0),
    clicksThisMonth: clickStats.clicksThisMonth,
    clicksToday,
    clicksLast7Days,
    clicksPrevious7Days,
    recentStores: recent
      .filter((unit) => unit.outletName)
      .map((unit) => ({
        id: unit.id,
        publicId: unit.publicId,
        partnerRef: unit.partnerRef,
        activatedAt: stamp(unit.activatedAt),
        outletName: unit.outletName ?? null,
      })),
    daily,
  }
}

export async function listUnits(input?: {
  q?: string
  status?: UnitStatus
  ownership?: 'unassigned' | 'assigned'
  partner?: string
  batchId?: string
  page?: number
  pageSize?: number
  ownerId?: string
}) {
  const pageSize = Math.min(
    Math.max(input?.pageSize ?? DEFAULT_PAGE_SIZE, 1),
    100,
  )
  const page = Math.max(input?.page ?? 1, 1)
  const needle = searchNeedle(input?.q)
  const partner = input?.partner?.trim() || undefined
  const batchId = input?.batchId?.trim() || undefined

  const filters = []
  if (input?.ownerId) filters.push(eq(units.ownerId, input.ownerId))
  if (input?.status) filters.push(eq(units.status, input.status))
  if (input?.ownership === 'unassigned') filters.push(isNull(units.ownerId))
  if (input?.ownership === 'assigned') filters.push(isNotNull(units.ownerId))
  if (partner) filters.push(eq(units.partnerRef, partner))
  if (batchId) filters.push(eq(units.batchId, batchId))
  if (needle) {
    const pattern = `%${needle}%`
    filters.push(
      or(
        sql`lower(${units.publicId}) like ${pattern}`,
        sql`lower(coalesce(${units.partnerRef}, '')) like ${pattern}`,
        sql`lower(coalesce(${outlets.name}, '')) like ${pattern}`,
        sql`lower(coalesce(${owners.name}, '')) like ${pattern}`,
        sql`lower(coalesce(${owners.email}, '')) like ${pattern}`,
      ),
    )
  }
  const where = filters.length ? and(...filters) : undefined

  const countQuery = needle
    ? db
        .select({ total: count() })
        .from(units)
        .leftJoin(outlets, eq(units.outletId, outlets.id))
        .leftJoin(owners, eq(units.ownerId, owners.id))
        .where(where)
    : db.select({ total: count() }).from(units).where(where)

  const queryPage = (targetPage: number) =>
    db
      .select({
        id: units.id,
        publicId: units.publicId,
        type: units.type,
        status: units.status,
        holderId: units.ownerId,
        holderName: owners.name,
        holderEmail: owners.email,
        nfcEncodedAt: units.nfcEncodedAt,
        partnerRef: units.partnerRef,
        activatedAt: units.activatedAt,
        outletName: outlets.name,
        outletAddress: outlets.formattedAddress,
        batchId: units.batchId,
        batchLabel: stockBatches.label,
      })
      .from(units)
      .leftJoin(outlets, eq(units.outletId, outlets.id))
      .leftJoin(owners, eq(units.ownerId, owners.id))
      .leftJoin(stockBatches, eq(units.batchId, stockBatches.id))
      .where(where)
      .orderBy(desc(units.activatedAt), desc(units.createdAt))
      .limit(pageSize)
      .offset((targetPage - 1) * pageSize)

  const [[totalRow], initialRows] = await Promise.all([
    countQuery,
    queryPage(page),
  ])

  const total = Number(totalRow?.total ?? 0)
  const pageCount = Math.max(1, Math.ceil(total / pageSize) || 1)
  const safePage = Math.min(page, pageCount)

  if (total === 0) {
    return { units: [], total: 0, page: 1, pageSize, pageCount: 1 }
  }

  const rows = safePage === page ? initialRows : await queryPage(safePage)

  return {
    units: rows.map((row) => ({
      ...row,
      outletName: row.outletName ?? null,
      outletAddress: row.outletAddress ?? null,
      batchId: row.batchId ?? null,
      batchLabel: row.batchLabel ?? null,
      activatedAt: stamp(row.activatedAt),
      nfcEncodedAt: stamp(row.nfcEncodedAt),
      canReset: unitCanReset({
        status: row.status,
        holderId: row.holderId,
        outletName: row.outletName,
        activatedAt: row.activatedAt,
        partnerRef: row.partnerRef,
      }),
    })),
    total,
    page: safePage,
    pageSize,
    pageCount,
  }
}

export async function updateUnitPartner(
  unitId: string,
  partnerRef: string | null,
) {
  const unit = await db.query.units.findFirst({
    where: eq(units.id, unitId),
  })
  if (!unit) return { ok: false as const, error: 'Kartu tidak ditemukan.' }

  const value = partnerRef?.trim() ? partnerRef.trim().slice(0, 80) : null
  await db.update(units).set({ partnerRef: value }).where(eq(units.id, unitId))
  return { ok: true as const }
}

export async function deleteUnit(unitId: string) {
  const unit = await db.query.units.findFirst({
    where: eq(units.id, unitId),
  })
  if (!unit) return { ok: false as const, error: 'Kartu tidak ditemukan.' }
  if (unit.status !== 'IN_STOCK') {
    return {
      ok: false as const,
      error:
        'Kartu yang sudah dipakai toko tidak bisa dihapus. Nonaktifkan saja.',
    }
  }
  if (unit.ownerId) {
    return {
      ok: false as const,
      error:
        'Kartu sudah memiliki pemegang. Lepas pemegang dulu jika kartu ini memang akan dihapus.',
    }
  }

  await db.delete(units).where(eq(units.id, unitId))
  return { ok: true as const }
}

export function unitCanReset(unit: {
  status: UnitStatus
  holderId?: string | null
  outletId?: string | null
  outletName?: string | null
  activatedAt?: Date | number | null
  partnerRef?: string | null
}) {
  return (
    unit.status !== 'IN_STOCK' ||
    Boolean(unit.holderId) ||
    Boolean(unit.outletId) ||
    Boolean(unit.outletName) ||
    Boolean(unit.activatedAt) ||
    Boolean(unit.partnerRef)
  )
}

export async function resetUnitToStock(unitId: string) {
  const unit = await db.query.units.findFirst({
    where: eq(units.id, unitId),
  })
  if (!unit) return { ok: false as const, error: 'Kartu tidak ditemukan.' }
  if (
    !unitCanReset({
      status: unit.status,
      holderId: unit.ownerId,
      outletId: unit.outletId,
      activatedAt: unit.activatedAt,
      partnerRef: unit.partnerRef,
    })
  ) {
    return {
      ok: false as const,
      error: 'Kartu ini sudah di gudang sebagai stok baru.',
    }
  }

  await db.delete(clicks).where(eq(clicks.unitId, unitId))
  await db.delete(reviewFeedbacks).where(eq(reviewFeedbacks.unitId, unitId))
  await db
    .update(units)
    .set({
      status: 'IN_STOCK',
      outletId: null,
      ownerId: null,
      activatedAt: null,
      partnerRef: null,
      serviceTier: 'BASIC',
      reviewMode: 'GOOGLE_DIRECT',
      ownerWhatsapp: null,
    })
    .where(eq(units.id, unitId))

  await collectProspectForUnit(unitId)

  return { ok: true as const }
}

export async function releaseCardFromShop(unitId: string) {
  const unit = await db.query.units.findFirst({
    where: eq(units.id, unitId),
  })
  if (!unit) return { ok: false as const, error: 'Kartu tidak ditemukan.' }

  const alreadyFree =
    unit.status === 'IN_STOCK' && !unit.outletId && !unit.activatedAt
  if (!alreadyFree) {
    await db.delete(clicks).where(eq(clicks.unitId, unitId))
    await db.delete(reviewFeedbacks).where(eq(reviewFeedbacks.unitId, unitId))
    await db
      .update(units)
      .set({
        status: 'IN_STOCK',
        outletId: null,
        activatedAt: null,
        partnerRef: null,
        // The number belongs to the shop owner the card just left. Keeping it
        // would send the next shop's feedback to them.
        ownerWhatsapp: null,
      })
      .where(eq(units.id, unitId))
  }

  await collectProspectForUnit(unitId)
  return { ok: true as const, ownerId: unit.ownerId }
}

export async function getDailyClicks(days = 14, now = Date.now()) {
  const { buckets } = await queryClickStats(days, now)
  return buckets
}

export function summarizeClickBuckets(
  buckets: Array<{ date: string; count: number }>,
) {
  const total = (rows: Array<{ count: number }>) =>
    rows.reduce((sum, row) => sum + row.count, 0)

  return {
    clicksToday: buckets.at(-1)?.count ?? 0,
    clicksLast7Days: total(buckets.slice(-8, -1)),
    clicksPrevious7Days: total(buckets.slice(-15, -8)),
    daily: buckets.slice(-14),
  }
}

export async function getUnitDetail(unitId: string) {
  const today = reportingDayKey()
  const firstDay = shiftReportingDay(today, -29)
  const since = reportingDayStart(firstDay)
  const day = sqlDayBucket(clicks.at)

  const [
    [row],
    dailyRows,
    feedback,
    servicePackages,
    whatsappGatewayOpen,
  ] = await Promise.all([
    db
      .select({
        id: units.id,
        publicId: units.publicId,
        type: units.type,
        status: units.status,
        serviceTier: units.serviceTier,
        reviewMode: units.reviewMode,
        ownerWhatsapp: units.ownerWhatsapp,
        partnerRef: units.partnerRef,
        activatedAt: units.activatedAt,
        nfcEncodedAt: units.nfcEncodedAt,
        ownerId: owners.id,
        ownerEmail: owners.email,
        ownerName: owners.name,
        ownerStatus: owners.status,
        ownerRole: owners.role,
        batchId: stockBatches.id,
        batchLabel: stockBatches.label,
        outletId: outlets.id,
        outletName: outlets.name,
        outletAddress: outlets.formattedAddress,
        outletPhotoUrl: outlets.photoUrl,
        outletGooglePlaceId: outlets.googlePlaceId,
        outletBaselineRating: outlets.baselineRating,
        outletBaselineUserRatingCount: outlets.baselineUserRatingCount,
        outletBaselineCapturedAt: outlets.baselineCapturedAt,
        totalClicks: sql<number>`(select count(*) from ${clicks} where ${eq(clicks.unitId, units.id)})`,
      })
      .from(units)
      .leftJoin(outlets, eq(units.outletId, outlets.id))
      .leftJoin(stockBatches, eq(units.batchId, stockBatches.id))
      .leftJoin(owners, eq(units.ownerId, owners.id))
      .where(eq(units.id, unitId))
      .limit(1),
    db
      .select({
        day,
        total: count(),
      })
      .from(clicks)
      .where(and(eq(clicks.unitId, unitId), gte(clicks.at, since)))
      .groupBy(day)
      .orderBy(day),
    listUnitFeedback(unitId),
    getServicePackages(),
    isWhatsappGatewayOpen(),
  ])

  if (!row) return null

  const map = new Map(dailyRows.map((r) => [r.day, Number(r.total)]))
  const daily = Array.from({ length: 30 }, (_, i) => {
    const date = shiftReportingDay(firstDay, i)
    return { date, count: map.get(date) ?? 0 }
  })

  return {
    id: row.id,
    publicId: row.publicId,
    type: row.type,
    status: row.status,
    serviceTier: row.serviceTier,
    servicePackages,
    whatsappGatewayOpen,
    reviewMode: row.reviewMode,
    ownerWhatsapp: row.ownerWhatsapp,
    partnerRef: row.partnerRef,
    holder: row.ownerId
      ? {
          id: row.ownerId,
          email: row.ownerEmail!,
          name: row.ownerName,
          status: row.ownerStatus!,
          role: row.ownerRole!,
        }
      : null,
    activatedAt: stamp(row.activatedAt),
    nfcEncodedAt: stamp(row.nfcEncodedAt),
    redirectUrl: `${getAppUrl()}/r/${row.publicId}`,
    batch: row.batchId
      ? { id: row.batchId, label: row.batchLabel! }
      : null,
    outlet: row.outletId
      ? {
          name: row.outletName!,
          address: row.outletAddress,
          photoUrl: row.outletPhotoUrl,
          googlePlaceId: row.outletGooglePlaceId!,
          baselineRating: row.outletBaselineRating,
          baselineUserRatingCount: row.outletBaselineUserRatingCount,
          baselineCapturedAt: stamp(row.outletBaselineCapturedAt),
        }
      : null,
    totalClicks: Number(row.totalClicks ?? 0),
    daily,
    feedback,
  }
}

export async function setUnitActiveState(unitId: string, active: boolean) {
  const unit = await db.query.units.findFirst({
    where: eq(units.id, unitId),
  })
  if (!unit) throw new Error('Unit tidak ditemukan')
  if (unit.status === 'IN_STOCK') {
    throw new Error('Unit belum diaktivasi')
  }
  const [updated] = await db
    .update(units)
    .set({ status: active ? 'ACTIVE' : 'INACTIVE' })
    .where(eq(units.id, unitId))
    .returning()
  return updated
}
