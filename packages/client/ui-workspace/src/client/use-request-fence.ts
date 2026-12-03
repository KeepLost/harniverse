/** Read-request fencing shared by the workbench entries. */
import { useCallback, useEffect, useRef } from 'react'

type RequestRunner = <T>(
  request: (signal: AbortSignal) => Promise<T>,
  accept: (value: T) => void,
  reject: (error: string) => void,
  resource: string,
) => () => void

/**
 * Abort superseded resource requests and reject every result from an older Workspace generation.
 * @param workspaceId - the Workspace the entries currently address; a switch fences the older generation.
 * @returns the request runner.
 */
export function useRequestFence(workspaceId: string | undefined): RequestRunner {
  const generation = useRef(0)
  const active = useRef(new Set<AbortController>())
  const byResource = useRef(new Map<string, AbortController>())
  useEffect(() => {
    generation.current++
    return () => {
      generation.current++
      for (const controller of active.current) controller.abort()
      active.current.clear()
      byResource.current.clear()
    }
  }, [workspaceId])
  return useCallback(<T>(
    request: (signal: AbortSignal) => Promise<T>,
    accept: (value: T) => void,
    reject: (error: string) => void,
    resource: string,
  ) => {
    byResource.current.get(resource)?.abort()
    const controller = new AbortController()
    const started = generation.current
    active.current.add(controller)
    byResource.current.set(resource, controller)
    void request(controller.signal).then((value) => {
      if (!controller.signal.aborted && generation.current === started) accept(value)
    }).catch((error: unknown) => {
      if (controller.signal.aborted || generation.current !== started) return
      reject(error instanceof Error ? error.message : String(error))
    }).finally(() => {
      active.current.delete(controller)
      if (byResource.current.get(resource) === controller) byResource.current.delete(resource)
    })
    return () => {
      controller.abort()
      active.current.delete(controller)
      if (byResource.current.get(resource) === controller) byResource.current.delete(resource)
    }
  }, [])
}
