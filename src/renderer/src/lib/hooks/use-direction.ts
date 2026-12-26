import { useState } from 'react'

// Direction of travel for view transitions: +1 when the rank grows, -1 when it
// shrinks. Derived during render (same pattern as use-status-open) so the
// outgoing view leaves away from the new direction in the same commit.
export function useDirection(value: string, rank: (value: string) => number): number {
  const [tracked, setTracked] = useState({ value, direction: 1 })
  if (value !== tracked.value) {
    const direction = rank(value) >= rank(tracked.value) ? 1 : -1
    setTracked({ value, direction })
    return direction
  }
  return tracked.direction
}
