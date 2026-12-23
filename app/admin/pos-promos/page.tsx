'use client'

import { FormEvent, useEffect, useState } from 'react'
import { AdminCard, AdminInput, AdminPageHeader, AdminSelect } from '../components/AdminUI'

type Promo = {
  id: string
  code: string
  type: 'Percent' | 'Amount'
  value: number
  active: boolean
  expires: string | null
}

export default function AdminPosPromosPage() {
  const [promos, setPromos] = useState<Promo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [code, setCode] = useState('')
  const [type, setType] = useState<'Percent' | 'Amount'>('Percent')
  const [value, setValue] = useState('10')
  const [expires, setExpires] = useState('')
  const [saving, setSaving] = useState(false)

  async function load() {
    setError('')
    try {
      const response = await fetch('/api/admin/pos-promos')
      const data = (await response.json()) as { promos?: Promo[]; error?: string }
      if (!response.ok) throw new Error(data.error ?? 'Failed to load promo codes')
      setPromos(data.promos || [])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load promo codes')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [])

  async function save(body: Partial<Promo>) {
    const response = await fetch('/api/admin/pos-promos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await response.json()) as { promo?: Promo; error?: string }
    if (!response.ok || !data.promo) throw new Error(data.error ?? 'Failed to save promo code')
    return data.promo
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    setError('')
    setMessage('')
    try {
      await save({
        code,
        type,
        value: Number(value),
        active: true,
        expires: expires || null,
      })
      setCode('')
      setExpires('')
      setMessage('Promo code saved')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save promo code')
    } finally {
      setSaving(false)
    }
  }

  async function toggle(promo: Promo) {
    setError('')
    setMessage('')
    try {
      await save({ ...promo, active: !promo.active })
      setMessage('Promo code updated')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update promo code')
    }
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="POS Promo Codes"
        description="Promo codes attendants can apply to outlet sales on Ciao-lu POS."
      />
      {error && <p className="text-sm text-red-600">{error}</p>}
      {message && <p className="text-sm text-emerald-700">{message}</p>}

      <AdminCard className="p-6">
        <form onSubmit={handleCreate} className="grid gap-4 md:grid-cols-5 md:items-end">
          <AdminInput
            label="Code"
            value={code}
            onChange={(event) => setCode(event.target.value.toUpperCase())}
            required
          />
          <AdminSelect
            label="Type"
            value={type}
            onChange={(event) => setType(event.target.value === 'Amount' ? 'Amount' : 'Percent')}
          >
            <option value="Percent">Percent</option>
            <option value="Amount">Amount</option>
          </AdminSelect>
          <AdminInput
            label={type === 'Percent' ? 'Percent off' : 'Amount off'}
            type="number"
            min={0.01}
            step="0.01"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            required
          />
          <AdminInput
            label="Expires"
            type="date"
            value={expires}
            onChange={(event) => setExpires(event.target.value)}
          />
          <button
            type="submit"
            disabled={saving}
            className="rounded-full bg-neutral-900 px-5 py-3 text-sm font-semibold text-white disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Add promo code'}
          </button>
        </form>
      </AdminCard>

      <AdminCard>
        {loading ? (
          <p className="p-6 text-sm text-neutral-500">Loading promo codes…</p>
        ) : promos.length === 0 ? (
          <p className="p-6 text-sm text-neutral-500">No promo codes yet.</p>
        ) : (
          <ul className="divide-y divide-black/10">
            {promos.map((promo) => (
              <li key={promo.id} className="flex flex-wrap items-center justify-between gap-3 p-5">
                <div>
                  <p className="font-semibold">{promo.code}</p>
                  <p className="text-sm text-neutral-500">
                    {promo.type === 'Percent' ? `${promo.value}% off` : `$${promo.value.toFixed(2)} off`}
                    {promo.expires ? ` · expires ${promo.expires}` : ''}
                    {` · ${promo.active ? 'Active' : 'Inactive'}`}
                  </p>
                </div>
                <button
                  type="button"
                  className="rounded-full border border-black/15 px-4 py-2 text-sm"
                  onClick={() => toggle(promo)}
                >
                  {promo.active ? 'Deactivate' : 'Activate'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </AdminCard>
    </div>
  )
}
