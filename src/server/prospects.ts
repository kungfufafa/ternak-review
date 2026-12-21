import { and, asc, count, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import { db } from '#/db'
import { outlets, prospects, units } from '#/db/schema'
import { inJsonEach, sqlVariableChunkSize } from '#/db/sql'
import {
  closingBand,
  closingHint,
  DEFAULT_TRIAL_DAYS,
  formatPlaceRating,
  prospectInstallState,
  trialEndsAt,
  trialPickupLabel,
  type ProspectInstallKind,
  type ProspectInstallState,
  type ProspectStatus,
} from '#/lib/place-rating'
import { getPlaceDetails, type PlaceSuggestion } from '#/server/places'

const DEFAULT_PAGE_SIZE = 20

export type ProspectInstallFilter = ProspectInstallState

function stamp(value: Date | null | undefined) {
  return value ? value.getTime() : null
}

function searchNeedle(q?: string) {
  const value = q?.trim().toLowerCase()
  return value && value.length > 0 ? value : null
}

export function serializeProspect(row: {
  id: string
  googlePlaceId: string
  name: string
  formattedAddress: string | null
  rating: number | null
  userRatingCount: number | null
  googleMapsUri: string | null
  primaryType: string | null
  notes: string | null
  status: string
  partnerRef: string | null
  createdByOwnerId?: string | null
  unitId: string | null
  installKind?: string | null
  trialStartedAt?: Date | null
  trialEndsAt?: Date | null
  trialCollectedAt?: Date | null
  createdAt: Date
  updatedAt: Date
}, now = Date.now()) {
  const snapshot = {
    rating: row.rating,
    userRatingCount: row.userRatingCount,
  }
  const trialStartedAt = stamp(row.trialStartedAt)
  const trialEndsAtMs = stamp(row.trialEndsAt)
  const trialCollectedAt = stamp(row.trialCollectedAt)
  const installKind = (row.installKind ?? 'NONE') as ProspectInstallKind
  const installState = prospectInstallState(
    {
      installKind,
      trialEndsAt: row.trialEndsAt,
      trialCollectedAt: row.trialCollectedAt,
      unitId: row.unitId,
      status: row.status,
    },
    now,
  )
  return {
    id: row.id,
    googlePlaceId: row.googlePlaceId,
    name: row.name,
    formattedAddress: row.formattedAddress,
    rating: row.rating,
    userRatingCount: row.userRatingCount,
    googleMapsUri: row.googleMapsUri,
    primaryType: row.primaryType,
    notes: row.notes,
    status: row.status as ProspectStatus,
    partnerRef: row.partnerRef,
    createdByOwnerId: row.createdByOwnerId ?? null,
    unitId: row.unitId,
    installKind,
    installState,
    trialStartedAt,
    trialEndsAt: trialEndsAtMs,
    trialCollectedAt,
    pickupLabel: trialPickupLabel(trialEndsAtMs, now),
    createdAt: stamp(row.createdAt),
    updatedAt: stamp(row.updatedAt),
    ratingLabel: formatPlaceRating(snapshot),
    closingBand: closingBand(snapshot),
    closingHint: closingHint(snapshot),
  }
}

function ownedPlace(googlePlaceId: string, ownerId?: string | null) {
  if (ownerId) {
    return and(
      eq(prospects.googlePlaceId, googlePlaceId),
      eq(prospects.createdByOwnerId, ownerId),
    )
  }
  return and(eq(prospects.googlePlaceId, googlePlaceId), isNull(prospects.createdByOwnerId))
}

export async function markProspectInstalledForPlace(input: {
  googlePlaceId: string
  unitId: string
  partnerRef?: string | null
  installKind?: ProspectInstallKind
  trialDays?: number
  now?: Date
  ownerId?: string | null
}) {
  const existing = await db.query.prospects.findFirst({
    where: ownedPlace(input.googlePlaceId, input.ownerId),
  })
  if (!existing) return null
  const now = input.now ?? new Date()
  const installKind = input.installKind ?? 'SOLD'
  const days = input.trialDays ?? DEFAULT_TRIAL_DAYS
  const startingTrial = installKind === 'TRIAL'
  const [updated] = await db
    .update(prospects)
    .set({
      status: startingTrial
        ? existing.status === 'LOST'
          ? 'CONTACTED'
          : existing.status === 'WON'
            ? 'CONTACTED'
            : existing.status === 'NEW'
              ? 'CONTACTED'
              : existing.status
        : 'WON',
      unitId: input.unitId,
      partnerRef: existing.partnerRef ?? input.partnerRef ?? null,
      installKind,
      trialStartedAt: startingTrial ? now : existing.trialStartedAt,
      trialEndsAt: startingTrial ? trialEndsAt(now, days) : existing.trialEndsAt,
      trialCollectedAt: startingTrial ? null : existing.trialCollectedAt,
      updatedAt: now,
    })
    .where(eq(prospects.id, existing.id))
    .returning()
  return updated ? serializeProspect(updated, now.getTime()) : null
}

export async function markProspectWonForPlace(input: {
  googlePlaceId: string
  unitId: string
  partnerRef?: string | null
}) {
  return markProspectInstalledForPlace({
    ...input,
    installKind: 'SOLD',
  })
}

export async function collectProspectForUnit(unitId: string, now = new Date()) {
  const rows = await db.query.prospects.findMany({
    where: eq(prospects.unitId, unitId),
  })
  if (rows.length === 0) return null
  let last = null
  for (const existing of rows) {
    const collectingTrial = existing.installKind === 'TRIAL'
    const [updated] = await db
      .update(prospects)
      .set({
        unitId: null,
        trialCollectedAt: collectingTrial ? now : existing.trialCollectedAt,
        updatedAt: now,
      })
      .where(eq(prospects.id, existing.id))
      .returning()
    if (updated) last = serializeProspect(updated, now.getTime())
  }
  return last
}

export async function convertProspectToSold(
  id: string,
  now = new Date(),
  ownerId?: string | null,
  options?: { manageAll?: boolean },
) {
  const existing = await db.query.prospects.findFirst({
    where: eq(prospects.id, id),
  })
  if (!existing || (ownerId && existing.createdByOwnerId !== ownerId)) {
    throw new Error('Prospek tidak ditemukan.')
  }
  const state = prospectInstallState(existing, now.getTime())
  if (state !== 'trial' && state !== 'due') {
    throw new Error('Hanya toko yang sedang trial yang bisa di-closing.')
  }
  if (!existing.unitId) {
    throw new Error('Kartu trial sudah tidak terpasang.')
  }
  if (ownerId && !options?.manageAll) {
    await assertUnitNotHeldByOther(existing.unitId, ownerId)
  }
  const [updated] = await db
    .update(prospects)
    .set({
      status: 'WON',
      installKind: 'SOLD',
      updatedAt: now,
    })
    .where(eq(prospects.id, existing.id))
    .returning()
  if (!updated) throw new Error('Gagal menyimpan closing.')
  return serializeProspect(updated, now.getTime())
}

export async function upsertProspectRecord(input: {
  googlePlaceId: string
  name: string
  formattedAddress: string | null
  rating: number | null
  userRatingCount: number | null
  googleMapsUri: string | null
  primaryType: string | null
  notes?: string | null
  partnerRef?: string | null
  createdByOwnerId?: string | null
}) {
  const existing = await db.query.prospects.findFirst({
    where: ownedPlace(input.googlePlaceId, input.createdByOwnerId),
  })
  const now = new Date()
  const notes = input.notes?.trim().slice(0, 500) || null
  const partnerRef = input.partnerRef?.trim().slice(0, 80) || null

  if (existing) {
    const keepSnapshot = existing.rating != null || existing.userRatingCount != null
    const [updated] = await db
      .update(prospects)
      .set({
        name: input.name,
        formattedAddress: input.formattedAddress,
        googleMapsUri: input.googleMapsUri,
        primaryType: input.primaryType,
        notes: notes ?? existing.notes,
        partnerRef: partnerRef ?? existing.partnerRef,
        rating: keepSnapshot ? existing.rating : input.rating,
        userRatingCount: keepSnapshot
          ? existing.userRatingCount
          : input.userRatingCount,
        updatedAt: now,
      })
      .where(eq(prospects.id, existing.id))
      .returning()
    if (!updated) throw new Error('Gagal memperbarui prospek.')
    return { prospect: serializeProspect(updated), created: false as const }
  }

  const inserted = await db
    .insert(prospects)
    .values({
      googlePlaceId: input.googlePlaceId,
      name: input.name,
      formattedAddress: input.formattedAddress,
      rating: input.rating,
      userRatingCount: input.userRatingCount,
      googleMapsUri: input.googleMapsUri,
      primaryType: input.primaryType,
      notes,
      partnerRef,
      createdByOwnerId: input.createdByOwnerId ?? null,
    })
    .onConflictDoNothing({
      target: [prospects.createdByOwnerId, prospects.googlePlaceId],
    })
    .returning()
  const created = inserted[0]
  if (created) return { prospect: serializeProspect(created), created: true as const }

  const winner = await db.query.prospects.findFirst({
    where: ownedPlace(input.googlePlaceId, input.createdByOwnerId),
  })
  if (!winner) throw new Error('Gagal menyimpan prospek.')
  return { prospect: serializeProspect(winner), created: false as const }
}

export async function saveProspect(input: {
  placeId: string
  notes?: string
  partnerRef?: string
  createdByOwnerId?: string | null
}) {
  const details = await getPlaceDetails(input.placeId)
  return upsertProspectRecord({
    googlePlaceId: details.placeId,
    name: details.name,
    formattedAddress: details.formattedAddress,
    rating: details.rating,
    userRatingCount: details.userRatingCount,
    googleMapsUri: details.googleMapsUri,
    primaryType: details.primaryType,
    notes: input.notes,
    partnerRef: input.partnerRef,
    createdByOwnerId: input.createdByOwnerId,
  })
}

const PROSPECT_INSERT_CHUNK = sqlVariableChunkSize(
  Object.keys(getTableColumns(prospects)).length,
)

function ownedPlaces(placeIds: readonly string[], ownerId?: string | null) {
  const matchPlace = inJsonEach(prospects.googlePlaceId, placeIds)
  return ownerId
    ? and(matchPlace, eq(prospects.createdByOwnerId, ownerId))
    : and(matchPlace, isNull(prospects.createdByOwnerId))
}

export async function saveProspectBatch(input: {
  places: PlaceSuggestion[]
  notes?: string
  partnerRef?: string
  createdByOwnerId?: string | null
}) {
  const unique = new Map<string, PlaceSuggestion>()
  for (const place of input.places) {
    if (!place.placeId || !place.name.trim()) continue
    unique.set(place.placeId, place)
  }
  if (unique.size === 0) {
    throw new Error('Tidak ada toko potensial untuk disimpan.')
  }
  if (unique.size > 80) {
    throw new Error('Maksimal 80 toko per sekali simpan.')
  }

  const now = new Date()
  const notes = input.notes?.trim().slice(0, 500) || null
  const partnerRef = input.partnerRef?.trim().slice(0, 80) || null
  const ownerId = input.createdByOwnerId ?? null
  const placeIds = [...unique.keys()]

  const existingRows = await db.query.prospects.findMany({
    where: ownedPlaces(placeIds, ownerId),
  })
  const existingByPlace = new Map(
    existingRows.map((row) => [row.googlePlaceId, row]),
  )

  type ProspectRow = (typeof existingRows)[number]
  const toUpdate: ProspectRow[] = []
  const toInsert: PlaceSuggestion[] = []

  for (const place of unique.values()) {
    const current = existingByPlace.get(place.placeId)
    if (current) {
      const keepSnapshot =
        current.rating != null || current.userRatingCount != null
      toUpdate.push({
        ...current,
        name: place.name,
        formattedAddress: place.address,
        googleMapsUri: place.googleMapsUri,
        primaryType: place.primaryType,
        notes: notes ?? current.notes,
        partnerRef: partnerRef ?? current.partnerRef,
        rating: keepSnapshot ? current.rating : place.rating,
        userRatingCount: keepSnapshot
          ? current.userRatingCount
          : place.userRatingCount,
        updatedAt: now,
      })
    } else {
      toInsert.push(place)
    }
  }

  const insertChunks: PlaceSuggestion[][] = []
  for (let i = 0; i < toInsert.length; i += PROSPECT_INSERT_CHUNK) {
    insertChunks.push(toInsert.slice(i, i + PROSPECT_INSERT_CHUNK))
  }

  const [updatedIds, ...insertedChunks] = await Promise.all([
    toUpdate.length > 0
      ? db.all<{ id: string }>(sql`
          update ${prospects}
          set
            name = json_extract(j.value, '$.name'),
            formatted_address = json_extract(j.value, '$.formattedAddress'),
            google_maps_uri = json_extract(j.value, '$.googleMapsUri'),
            primary_type = json_extract(j.value, '$.primaryType'),
            notes = json_extract(j.value, '$.notes'),
            partner_ref = json_extract(j.value, '$.partnerRef'),
            rating = json_extract(j.value, '$.rating'),
            user_rating_count = json_extract(j.value, '$.userRatingCount'),
            updated_at = ${now.getTime()}
          from json_each(${JSON.stringify(
            toUpdate.map((row) => ({
              id: row.id,
              name: row.name,
              formattedAddress: row.formattedAddress,
              googleMapsUri: row.googleMapsUri,
              primaryType: row.primaryType,
              notes: row.notes,
              partnerRef: row.partnerRef,
              rating: row.rating,
              userRatingCount: row.userRatingCount,
            })),
          )}) as j
          where ${prospects.id} = json_extract(j.value, '$.id')
          returning ${prospects.id} as id
        `)
      : Promise.resolve([] as { id: string }[]),
    ...insertChunks.map((chunk) =>
      db
        .insert(prospects)
        .values(
          chunk.map((place) => ({
            googlePlaceId: place.placeId,
            name: place.name,
            formattedAddress: place.address,
            rating: place.rating,
            userRatingCount: place.userRatingCount,
            googleMapsUri: place.googleMapsUri,
            primaryType: place.primaryType,
            notes,
            partnerRef,
            createdByOwnerId: ownerId,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing({
          target: [prospects.createdByOwnerId, prospects.googlePlaceId],
        })
        .returning(),
    ),
  ])

  if (updatedIds.length !== toUpdate.length) {
    throw new Error('Gagal memperbarui prospek.')
  }

  const rowByPlace = new Map<string, ProspectRow>()
  for (const row of toUpdate) {
    rowByPlace.set(row.googlePlaceId, row)
  }

  let created = 0
  let existing = toUpdate.length
  for (const chunk of insertedChunks) {
    for (const row of chunk) {
      rowByPlace.set(row.googlePlaceId, row)
      created += 1
    }
  }

  if (created < toInsert.length) {
    const missingPlaceIds = toInsert
      .map((place) => place.placeId)
      .filter((placeId) => !rowByPlace.has(placeId))
    const winners = await db.query.prospects.findMany({
      where: ownedPlaces(missingPlaceIds, ownerId),
    })
    for (const row of winners) {
      rowByPlace.set(row.googlePlaceId, row)
      existing += 1
    }
  }

  const saved = []
  for (const placeId of placeIds) {
    const row = rowByPlace.get(placeId)
    if (!row) throw new Error('Gagal menyimpan prospek.')
    saved.push(serializeProspect(row, now.getTime()))
  }

  return { created, existing, prospects: saved }
}

function installFilter(install: ProspectInstallFilter | undefined, now: Date) {
  if (!install) return undefined
  if (install === 'sold') {
    return or(eq(prospects.installKind, 'SOLD'), eq(prospects.status, 'WON'))
  }
  if (install === 'collected') {
    return and(eq(prospects.installKind, 'TRIAL'), isNotNull(prospects.trialCollectedAt))
  }
  if (install === 'due') {
    return and(
      eq(prospects.installKind, 'TRIAL'),
      isNull(prospects.trialCollectedAt),
      lte(prospects.trialEndsAt, now),
    )
  }
  if (install === 'trial') {
    return and(
      eq(prospects.installKind, 'TRIAL'),
      isNull(prospects.trialCollectedAt),
      or(isNull(prospects.trialEndsAt), gt(prospects.trialEndsAt, now)),
    )
  }
  return or(
    eq(prospects.installKind, 'NONE'),
    and(eq(prospects.installKind, 'TRIAL'), isNotNull(prospects.trialCollectedAt)),
  )
}

async function summarizeProspectInstalls(now = Date.now(), ownerId?: string | null) {
  const rows = await db
    .select({
      installKind: prospects.installKind,
      trialEndsAt: prospects.trialEndsAt,
      trialCollectedAt: prospects.trialCollectedAt,
      unitId: prospects.unitId,
      status: prospects.status,
    })
    .from(prospects)
    .where(ownerId ? eq(prospects.createdByOwnerId, ownerId) : undefined)
  const summary = {
    none: 0,
    trial: 0,
    due: 0,
    collected: 0,
    sold: 0,
  } satisfies Record<ProspectInstallState, number>
  for (const row of rows) {
    summary[prospectInstallState(row, now)] += 1
  }
  return summary
}

export async function listProspects(input?: {
  q?: string
  status?: ProspectStatus
  install?: ProspectInstallFilter
  partner?: string
  page?: number
  pageSize?: number
  sort?: 'reviews' | 'rating' | 'recent' | 'pickup'
  ownerId?: string | null
}) {
  const pageSize = Math.min(Math.max(input?.pageSize ?? DEFAULT_PAGE_SIZE, 1), 100)
  const page = Math.max(input?.page ?? 1, 1)
  const needle = searchNeedle(input?.q)
  const partner = input?.partner?.trim() || undefined
  const now = new Date()
  const filters = []
  if (input?.ownerId) filters.push(eq(prospects.createdByOwnerId, input.ownerId))
  if (input?.status) filters.push(eq(prospects.status, input.status))
  const installWhere = installFilter(input?.install, now)
  if (installWhere) filters.push(installWhere)
  if (partner) filters.push(eq(prospects.partnerRef, partner))
  if (needle) {
    const pattern = `%${needle}%`
    filters.push(
      or(
        sql`lower(${prospects.name}) like ${pattern}`,
        sql`lower(coalesce(${prospects.formattedAddress}, '')) like ${pattern}`,
        sql`lower(coalesce(${prospects.partnerRef}, '')) like ${pattern}`,
      ),
    )
  }
  const where = filters.length ? and(...filters) : undefined

  const [[totalRow], summary] = await Promise.all([
    db.select({ total: count() }).from(prospects).where(where),
    summarizeProspectInstalls(now.getTime(), input?.ownerId),
  ])
  const total = Number(totalRow?.total ?? 0)
  const pageCount = Math.max(1, Math.ceil(total / pageSize) || 1)
  const safePage = Math.min(page, pageCount)
  if (total === 0) {
    return { prospects: [], total: 0, page: 1, pageSize, pageCount: 1, summary }
  }

  const sort = input?.sort ?? (input?.install === 'due' ? 'pickup' : 'reviews')
  const orderBy =
    sort === 'rating'
      ? [asc(sql`coalesce(${prospects.rating}, 99)`), desc(prospects.createdAt)]
      : sort === 'recent'
        ? [desc(prospects.createdAt)]
        : sort === 'pickup'
          ? [
              asc(sql`coalesce(${prospects.trialEndsAt}, 9999999999999)`),
              desc(prospects.createdAt),
            ]
          : [
              asc(sql`coalesce(${prospects.userRatingCount}, -1)`),
              asc(sql`coalesce(${prospects.rating}, 99)`),
              desc(prospects.createdAt),
            ]

  const rows = await db
    .select()
    .from(prospects)
    .where(where)
    .orderBy(...orderBy)
    .limit(pageSize)
    .offset((safePage - 1) * pageSize)

  return {
    prospects: rows.map((row) => serializeProspect(row, now.getTime())),
    total,
    page: safePage,
    pageSize,
    pageCount,
    summary,
  }
}

export async function listProspectInstalls(now = Date.now(), ownerId?: string | null) {
  const [rows, occupied] = await Promise.all([
    db
      .select({
        id: prospects.id,
        googlePlaceId: prospects.googlePlaceId,
        name: prospects.name,
        status: prospects.status,
        installKind: prospects.installKind,
        trialStartedAt: prospects.trialStartedAt,
        trialEndsAt: prospects.trialEndsAt,
        trialCollectedAt: prospects.trialCollectedAt,
        unitId: prospects.unitId,
      })
      .from(prospects)
      .where(ownerId ? eq(prospects.createdByOwnerId, ownerId) : undefined),
    db
      .select({
        googlePlaceId: outlets.googlePlaceId,
        name: outlets.name,
        unitId: units.id,
      })
      .from(units)
      .innerJoin(outlets, eq(units.outletId, outlets.id))
      .where(or(eq(units.status, 'ACTIVE'), eq(units.status, 'INACTIVE'))),
  ])
  const byPlace = new Map(
    rows.map((row) => {
      const serialized = serializeProspect(
        {
          ...row,
          formattedAddress: null,
          rating: null,
          userRatingCount: null,
          googleMapsUri: null,
          primaryType: null,
          notes: null,
          partnerRef: null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        },
        now,
      )
      return [
        serialized.googlePlaceId,
        {
          id: serialized.id,
          googlePlaceId: serialized.googlePlaceId,
          name: serialized.name,
          status: serialized.status,
          installKind: serialized.installKind,
          installState: serialized.installState,
          trialStartedAt: serialized.trialStartedAt,
          trialEndsAt: serialized.trialEndsAt,
          trialCollectedAt: serialized.trialCollectedAt,
          pickupLabel: serialized.pickupLabel,
          unitId: serialized.unitId,
        },
      ] as const
    }),
  )
  for (const row of occupied) {
    const current = byPlace.get(row.googlePlaceId)
    if (current && current.installState !== 'none' && current.installState !== 'collected') {
      continue
    }
    byPlace.set(row.googlePlaceId, {
      id: current?.id ?? row.unitId,
      googlePlaceId: row.googlePlaceId,
      name: current?.name ?? row.name,
      status: current?.status ?? 'WON',
      installKind: 'SOLD',
      installState: 'sold',
      trialStartedAt: current?.trialStartedAt ?? null,
      trialEndsAt: current?.trialEndsAt ?? null,
      trialCollectedAt: current?.trialCollectedAt ?? null,
      pickupLabel: current?.pickupLabel ?? 'Jadwal ambil belum ada',
      unitId: row.unitId,
    })
  }
  return [...byPlace.values()]
}

export async function updateProspect(input: {
  id: string
  status?: ProspectStatus
  notes?: string
  partnerRef?: string
  ownerId?: string | null
}) {
  const existing = await db.query.prospects.findFirst({
    where: eq(prospects.id, input.id),
  })
  if (!existing || (input.ownerId && existing.createdByOwnerId !== input.ownerId)) {
    throw new Error('Prospek tidak ditemukan.')
  }
  const now = new Date()
  const [updated] = await db
    .update(prospects)
    .set({
      status: input.status ?? existing.status,
      notes:
        input.notes !== undefined
          ? input.notes.trim().slice(0, 500) || null
          : existing.notes,
      partnerRef:
        input.partnerRef !== undefined
          ? input.partnerRef.trim().slice(0, 80) || null
          : existing.partnerRef,
      updatedAt: now,
    })
    .where(eq(prospects.id, existing.id))
    .returning()
  if (!updated) throw new Error('Gagal menyimpan prospek.')
  return serializeProspect(updated)
}

export async function deleteProspect(id: string, ownerId?: string | null) {
  const result = await deleteProspects([id], ownerId)
  if (result.missing > 0) throw new Error('Prospek tidak ditemukan.')
  if (result.skipped > 0) {
    throw new Error('Ambil kartu dulu sebelum menghapus prospek ini.')
  }
  return { ok: true as const }
}

export async function deleteProspects(ids: string[], ownerId?: string | null) {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
  if (unique.length === 0) return { deleted: 0, skipped: 0, missing: 0 }
  if (unique.length > 100) {
    throw new Error('Sekali hapus paling banyak 100 prospek.')
  }
  const rows = await db.query.prospects.findMany({
    where: ownerId
      ? and(inArray(prospects.id, unique), eq(prospects.createdByOwnerId, ownerId))
      : inArray(prospects.id, unique),
    columns: { id: true, unitId: true },
  })
  const removable = rows.filter((row) => !row.unitId).map((row) => row.id)
  if (removable.length > 0) {
    await db.delete(prospects).where(inArray(prospects.id, removable))
  }
  return {
    deleted: removable.length,
    skipped: rows.length - removable.length,
    missing: unique.length - rows.length,
  }
}

export async function listProspectPlaceIds(ownerId?: string | null) {
  const rows = await db
    .select({ googlePlaceId: prospects.googlePlaceId })
    .from(prospects)
    .where(ownerId ? eq(prospects.createdByOwnerId, ownerId) : undefined)
  return rows.map((row) => row.googlePlaceId)
}

export async function hasProspectForUnit(unitId: string) {
  const row = await db.query.prospects.findFirst({
    where: eq(prospects.unitId, unitId),
    columns: { id: true },
  })
  return Boolean(row)
}

/**
 * A card handed over to another account belongs to that account's trial
 * now. Stop the previous holder from collecting or closing it.
 */
export async function assertUnitNotHeldByOther(unitId: string, ownerId: string) {
  const unit = await db.query.units.findFirst({
    where: eq(units.id, unitId),
    columns: { ownerId: true },
  })
  if (unit?.ownerId && unit.ownerId !== ownerId) {
    throw new Error('Kartu ini sudah dipegang akun lain. Hubungi admin.')
  }
}

/**
 * Move the prospects that track a card to the account now holding it, so the
 * trial and its pickup date follow the card when it is handed over.
 */
export async function transferUnitProspects(
  unitId: string,
  ownerId: string,
  now = new Date(),
) {
  const rows = await db.query.prospects.findMany({
    where: eq(prospects.unitId, unitId),
  })
  for (const row of rows) {
    if (row.createdByOwnerId === ownerId) continue
    const existing = await db.query.prospects.findFirst({
      where: ownedPlace(row.googlePlaceId, ownerId),
    })
    if (!existing) {
      await db
        .update(prospects)
        .set({ createdByOwnerId: ownerId, updatedAt: now })
        .where(eq(prospects.id, row.id))
      continue
    }
    // The new holder already tracks this shop. Keep their row, give it the
    // card's install, and drop the old row so no phantom trial is left.
    await db
      .update(prospects)
      .set({
        unitId: row.unitId,
        status: row.status,
        installKind: row.installKind,
        trialStartedAt: row.trialStartedAt,
        trialEndsAt: row.trialEndsAt,
        trialCollectedAt: row.trialCollectedAt,
        notes: existing.notes ?? row.notes,
        partnerRef: existing.partnerRef ?? row.partnerRef,
        updatedAt: now,
      })
      .where(eq(prospects.id, existing.id))
    await db.delete(prospects).where(eq(prospects.id, row.id))
  }
}

export async function getProspect(id: string) {
  const row = await db.query.prospects.findFirst({
    where: eq(prospects.id, id),
  })
  return row ? serializeProspect(row) : null
}

export async function findInstalledUnitForPlace(googlePlaceId: string) {
  const outlet = await db.query.outlets.findFirst({
    where: eq(outlets.googlePlaceId, googlePlaceId),
    columns: { id: true, name: true },
  })
  if (!outlet) return null
  const installed = await db.query.units.findFirst({
    where: and(
      eq(units.outletId, outlet.id),
      or(eq(units.status, 'ACTIVE'), eq(units.status, 'INACTIVE')),
    ),
    columns: { id: true, publicId: true, status: true },
  })
  if (!installed) return null
  return { ...installed, outletName: outlet.name }
}
