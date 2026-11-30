// Audit (sidebar-stale): WHEN does an archived chat's ghost appear?
//
// The ghost (overview-row.stale-snapshot.test.tsx) appears at the moment the
// tombstone is pruned. applyProjectTreePayload (store/projects.ts) prunes only
// on a projects.tree refresh, and keeps a tombstone whose mutation is still
// in flight. Nothing refreshes the tree when the archive settles
// (archiveSession's finally only calls endSessionMutation), so if the refresh
// triggered by the archive's own sessions.changed lands while the RPC is still
// in flight — or is coalesced away by SESSIONS_LIST_TICK_GAP_MS (10 s,
// use-background-sync.ts) — the tombstone survives until the NEXT refresh:
// typically the one caused by archiving the next chat. That is exactly
// "when I archive another chat, the one I archived before reappears".
//
// Characterization (expected green): it pins the timing, not a fix.
import { atom } from 'nanostores'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { $activeGatewayProfile, $profiles, setShowAllProfiles } from '@/store/profile'

import { $projectTree, refreshProjectTree } from './projects'
import {
  $removedSessionIds,
  $sessionMutationsInFlight,
  beginSessionMutation,
  endSessionMutation,
  tombstoneSessions
} from './session-removal'

vi.mock('@/i18n', () => ({ translateNow: (key: string) => key }))
vi.mock('@/store/notifications', () => ({ notify: vi.fn() }))
vi.mock('@/lib/desktop-fs', () => ({
  desktopDefaultCwd: vi.fn(),
  isDesktopFsRemoteMode: vi.fn(),
  selectDesktopPaths: vi.fn(),
  writeDesktopFileText: vi.fn()
}))
vi.mock('@/store/gateway', () => ({
  $gateway: atom(null),
  activeGateway: vi.fn(),
  activeGatewayConnectionId: vi.fn(() => null),
  isActivePrimary: vi.fn(() => true),
  ensureActiveGatewayOpen: vi.fn()
}))
vi.mock('@/lib/desktop-git', async importOriginal => ({
  ...((await importOriginal()) as Record<string, unknown>),
  desktopGit: vi.fn()
}))
vi.mock('@/hermes', () => ({
  getHermesConfig: vi.fn(),
  getProfiles: vi.fn(),
  hermesApi: vi.fn(),
  setApiRequestProfile: vi.fn(),
  STARTUP_REQUEST_TIMEOUT_MS: 1000
}))

const gw = await import('@/store/gateway')

const tree = (ids: string[]) => ({
  active_id: null,
  projects: [{ id: 'p1', label: 'P', path: '/p1', repos: [], sessionCount: ids.length, sessionIds: ids }],
  scoped_session_ids: ids
})

describe('tombstone prune timing (audit sidebar-stale)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    $activeGatewayProfile.set('default')
    $profiles.set([{ is_default: true, name: 'default' } as never])
    $projectTree.set([])
    $removedSessionIds.set(new Set())
    $sessionMutationsInFlight.set(new Set())
    setShowAllProfiles(false)
  })

  it("characterization: an archived chat's tombstone outlives its archive until the next tree refresh (the next archive's)", async () => {
    const request = vi
      .fn()
      // refresh fired by A's sessions.changed, answered while A's RPC is in flight
      .mockResolvedValueOnce(tree(['b', 'c']))
      // refresh fired by archiving B
      .mockResolvedValueOnce(tree(['c']))

    const gateway = { connectionState: 'open', request }
    vi.mocked(gw.activeGateway).mockReturnValue(gateway as never)
    gw.$gateway.set(gateway as never)

    // Archive A.
    tombstoneSessions(['a'])
    beginSessionMutation(['a'])
    await refreshProjectTree()
    expect($removedSessionIds.get().has('a')).toBe(true) // kept: in flight

    endSessionMutation(['a']) // archive RPC settled
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1) // no refresh on settle
    expect($removedSessionIds.get().has('a')).toBe(true) // still masking A

    // Archive B: its refresh is the one that prunes A — the moment A's ghost
    // reappears in a stale "Show all" snapshot.
    tombstoneSessions(['b'])
    beginSessionMutation(['b'])
    await refreshProjectTree()
    expect($removedSessionIds.get().has('a')).toBe(false)
    expect($removedSessionIds.get().has('b')).toBe(true)
  })
})
