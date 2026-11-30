// Audit (sidebar-stale): the entered-project drill-in keeps its own snapshot
// (useEnteredProjectSessions). It refetches when the entered project's tree
// node changes — which a removal does change — but the tombstone that hid the
// archived chat is pruned in the SAME applyProjectTreePayload call that
// publishes that node, while the refetch is still in flight. Until the
// refetch lands the drill-in carries the archived chat with nothing left to
// hide it (overlayLiveLanes only consults $removedSessionIds).
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'
import {
  $removedSessionIds,
  $sessionMutationsInFlight,
  beginSessionMutation,
  endSessionMutation,
  tombstoneSessions
} from '@/store/session-removal'
import { deferred } from '@/test/deferred'

import type { SidebarProjectTree } from './projects/workspace-groups'
import { useEnteredProjectSessions } from './use-entered-project-sessions'

const fetchProjectSessions = vi.hoisted(() => vi.fn())

vi.mock('@/store/projects', () => ({ fetchProjectSessions }))

const chat = (id: string): SessionInfo => ({ id, profile: 'default' }) as unknown as SessionInfo

const lanes = (sessions: SessionInfo[]): SidebarProjectTree =>
  ({
    id: 'p1',
    label: 'P',
    path: '/p1',
    repos: [{ id: 'r', label: 'r', path: '/p1', groups: [{ id: 'g', label: 'main', sessions }] }],
    sessionCount: sessions.length,
    sessionIds: sessions.map(session => session.id)
  }) as unknown as SidebarProjectTree

const overviewNode = (ids: string[]): SidebarProjectTree =>
  ({ id: 'p1', label: 'P', path: '/p1', repos: [], sessionCount: ids.length, sessionIds: ids }) as never

const carried = (project: null | SidebarProjectTree, id: string) =>
  Boolean(project?.repos.some(repo => repo.groups.some(group => group.sessions.some(s => s.id === id))))

// What the sidebar renders for the drill-in: the hook's project minus rows the
// optimistic layer hides (index.tsx overlayLiveLanes(removedSessionIds)).
const visibleCarries = (project: null | SidebarProjectTree, id: string) =>
  carried(project, id) && !$removedSessionIds.get().has(id)

beforeEach(() => {
  fetchProjectSessions.mockReset()
  $removedSessionIds.set(new Set())
  $sessionMutationsInFlight.set(new Set())
})

afterEach(() => {
  $removedSessionIds.set(new Set())
  $sessionMutationsInFlight.set(new Set())
})

describe('entered project after an archive (audit sidebar-stale)', () => {
  it('the entered project re-shows an archived chat after the tombstone prune until its refetch lands', async () => {
    const refetch = deferred<SidebarProjectTree>()
    fetchProjectSessions.mockResolvedValueOnce(lanes([chat('a'), chat('b')])).mockReturnValueOnce(refetch.promise)

    let tree = [overviewNode(['a', 'b'])]

    const { result, rerender } = renderHook(() => useEnteredProjectSessions('p1', true, tree, 'local:default'))

    await waitFor(() => expect(carried(result.current.project, 'a')).toBe(true))

    act(() => {
      tombstoneSessions(['a'])
      beginSessionMutation(['a'])
    })
    expect(visibleCarries(result.current.project, 'a')).toBe(false)
    act(() => endSessionMutation(['a']))

    // applyProjectTreePayload: new node for p1 (a gone) + tombstone pruned.
    act(() => {
      tree = [overviewNode(['b'])]
      $removedSessionIds.set(new Set())
      rerender()
    })

    // The refetch is in flight (it can take seconds: #77591). Nothing may
    // paint the archived chat meanwhile.
    expect(fetchProjectSessions).toHaveBeenCalledTimes(2)
    expect(visibleCarries(result.current.project, 'a')).toBe(false)

    await act(async () => refetch.resolve(lanes([chat('b')])))
    expect(carried(result.current.project, 'a')).toBe(false)
  })
})
