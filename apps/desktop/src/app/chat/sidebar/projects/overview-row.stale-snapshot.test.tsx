// Audit (sidebar-stale): the per-row "Show all N sessions" list is a one-shot
// snapshot held in ProjectOverviewRow state. These cases replay what the real
// sidebar does around it after a chat action:
//
//   - the sidebar (index.tsx overviewHidden) hides rows by `$removedSessionIds`
//     membership only, and passes the overlaid preview (overlayLivePreviews,
//     capped at PROJECT_PREVIEW_COUNT) as `previewSessions`;
//   - store/projects.ts applyProjectTreePayload publishes the new tree and, in
//     the same call, prunes every tombstone the backend no longer lists.
//
// Each test is named after the symptom the user sees. Red = the bug is live.
import { useStore } from '@nanostores/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'
import type * as ProjectsStore from '@/store/projects'
import { applyRenamedSessionTitle } from '@/store/projects'
import {
  $removedSessionIds,
  $sessionMutationsInFlight,
  beginSessionMutation,
  endSessionMutation,
  tombstoneSessions,
  untombstoneSessions
} from '@/store/session-removal'

import type * as Model from './model'
import { ProjectOverviewRow } from './overview-row'
import type { SidebarProjectTree } from './workspace-groups'

const projectsStore = vi.hoisted(() => ({
  fetchProjectSessions:
    vi.fn<(id: string, options?: { supersedable?: boolean }) => Promise<null | SidebarProjectTree>>(),
  projectProfile: vi.fn<() => null | string>(() => 'default'),
  // applyRenamedSessionTitle re-pulls the tree; there is no gateway here.
  refreshProjectTree: vi.fn(async () => undefined)
}))

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: {
      sidebar: {
        newSessionIn: (label: string) => `New session in ${label}`,
        projects: {
          enter: (label: string) => `Enter ${label}`,
          reorder: (label: string) => `Reorder ${label}`,
          toggle: (label: string, open: boolean) => `${open ? 'Show' : 'Hide'} ${label} sessions`,
          showAllCount: (count: number) => `Show all ${count} sessions`,
          autoDiscovered: 'Auto-discovered'
        },
        showMoreIn: (count: number, label: string) => `Show ${count} more in ${label}`
      }
    }
  }),
  translateNow: (key: string) => key
}))

vi.mock('@/store/projects', async importOriginal => ({
  ...(await importOriginal<typeof ProjectsStore>()),
  ...projectsStore
}))

vi.mock('./model', async () => ({
  ...(await vi.importActual<typeof Model>('./model')),
  latestProjectSessions: (project: SidebarProjectTree, limit: number) =>
    (project.repos ?? [])
      .flatMap(repo => repo.groups.flatMap(group => group.sessions))
      .sort((a, b) => (b.last_active ?? 0) - (a.last_active ?? 0))
      .slice(0, limit),
  useWorkspaceNodeOpen: () => [true, vi.fn()]
}))

vi.mock('./project-menu', () => ({
  ProjectContextMenu: ({ children }: { children: ReactNode }) => children,
  ProjectMenu: () => null
}))

const chat = (id: string, lastActive: number, title = id): SessionInfo =>
  ({ id, last_active: lastActive, title, profile: 'default' }) as unknown as SessionInfo

const PREVIEW = 3

// What the backend tree (projects.tree) says about the project right now, and
// the live preview the sidebar overlays on it.
interface TreeState {
  project: SidebarProjectTree
  preview: SessionInfo[]
}

const node = (sessions: SessionInfo[], claimed = sessions): SidebarProjectTree =>
  ({
    id: 'p1',
    label: 'Proyecto',
    path: '/work/p1',
    repos: [],
    sessionCount: sessions.length,
    sessionIds: claimed.map(item => item.id)
  }) as unknown as SidebarProjectTree

const hydrated = (sessions: SessionInfo[]): SidebarProjectTree =>
  ({
    ...node(sessions),
    repos: [{ id: 'r', label: 'r', path: '/work/p1', groups: [{ id: 'g', label: 'main', sessions }] }]
  }) as unknown as SidebarProjectTree

const $tree = atom<TreeState>({ project: node([]), preview: [] })

const treeState = (sessions: SessionInfo[], claimed = sessions): TreeState => ({
  project: node(sessions, claimed),
  preview: [...sessions].sort((a, b) => (b.last_active ?? 0) - (a.last_active ?? 0)).slice(0, PREVIEW)
})

