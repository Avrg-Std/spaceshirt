'use client'

import { FormEvent, useEffect, useState } from 'react'
import { AdminCard, AdminInput, AdminPageHeader } from '../components/AdminUI'

type Attendant = {
  id: string
  name: string
  outlet: string
  active: boolean
}

export default function AdminPosAttendantsPage() {
  const [attendants, setAttendants] = useState<Attendant[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [name, setName] = useState('')
  const [outlet, setOutlet] = useState('Main Outlet')
  const [pin, setPin] = useState('')
  const [saving, setSaving] = useState(false)

  async function load() {
    setError('')
    try {
      const response = await fetch('/api/admin/pos-attendants')
      const data = (await response.json()) as { attendants?: Attendant[]; error?: string }
      if (!response.ok) throw new Error(data.error ?? 'Failed to load attendants')
      setAttendants(data.attendants || [])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load attendants')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [])

  async function save(body: Partial<Attendant> & { pin?: string }) {
    const response = await fetch('/api/admin/pos-attendants', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await response.json()) as { attendant?: Attendant; error?: string }
    if (!response.ok || !data.attendant) throw new Error(data.error ?? 'Failed to save attendant')
    return data.attendant
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    setError('')
    setMessage('')
    try {
      await save({ name, outlet, pin, active: true })
      setName('')
      setPin('')
      setMessage('Attendant saved')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save attendant')
    } finally {
      setSaving(false)
    }
  }

  async function update(attendant: Attendant, changes: Partial<Attendant> & { pin?: string }) {
    setError('')
    setMessage('')
    try {
      await save({
        id: attendant.id,
        name: attendant.name,
        outlet: attendant.outlet,
        active: attendant.active,
        ...changes,
      })
      setMessage('Attendant updated')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update attendant')
    }
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="POS Attendants"
        description="Outlet attendants who sign in to Ciao-lu POS with a 4 to 8 digit PIN."
      />
      {error && <p className="text-sm text-red-600">{error}</p>}
      {message && <p className="text-sm text-emerald-700">{message}</p>}

      <AdminCard className="p-6">
        <form onSubmit={handleCreate} className="grid gap-4 md:grid-cols-4 md:items-end">
          <AdminInput label="Name" value={name} onChange={(event) => setName(event.target.value)} required />
          <AdminInput label="Outlet" value={outlet} onChange={(event) => setOutlet(event.target.value)} required />
          <AdminInput
            label="PIN"
            value={pin}
            onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 8))}
            inputMode="numeric"
            minLength={4}
            maxLength={8}
            required
          />
          <button
            type="submit"
            disabled={saving}
            className="rounded-full bg-neutral-900 px-5 py-3 text-sm font-semibold text-white disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Add attendant'}
          </button>
        </form>
      </AdminCard>

      <AdminCard>
        {loading ? (
          <p className="p-6 text-sm text-neutral-500">Loading attendants…</p>
        ) : attendants.length === 0 ? (
          <p className="p-6 text-sm text-neutral-500">No attendants yet.</p>
        ) : (
          <ul className="divide-y divide-black/10">
            {attendants.map((attendant) => (
              <li key={attendant.id} className="flex flex-wrap items-center justify-between gap-3 p-5">
                <div>
                  <p className="font-semibold">{attendant.name}</p>
                  <p className="text-sm text-neutral-500">
                    {attendant.outlet} · {attendant.active ? 'Active' : 'Inactive'}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="rounded-full border border-black/15 px-4 py-2 text-sm"
                    onClick={() => {
                      const nextPin = window.prompt(`New PIN for ${attendant.name}`)
                      if (nextPin) update(attendant, { pin: nextPin.trim() })
                    }}
                  >
                    Reset PIN
                  </button>
                  <button
                    type="button"
                    className="rounded-full border border-black/15 px-4 py-2 text-sm"
                    onClick={() => update(attendant, { active: !attendant.active })}
                  >
                    {attendant.active ? 'Deactivate' : 'Activate'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </AdminCard>
    </div>
  )
}
