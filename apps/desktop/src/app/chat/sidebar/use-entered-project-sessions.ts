import { useStore } from '@nanostores/react'
import { replaceEqualDeep } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'

import { fetchProjectSessions } from '@/store/projects'
import {
  $removedSessionIds,
  captureSessionTombstoneGenerations,
  sessionRemovalIntersected,
  type SessionTombstoneGenerationSnapshot,
  tombstoneRowIds
} from '@/store/session-removal'

import { excludeProjectSessions, type SidebarProjectTree } from './projects/workspace-groups'

// The mounted drill-in owns its outcome. A global error flag lets a departed
// project's slow failure overwrite the next project's successful load.
export function useEnteredProjectSessions(
  projectId: string | undefined,
  ready: boolean,
  treeRevision: readonly SidebarProjectTree[],
  scope: string
) {
  const [project, setProject] = useState<SidebarProjectTree | null>(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [retryToken, setRetryToken] = useState(0)
  // Removal lifecycle when the shown snapshot was requested (see render below).
  const [removals, setRemovals] = useState<SessionTombstoneGenerationSnapshot | null>(null)
  const removed = useStore($removedSessionIds)

  // Refetch when the entered project's own overview node changes, not on every
  // tree refresh: each `projects.project_sessions` call hydrates the whole tree
  // on the backend, which takes seconds over a remote gateway (#77591). The
  // tree keeps unchanged nodes by reference, so this is stable across no-ops.
  const enteredNode = projectId ? treeRevision.find(node => node.id === projectId) : undefined

  useEffect(() => {
    setProject(null)
  }, [projectId, scope])

  useEffect(() => {
    let cancelled = false
    setFailed(false)

    if (!projectId || !ready) {
      setProject(null)
      setLoading(false)

      return
    }

    setLoading(true)
    const removalsAtRequest = captureSessionTombstoneGenerations()
    void fetchProjectSessions(projectId)
      .then(next => {
        if (!cancelled) {
          // An unchanged answer keeps its reference, so the lanes don't rebuild.
          setProject(current => replaceEqualDeep(current, next))
          setRemovals(removalsAtRequest)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [projectId, ready, enteredNode, scope, retryToken])

  // A background refetch keeps painting the rows it has; only a drill-in with
  // nothing loaded yet reports loading (the sidebar shows skeletons for it).
  // A chat archived/deleted after the snapshot was requested stays out even
  // after the projects.tree prune drops its tombstone and before the refetch
  // that prune triggers lands.
  const shown = useMemo(
    () =>
      project && removals
        ? excludeProjectSessions(project, row =>
            tombstoneRowIds(row).some(id => sessionRemovalIntersected(removals, id))
          )
        : project,
    // `removed` re-runs the guard on every tombstone edge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [project, removals, removed]
  )

  return {
    project: shown,
    failed,
    loading: loading && !project,
    retry: () => setRetryToken(token => token + 1)
  }
}
