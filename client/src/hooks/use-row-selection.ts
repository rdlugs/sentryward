import { useState } from "react"

export interface RowSelection {
  isSelected: (id: string) => boolean
  setSelected: (id: string, checked: boolean) => void
  // The header checkbox: every selectable row on the page, or none of them.
  pageChecked: boolean | "indeterminate"
  setPageSelected: (checked: boolean) => void
}

const NONE: ReadonlySet<string> = new Set()

// Checkbox selection over one page of a server-paged list. Only `selectable`
// ids (the rows on screen an action applies to) can be selected, and a new
// `scope` (another page, filter or sort) starts empty, so an action never
// reaches a row the user cannot see.
export function useRowSelection(selectable: string[], scope: string) {
  const [state, setState] = useState<{ scope: string; ids: ReadonlySet<string> }>({ scope, ids: NONE })
  const ids = state.scope === scope ? state.ids : NONE
  const chosen = selectable.filter((id) => ids.has(id))

  function update(change: (next: Set<string>) => void) {
    setState((current) => {
      const next = new Set(current.scope === scope ? current.ids : NONE)
      change(next)
      return { scope, ids: next }
    })
  }

  const selection: RowSelection = {
    isSelected: (id) => ids.has(id),
    setSelected: (id, checked) => update((next) => (checked ? next.add(id) : next.delete(id))),
    pageChecked: chosen.length === 0 ? false : chosen.length === selectable.length ? true : "indeterminate",
    setPageSelected: (checked) =>
      update((next) => {
        for (const id of selectable) {
          if (checked) next.add(id)
          else next.delete(id)
        }
      }),
  }

  return { chosen, selection, clear: () => setState({ scope, ids: NONE }) }
}
