/** Focus hand-off between the workbench directory and the documents it opens. */

/**
 * Find the tree or search row that opened one workspace path.
 * @param path - workspace-relative path the row carries as its focus marker.
 * @returns the row element, or null while no visible surface renders it.
 */
export function focusTargetForPath(path: string): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>('[data-workbench-focus-path]')]
    .find(element => element.dataset.workbenchFocusPath === path) ?? null
}
