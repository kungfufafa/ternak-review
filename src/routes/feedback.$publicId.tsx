import { createFileRoute, redirect } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { StarIcon } from 'lucide-react'
import { useState } from 'react'
import { AuthShell, AuthTitle } from '#/components/auth-shell'
import { Alert } from '#/components/ui/alert'
import { Button } from '#/components/ui/button'
import { Spinner } from '#/components/ui/spinner'
import { Textarea } from '#/components/ui/textarea'
import {
  getFeedbackCardFn,
  resolveFeedbackDestinationFn,
  submitAnonymousFeedbackFn,
} from '#/server/functions'

export const Route = createFileRoute('/feedback/$publicId')({
  loader: async ({ params }) => {
    // A code outside the server function's 4–32 length bounds can't belong to
    // a card. Treat it like an unknown card instead of calling the function,
    // which would reject it and fail the page with a validation error.
    const { publicId } = params
    const card =
      publicId.length >= 4 && publicId.length <= 32
        ? await getFeedbackCardFn({ data: { publicId } })
        : null
    if (!card) throw redirect({ href: `/r/${encodeURIComponent(publicId)}` })
    return { card }
  },
  component: FeedbackPage,
  head: () => ({
    meta: [{ title: 'Bagaimana pengalamanmu? — Ternak Review' }],
  }),
})

function FeedbackPage() {
  const { card } = Route.useLoaderData()
  const resolveFn = useServerFn(resolveFeedbackDestinationFn)
  const submitFn = useServerFn(submitAnonymousFeedbackFn)
  const [rating, setRating] = useState<number | null>(null)
  const [hoverRating, setHoverRating] = useState<number | null>(null)
  const [anonymousRating, setAnonymousRating] = useState<number | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const showAnonymousForm = anonymousRating !== null && !submitted

  function chooseRating(nextRating: number) {
    setRating(nextRating)
    setAnonymousRating(null)
    setError(null)
    setSubmitted(false)
    const intercepted = nextRating <= card.interceptMaxRating
    if (!intercepted) {
      window.location.assign(card.googleReviewUrl)
      return
    }
    if (card.reviewMode === 'ANONYMOUS_WHATSAPP') {
      setAnonymousRating(nextRating)
      return
    }
    const whatsappUrl = card.whatsappUrls?.[nextRating - 1]
    if (whatsappUrl) {
      window.location.assign(whatsappUrl)
      return
    }
    void resolveAndGo(nextRating)
  }

  async function resolveAndGo(nextRating: number) {
    setBusy(true)
    try {
      const result = await resolveFn({
        data: { publicId: card.publicId, rating: nextRating },
      })
      if (result.kind === 'anonymous') {
        setAnonymousRating(nextRating)
        return
      }
      window.location.assign(result.url)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyiapkan jalur review.')
    } finally {
      setBusy(false)
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!rating || rating !== anonymousRating || busy) return
    setError(null)
    setBusy(true)
    try {
      await submitFn({
        data: {
          publicId: card.publicId,
          rating,
          message,
          submissionId: crypto.randomUUID(),
        },
      })
      setSubmitted(true)
      setMessage('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Masukan gagal disimpan.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthShell center wide>
      <AuthTitle
        title={
          <>
            Bagaimana pengalamanmu di{' '}
            <em className="text-pine italic">{card.outletName}</em>?
          </>
        }
        description="Pilih rating sesuai pengalamanmu."
      />
      {error ? <Alert variant="danger">{error}</Alert> : null}
      {submitted ? (
        <Alert variant="success">
          Masukan tersimpan. Sistem akan meneruskannya ke pemilik toko saat
          WhatsApp tersambung.
        </Alert>
      ) : null}
      <div className="flex w-full flex-col gap-6">
        <div
          aria-label="Pilih rating"
          className="flex items-center justify-center gap-1"
          role="radiogroup"
        >
          {[1, 2, 3, 4, 5].map((value) => (
            <button
              aria-checked={rating !== null && value <= rating}
              aria-label={`Beri rating ${value} dari 5`}
              className="p-1 transition-transform hover:scale-110 active:scale-95 disabled:opacity-50"
              disabled={busy}
              key={value}
              onClick={() => chooseRating(value)}
              onMouseEnter={() => setHoverRating(value)}
              onMouseLeave={() => setHoverRating(null)}
              role="radio"
              type="button"
            >
              <StarIcon
                className={
                  value <= (hoverRating ?? rating ?? 0)
                    ? 'size-11 fill-yellow-400 text-yellow-400'
                    : 'size-11 text-muted-foreground/40'
                }
              />
            </button>
          ))}
        </div>
        {busy ? <Spinner className="self-center" /> : null}
        {showAnonymousForm ? (
          <form className="flex flex-col gap-3" onSubmit={submit}>
            <label className="text-sm font-medium" htmlFor="feedback-message">
              Ceritakan pengalamanmu
            </label>
            <Textarea
              id="feedback-message"
              maxLength={2000}
              onChange={(event) => setMessage(event.target.value)}
              placeholder="Tulis masukanmu di sini…"
              required
              value={message}
            />
            <p className="text-right text-xs text-muted-foreground">
              {message.length}/2.000
            </p>
            <Button disabled={busy || message.trim().length === 0} type="submit">
              Kirim masukan anonim
            </Button>
          </form>
        ) : null}
        {submitted ? (
          <p className="text-center text-sm text-muted-foreground">
            Terima kasih sudah membantu toko memperbaiki layanan.
          </p>
        ) : null}
      </div>
    </AuthShell>
  )
}