// The sidebar's composition (index.tsx overviewHidden + overlayLivePreviews):
// hide by tombstone membership, preview = top-3 minus tombstoned rows.
function SidebarHarness() {
  const removed = useStore($removedSessionIds)
  const { preview, project } = useStore($tree)
  const isHidden = (session: SessionInfo) => removed.has(session.id)

  return (
    <ProjectOverviewRow
      isSessionHidden={isHidden}
      previewSessions={preview.filter(session => !isHidden(session))}
      project={project}
      renderRows={items => <div data-testid="rows">{items.map(item => item.title ?? item.id).join(',')}</div>}
    />
  )
}

const rows = () => screen.getByTestId('rows').textContent

// applyProjectTreePayload: publish the tree, then prune tombstones the backend
// no longer lists unless their mutation is still in flight.
function landTreeRefresh(next: TreeState, scoped: string[]) {
  act(() => {
    $tree.set(next)
    const inFlight = $sessionMutationsInFlight.get()
    const keep = new Set([...$removedSessionIds.get()].filter(id => scoped.includes(id) || inFlight.has(id)))
    $removedSessionIds.set(keep)
  })
}

async function expandShowAll(count: number) {
  fireEvent.click(screen.getByRole('button', { name: `Show all ${count} sessions` }))
  await waitFor(() => expect(projectsStore.fetchProjectSessions).toHaveBeenCalled())
}

beforeEach(() => {
  $removedSessionIds.set(new Set())
  $sessionMutationsInFlight.set(new Set())
  projectsStore.fetchProjectSessions.mockReset()
  projectsStore.projectProfile.mockReset().mockReturnValue('default')
})

afterEach(() => {
  cleanup()
  $removedSessionIds.set(new Set())
  $sessionMutationsInFlight.set(new Set())
})

