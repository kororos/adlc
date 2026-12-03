import { useState } from "react"

// Open/closed state of an expandable section, remembered per browser (a convenience only: it works
// without storage too).
export function useOpen(id: string | undefined, initial: boolean) {
  const key = id ? `adlc-open:${id}` : null
  const [open, setOpenState] = useState<boolean>(() => {
    if (!key) return initial
    try { const v = localStorage.getItem(key); return v === null ? initial : v === "1" } catch { return initial }
  })
  const setOpen = (v: boolean) => {
    setOpenState(v)
    if (key) try { localStorage.setItem(key, v ? "1" : "0") } catch { /* private mode */ }
  }
  return [open, setOpen] as const
}
