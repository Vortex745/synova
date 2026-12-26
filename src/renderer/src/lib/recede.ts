import { useEffect } from 'react'

// Content behind a dialog or overlay recedes through one body flag; the CSS
// transition handles interruption from whatever scale or blur it is at.
let count = 0

export function useRecede(active: boolean): void {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return
    count += 1
    document.body.dataset.recede = 'true'
    return () => {
      count = Math.max(0, count - 1)
      if (count === 0) delete document.body.dataset.recede
    }
  }, [active])
}
