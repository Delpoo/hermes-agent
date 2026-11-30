// Audit (sidebar-stale): "Controles de sesión no disponibles: Session owner
// could not be resolved for <id> (session.control.read)".
//
// Opening a chat runs resumeSession → resolveStoredSession (owner for the
// resume) and the composer status stack then reads its controls through
// requestForOwnedSession → knownOwnerForSession, a SYNC ladder (tile route →
// owner hint → rows in $sessions/cron/messaging/unlisted stubs → runtime event
// owner). With more than one profile, an empty ladder fails closed.
//
// resolveStoredSession knows the chat's owner, but leaves no trace the sync
// ladder can read when (a) the row came from the project tree cache (it returns
// the cached row without caching it in $sessions), or (b) the backend row is
// archived (upsertResolvedSession refuses archived rows) — the ghost row case.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HermesModule from '@/hermes'
import { getSession } from '@/hermes'
import { $activeGatewayProfile, $profiles } from '@/store/profile'
import { $projectTree } from '@/store/projects'
import { $cronSessions, $messagingSessions, $sessions, $unlistedSessionOwnerRows } from '@/store/session'
import { isSessionOwnerResolutionError } from '@/store/session-owner-resolution'
import { $removedSessionIds } from '@/store/session-removal'
import { knownOwnerForSession, requestForOwnedSession } from '@/store/session-states'
import type { SessionInfo } from '@/types/hermes'

import { resolveStoredSession } from './utils'

vi.mock('@/hermes', async importActual => ({
  ...(await importActual<typeof HermesModule>()),
  getSession: vi.fn()
}))

const mockGetSession = vi.mocked(getSession)

const session = (over: Partial<SessionInfo>): SessionInfo => over as SessionInfo

// The user's install: four local profiles.
const fourProfiles = ['default', 'brujula', 'nexo', 'prisma'].map(name => ({ name }) as never)

const projectNode = (previewSessions: SessionInfo[]) =>
  ({
    id: 'p1',
    label: 'P',
    path: '/p1',
    previewSessions,
    repos: [],
    sessionCount: previewSessions.length,
    sessionIds: previewSessions.map(row => row.id)
  }) as never

function reset() {
  $cronSessions.set([])
  $messagingSessions.set([])
  $sessions.set([])
  $projectTree.set([])
  $removedSessionIds.set(new Set())
  $unlistedSessionOwnerRows.set([])
  mockGetSession.mockReset()
}

beforeEach(() => {
  reset()
  $profiles.set(fourProfiles)
  $activeGatewayProfile.set('default')
})

afterEach(() => {
  reset()
  $profiles.set([])
  $activeGatewayProfile.set('default')
})

describe('session controls after opening a chat from a project row (audit sidebar-stale)', () => {
  it('opening a project-preview chat outside the recents window leaves session controls unavailable', async () => {
    // A project whose newest chats are older than the loaded recents page: its
    // preview row is in $projectTree (profile-stamped by the gateway) but in
    // no $sessions slice.
    $projectTree.set([projectNode([session({ id: 'old-chat', profile: 'default', title: 'Old' })])])

    const resolved = await resolveStoredSession('old-chat')
    expect(resolved?.profile).toBe('default')
    expect(mockGetSession).not.toHaveBeenCalled()

    // The status stack's session.control.read must be routable now.
    expect(knownOwnerForSession('old-chat')).toBe('default')
  })

  it('clicking an archived chat that reappeared in a project list leaves session controls unavailable', async () => {
    // The ghost row: the backend already archived it.
    mockGetSession.mockResolvedValueOnce(session({ archived: true, id: 'ghost', profile: 'default' }))

    const resolved = await resolveStoredSession('ghost')
    expect(resolved?.archived).toBe(true)

    expect(knownOwnerForSession('ghost')).toBe('default')
  })

  it('characterization: with no owner on the ladder, session.control.read fails closed with the message the user saw', async () => {
    const error = await requestForOwnedSession('nobody', vi.fn() as never, 'session.control.read', {
      session_id: 'nobody'
    }).then(
      () => null,
      (reason: unknown) => reason
    )

    expect(isSessionOwnerResolutionError(error)).toBe(true)
    expect(String((error as Error).message)).toContain('Session owner could not be resolved for "nobody" (session.control.read)')
  })
})
