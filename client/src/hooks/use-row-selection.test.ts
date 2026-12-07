import { act, renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { useRowSelection } from "./use-row-selection"

function setup(selectable: string[], scope = "page=1") {
  return renderHook((props: { selectable: string[]; scope: string }) => useRowSelection(props.selectable, props.scope), {
    initialProps: { selectable, scope },
  })
}

describe("useRowSelection", () => {
  it("keeps the selection while the scope stays the same", () => {
    const { result, rerender } = setup(["a", "b"])
    act(() => result.current.selection.setSelected("a", true))
    rerender({ selectable: ["a", "b"], scope: "page=1" })
    expect(result.current.chosen).toEqual(["a"])
    expect(result.current.selection.pageChecked).toBe("indeterminate")
  })

  it("starts empty when the page, filters or sort change", () => {
    const { result, rerender } = setup(["a", "b"])
    act(() => result.current.selection.setPageSelected(true))
    expect(result.current.chosen).toEqual(["a", "b"])

    // Same ids on screen, but a new scope: nothing carries over.
    rerender({ selectable: ["a", "b"], scope: "page=2" })
    expect(result.current.chosen).toEqual([])
    expect(result.current.selection.isSelected("a")).toBe(false)
    expect(result.current.selection.pageChecked).toBe(false)
  })

  it("counts only the selectable rows in chosen and the header state", () => {
    const { result } = setup(["a", "b"])
    // "c" is not on the page, so it must not reach an action or the header.
    act(() => {
      result.current.selection.setSelected("c", true)
      result.current.selection.setSelected("a", true)
    })
    expect(result.current.chosen).toEqual(["a"])
    expect(result.current.selection.pageChecked).toBe("indeterminate")

    act(() => result.current.selection.setPageSelected(true))
    expect(result.current.chosen).toEqual(["a", "b"])
    expect(result.current.selection.pageChecked).toBe(true)

    act(() => result.current.selection.setPageSelected(false))
    expect(result.current.chosen).toEqual([])
    expect(result.current.selection.pageChecked).toBe(false)
  })
})