describe('"Show all" list after chat actions (audit sidebar-stale)', () => {
  const five = [chat('s1', 500), chat('s2', 400), chat('s3', 300), chat('s4', 200), chat('s5', 100)]

  it.each(['archived', 'deleted'])(
    'the %s chat comes back in the expanded "Show all" list once the tree refresh prunes its tombstone',
    async () => {
      const remaining = five.filter(item => item.id !== 's4')
      // Any refetch must see the backend truth (s4 gone), so a refetch-based
      // fix passes too.
      projectsStore.fetchProjectSessions
        .mockResolvedValueOnce(hydrated(five))
        .mockResolvedValue(hydrated(remaining))
      $tree.set(treeState(five))
      render(<SidebarHarness />)
      await expandShowAll(5)
      await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5'))

      // archiveSession / removeSession: tombstone + in-flight, RPC, settle.
      act(() => {
        tombstoneSessions(['s4'])
        beginSessionMutation(['s4'])
      })
      expect(rows()).toBe('s1,s2,s3,s5')
      act(() => endSessionMutation(['s4']))

      // The next projects.tree no longer lists s4 → tombstone pruned.
      landTreeRefresh(treeState(remaining), remaining.map(item => item.id))

      await waitFor(() => expect(rows()).toBe('s1,s2,s3,s5'))
      // And it stays gone.
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(rows()).toBe('s1,s2,s3,s5')
    }
  )

  it('an archived chat older than the tree session window comes back in the expanded list after the prune', async () => {
    // projects.tree caps its scan at session_limit=2000 (methods_config.py),
    // project_sessions at 5000: a project's oldest rows are in the hydrated
    // lanes but in no `sessionIds`. Six rows, the tree claims the newest five.
    const six = [...five, chat('s6', 50)]
    const claimed = six.slice(0, 5)
    projectsStore.fetchProjectSessions
      .mockResolvedValueOnce(hydrated(six))
      .mockResolvedValue(hydrated(six.slice(0, 5)))
    $tree.set(treeState(six, claimed))
    render(<SidebarHarness />)
    await expandShowAll(6)
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5,s6'))

    act(() => {
      tombstoneSessions(['s6'])
      beginSessionMutation(['s6'])
    })
    act(() => endSessionMutation(['s6']))
    // s6 was never in scoped_session_ids, so the first refresh prunes it.
    landTreeRefresh(treeState(six.slice(0, 5), claimed), claimed.map(item => item.id))

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(rows()).toBe('s1,s2,s3,s4,s5')
  })

  it.each([
    ['moved in from another project (drag or "Move to project")'],
    ['unarchived from the Archived view']
  ])('a chat %s never shows in the expanded "Show all" list of its project', async () => {
    // x is older than the 3-row preview, so only the hydrated lanes can show it.
    const x = chat('x', 150)
    const withX = [...five, x]
    projectsStore.fetchProjectSessions.mockResolvedValueOnce(hydrated(five)).mockResolvedValue(hydrated(withX))
    $tree.set(treeState(five))
    render(<SidebarHarness />)
    await expandShowAll(5)
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5'))

    // session.workspace.move / setSessionArchived(false) landed; the refreshed
    // tree now claims x for this project (count 6).
    landTreeRefresh(treeState(withX), withX.map(item => item.id))

    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,x,s5'), { timeout: 1500 })
  })

  it('a chat renamed from the expanded "Show all" list keeps its old title there', async () => {
    const renamed = five.map(item => (item.id === 's5' ? { ...item, title: 'Nuevo nombre' } : item))
    projectsStore.fetchProjectSessions.mockResolvedValueOnce(hydrated(five)).mockResolvedValue(hydrated(renamed))
    $tree.set(treeState(five))
    render(<SidebarHarness />)
    await expandShowAll(5)
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5'))

    // session-actions-menu.tsx: rename RPC ok → applyRenamedSessionTitle
    // patches $projectTree (not this snapshot) and re-pulls the tree, whose
    // node for p1 is unchanged (s5 is not a preview row).
    act(() => applyRenamedSessionTitle('s5', 'Nuevo nombre'))
    landTreeRefresh(treeState(five), five.map(item => item.id))

    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,Nuevo nombre'), { timeout: 1500 })
  })

  it('a slow older refresh of the expanded list cannot drop a chat a newer refresh added', async () => {
    // Two tree changes in a row start two background re-hydrates; the first
    // answer is slow and lands last. Only the newest request may paint.
    const x = chat('x', 150)
    const y = chat('y', 120)
    const withX = [...five, x]
    const withXY = [...withX, y]
    let resolveSlow: (tree: null | SidebarProjectTree) => void = () => undefined
    projectsStore.fetchProjectSessions
      .mockResolvedValueOnce(hydrated(five))
      .mockImplementationOnce(
        () =>
          new Promise<null | SidebarProjectTree>(resolve => {
            resolveSlow = resolve
          })
      )
      .mockResolvedValue(hydrated(withXY))
    $tree.set(treeState(five))
    render(<SidebarHarness />)
    await expandShowAll(5)
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5'))

    landTreeRefresh(treeState(withX), withX.map(item => item.id))
    landTreeRefresh(treeState(withXY), withXY.map(item => item.id))
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,x,y,s5'), { timeout: 1500 })

    await act(async () => {
      resolveSlow(hydrated(withX))
      await Promise.resolve()
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(rows()).toBe('s1,s2,s3,s4,x,y,s5')
  })

  it('a chat unarchived after the tree refresh pruned its mark shows again in the expanded list', async () => {
    // s6 is past the tree's session window, so neither the archive nor the
    // unarchive changes the project's membership and nothing re-hydrates the
    // list: only the release edge of the unarchive can bring it back.
    const six = [...five, chat('s6', 50)]
    const claimed = six.slice(0, 5)
    projectsStore.fetchProjectSessions.mockResolvedValue(hydrated(six))
    const state = treeState(six, claimed)
    $tree.set(state)
    render(<SidebarHarness />)
    await expandShowAll(6)
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5,s6'))

    act(() => {
      tombstoneSessions(['s6'])
      beginSessionMutation(['s6'])
    })
    act(() => endSessionMutation(['s6']))
    // Same tree node (replaceEqualDeep keeps it): the prune, no re-hydrate.
    landTreeRefresh(state, claimed.map(item => item.id))
    expect(rows()).toBe('s1,s2,s3,s4,s5')

    // Unarchive from the Archived view: untombstoneSessions after the RPC.
    act(() => untombstoneSessions(['s6']))
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5,s6'))
  })

  it('a failed archive (rollback) keeps the chat in the expanded list', async () => {
    // Guard for any fix: the release edge must re-admit the row.
    projectsStore.fetchProjectSessions.mockResolvedValue(hydrated(five))
    $tree.set(treeState(five))
    render(<SidebarHarness />)
    await expandShowAll(5)
    await waitFor(() => expect(rows()).toBe('s1,s2,s3,s4,s5'))

    act(() => {
      tombstoneSessions(['s4'])
      beginSessionMutation(['s4'])
    })
    act(() => {
      untombstoneSessions(['s4'])
      endSessionMutation(['s4'])
    })
    landTreeRefresh(treeState(five), five.map(item => item.id))

    expect(rows()).toBe('s1,s2,s3,s4,s5')
  })
})
