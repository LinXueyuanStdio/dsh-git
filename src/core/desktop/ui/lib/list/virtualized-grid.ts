import type { Grid } from 'react-virtualized'

/** React 19 removed findDOMNode; read the Grid's own scrolling element instead. */
export function gridDomElement(grid: Grid | null | undefined): HTMLElement | null {
  if (grid === null || grid === undefined) return null
  const element = (grid as unknown as { _scrollingContainer?: HTMLElement | null })._scrollingContainer
  return element ?? null
}
