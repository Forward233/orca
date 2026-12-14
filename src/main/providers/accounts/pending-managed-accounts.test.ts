import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE } from '../../../shared/agent-accounts/claude/claude-sign-in-link'
import type {
  ClaudeManagedAccount,
  CodexManagedAccount
} from '../../../shared/agent-accounts/managed-account-types'
import {
  assertPendingClaudeLoginMatches,
  assertPendingCodexLoginMatches,
  CODEX_ACCOUNT_NEEDS_SIGN_IN_MESSAGE,
  isPendingManagedAccount,
  PendingAccountSignInError
} from '../../../shared/agent-accounts/pending-managed-account'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { ClaudeProfileRouter } from '../../claude-accounts/profiles/routing/claude-profile-router'
import { installClaudeProfileRouter } from '../../claude-accounts/profiles/routing/claude-profile-installed-router'
import { claudeProfileSelectionHomes } from '../../claude-accounts/profiles/routing/claude-profile-selection-homes'
import {
  ClaudeAccountSelection,
  type ClaudeAccountRuntime,
  type ClaudeAccountSettings,
  type ClaudeAccountUsage
} from '../../claude-accounts/selection/claude-account-selection'
import { ClaudeAccountRegistration } from '../../claude-accounts/sign-in/claude-account-registration'
import { CodexAccountIdentity } from '../../codex-accounts/credentials/codex-account-identity'
import {
  isCodexHomeAuthReadyForLaunch,
  waitForManagedCodexAuthReady
} from '../../codex-accounts/credentials/managed-codex-auth-readiness'
import { CodexManagedHomeLifecycle } from '../../codex-accounts/managed-homes/codex-managed-home-lifecycle'
import { CodexManagedHomePath } from '../../codex-accounts/managed-homes/codex-managed-home-path'
import { CodexAccountRegistration } from '../../codex-accounts/account-management/codex-account-registration'
import { CodexAccountSelection } from '../../codex-accounts/account-management/codex-account-selection'
import { resolveCodexHomeAfterManagedAuthReadiness } from '../../ipc/pty/host-env/codex-home'
import { resolveInactiveCodexAccounts } from '../../rate-limits/inactive-codex-accounts'
import { fetchInactiveClaudeAccountUsage } from '../../rate-limits/providers/claude/claude-managed-account-usage'
import { HostAccountSignInFlows } from '../../runtime/agent-session/environment/host-account-sign-in-flows'
import { resolveStructuredClaudeAccountHomePath } from '../../runtime/agent-session/environment/structured-agent-account-home'
import { providerLiveUsageAccounts } from './provider-live-usage-accounts'
import { resolveNextHostAccount } from './next-account-resolution'

const tempDirs: string[] = []
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const makeCodexAuth = (email: string, ws?: string, prov?: string, label?: string) => {
  const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const idToken = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
    email,
    'https://api.openai.com/auth': {
      ...(prov ? { chatgpt_account_id: prov } : {}),
      ...(ws ? { workspace_account_id: ws } : {}),
      ...(label ? { workspace_name: label } : {})
    }
  })}.sig`
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      access_token: 'fake-access',
      refresh_token: 'fake-refresh',
      id_token: idToken,
      ...(prov ? { account_id: prov } : {})
    }
  })
}

const writeClaude = (dir: string, oauthAccount: Record<string, string> | null) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.claude.json'), JSON.stringify(oauthAccount ? { oauthAccount } : {}))
}

const isSignInErr = (code: 'identityMismatch' | 'unverified', text?: string) => (err: unknown) =>
  err instanceof PendingAccountSignInError &&
  err.errorCode === code &&
  (!text || err.message.includes(text))

afterEach(() => {
  installClaudeProfileRouter(undefined)
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Pending Claude accounts', () => {
  function setupClaude() {
    const root = makeTempDir('orca-pending-claude-')
    const [dataRoot, userHome] = [join(root, 'userData'), join(root, 'home')]
    mkdirSync(dataRoot, { recursive: true })
    writeClaude(join(userHome, '.claude'), {
      emailAddress: 'alex@example.test',
      organizationUuid: 'org-a',
      organizationName: 'Org A'
    })
    const mk = (id: string, org: string, name: string, pending: boolean): ClaudeManagedAccount => ({
      id,
      email: pending ? 'alex@example.test' : 'existing@example.test',
      organizationUuid: org,
      organizationName: name,
      managedAuthPath: '',
      managedAuthRuntime: 'host',
      authMethod: 'subscription-oauth',
      createdAt: pending ? 100 : 50,
      updatedAt: pending ? 100 : 50,
      lastAuthenticatedAt: pending ? 0 : 50,
      ...(pending ? { signedOutAt: 100 } : {})
    })
    const [pendingA, pendingB, real] = [
      mk('claude-pending-a', 'org-a', 'Org A', true),
      mk('claude-pending-b', 'org-b', 'Org B', true),
      mk('claude-real-1', 'org-real', 'Real Org', false)
    ]
    let settings: ClaudeAccountSettings = {
      claudeManagedAccounts: [pendingA, pendingB, real],
      activeClaudeManagedAccountId: null,
      activeClaudeManagedAccountIdsByRuntime: { host: null, wsl: {} },
      managedAccountDisplayNames: { claude: { 'claude-pending-a': 'Alex Work A' } },
      automaticAccountSwitchFloors: undefined
    }
    const store = {
      getSettings: () => settings,
      updateSettings: (patch: Partial<ClaudeAccountSettings>) => {
        settings = { ...settings, ...patch }
      }
    }
    const router = new ClaudeProfileRouter({
      getSettings: () => ({ ...settings, agentStatusHooksEnabled: false, disabledTuiAgents: [] }),
      dataRoot,
      userHome,
      env: {}
    })
    installClaudeProfileRouter(router)
    for (const acc of [pendingA, pendingB, real]) {
      acc.managedAuthPath = router.accountHome(acc.id)
    }
    writeClaude(real.managedAuthPath, {
      emailAddress: 'existing@example.test',
      organizationUuid: 'org-real',
      organizationName: 'Real Org'
    })
    const removeFolderSpy = vi.fn(async (id: string) =>
      rmSync(router.accountHome(id), { recursive: true, force: true })
    )
    const [syncSpy, refreshUsageSpy, evictCacheSpy] = [
      vi.fn(async () => {}),
      vi.fn(async () => {}),
      vi.fn()
    ]
    const runtimeAuth: ClaudeAccountRuntime = {
      router,
      syncForCurrentSelection: syncSpy,
      publishAll: vi.fn(async () => {}),
      removeAccountFolder: removeFolderSpy,
      prepareAccountFolder: async (id) => {
        const home = router.accountHome(id)
        mkdirSync(home, { recursive: true })
        return { configDir: home, readPath: home }
      }
    }
    const rateLimits: ClaudeAccountUsage = {
      evictInactiveClaudeCache: evictCacheSpy,
      refreshForClaudeAccountChange: refreshUsageSpy as never
    }
    const selection = new ClaudeAccountSelection(store, rateLimits, runtimeAuth)
    const registration = new ClaudeAccountRegistration({
      store,
      rateLimits,
      runtimeAuth,
      selection
    })
    return {
      router,
      store,
      selection,
      registration,
      pendingA,
      pendingB,
      real,
      removeFolderSpy,
      syncSpy,
      refreshUsageSpy,
      evictCacheSpy,
      getSettings: () => settings
    }
  }

  it('guards list, System default, select, pinned launch, usage and auto-switch while pending', async () => {
    const h = setupClaude()
    writeClaude(h.router.accountHome(h.pendingA.id), {
      emailAddress: 'other@example.test',
      organizationUuid: 'org-wrong'
    })
    expect([
      isPendingManagedAccount(h.pendingA),
      isPendingManagedAccount(h.real),
      h.router.coveredBySystemDefault(h.pendingA.id)
    ]).toEqual([true, false, false])

    const rowA = h.selection.list().accounts.find((a) => a.id === h.pendingA.id)!
    expect(rowA).toMatchObject({
      needsSignIn: true,
      email: 'alex@example.test',
      displayName: 'Alex Work A'
    })
    expect(rowA.runsOnSystemDefault).toBeUndefined()
    await expect(h.selection.select(h.pendingA.id)).rejects.toThrow(
      CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE
    )

    h.store.updateSettings({
      activeClaudeManagedAccountId: h.pendingA.id,
      activeClaudeManagedAccountIdsByRuntime: { host: h.pendingA.id, wsl: {} }
    })
    expect([h.router.selectedProfile(), h.selection.list().activeAccountId]).toEqual([null, null])
    await expect(
      resolveStructuredClaudeAccountHomePath({
        launchEnv: { CLAUDE_CONFIG_DIR: h.router.accountHome(h.pendingA.id) },
        wslDistro: null,
        getClaudeConfigDirectory: () => h.router.systemDefaultHome()
      })
    ).rejects.toThrow(CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE)

    const homes = await claudeProfileSelectionHomes(
      h.router,
      h.getSettings(),
      Promise.resolve(),
      {}
    )
    expect(homes).not.toContain(h.router.accountHome(h.pendingA.id))
    expect(homes).toContain(h.router.accountHome(h.real.id))
    const live = providerLiveUsageAccounts(() => ({
      ...(h.getSettings() as GlobalSettings),
      codexManagedAccounts: []
    }))
    expect(live('claude', h.router.accountHome(h.pendingA.id))).toBeUndefined()
    expect(live('claude', h.router.accountHome(h.real.id))?.account.accountId).toBe(h.real.id)
    expect(
      (await fetchInactiveClaudeAccountUsage({ id: h.pendingA.id })).usageMetadata?.failureKind
    ).toBe('missing-credentials')
    const next = await resolveNextHostAccount({
      provider: 'claude',
      settings: { claudeManagedAccounts: [h.real, h.pendingA] },
      observations: undefined,
      cooldowns: undefined,
      launchEnv: {},
      activeAccount: { id: h.real.id, home: h.real.managedAuthPath },
      affectedChats: [],
      now: Date.now()
    })
    expect('reason' in next && next.reason).toBe('not-signed-in')
    h.selection.rename(h.pendingA.id, 'Alex Renamed')
    expect(h.selection.list().accounts.find((a) => a.id === h.pendingA.id)?.displayName).toBe(
      'Alex Renamed'
    )
  })

  it('rejects wrong email/org/missing evidence, handles cleanup failure, and fills same ID in place', async () => {
    const h = setupClaude()
    const signInA = (oauth: Record<string, string>) =>
      h.registration.signIn({ accountId: h.pendingA.id }, async (folder) =>
        writeClaude(folder.windowsPath, oauth)
      )
    await expect(
      h.registration.signIn({ accountId: h.pendingA.id }, async (folder) => {
        writeClaude(folder.windowsPath, {
          emailAddress: 'wrong@example.test',
          organizationUuid: 'org-a'
        })
        expect(h.selection.list().accounts.find((a) => a.id === h.pendingA.id)).toMatchObject({
          needsSignIn: true,
          email: 'alex@example.test'
        })
      })
    ).rejects.toSatisfy(isSignInErr('identityMismatch', 'wrong@example.test'))
    expect(existsSync(h.router.accountHome(h.pendingA.id))).toBe(false)

    await expect(
      signInA({ emailAddress: 'alex@example.test', organizationUuid: 'org-b' })
    ).rejects.toSatisfy(isSignInErr('identityMismatch', 'organization'))
    await expect(signInA({ emailAddress: 'alex@example.test' })).rejects.toSatisfy(
      isSignInErr('unverified')
    )

    h.removeFolderSpy
      .mockImplementationOnce(async (id) =>
        rmSync(h.router.accountHome(id), { recursive: true, force: true })
      )
      .mockImplementationOnce(async () => {
        throw new Error('EBUSY')
      })
    await expect(
      signInA({ emailAddress: 'wrong@example.test', organizationUuid: 'org-a' })
    ).rejects.toSatisfy(isSignInErr('identityMismatch'))
    h.removeFolderSpy.mockImplementationOnce(async () => {
      throw new Error('EBUSY')
    })
    await expect(
      h.registration.signIn({ accountId: h.pendingA.id }, async () => {})
    ).rejects.toThrow('EBUSY')

    const resA = await signInA({ emailAddress: 'alex@example.test', organizationUuid: 'org-a' })
    const filledA = h.selection.requireAccount(h.pendingA.id)
    expect(isPendingManagedAccount(filledA)).toBe(false)
    expect(filledA.createdAt).toBe(100)
    expect(filledA.signedOutAt).toBeUndefined()
    expect(h.getSettings().claudeManagedAccounts.map((a) => a.id)).toEqual([
      h.pendingA.id,
      h.pendingB.id,
      h.real.id
    ])
    expect(resA.activeAccountId).toBeNull()
    expect(resA.accounts.find((a) => a.id === h.pendingA.id)?.needsSignIn).toBeUndefined()
    expect(resA.accounts.find((a) => a.id === h.pendingB.id)?.needsSignIn).toBe(true)
    expect(h.syncSpy).not.toHaveBeenCalled()
    expect(h.refreshUsageSpy).not.toHaveBeenCalled()
    expect(h.evictCacheSpy).toHaveBeenCalledWith(h.pendingA.id)

    await h.registration.signIn({ accountId: h.pendingB.id }, async (f) =>
      writeClaude(f.windowsPath, { emailAddress: 'alex@example.test', organizationUuid: 'org-b' })
    )
    expect(isPendingManagedAccount(h.selection.requireAccount(h.pendingB.id))).toBe(false)

    await h.registration.signIn({ accountId: h.real.id }, async (f) =>
      writeClaude(f.windowsPath, {
        emailAddress: 'renamed@example.test',
        organizationUuid: 'org-renamed'
      })
    )
    expect(h.selection.requireAccount(h.real.id).email).toBe('renamed@example.test')
    expect(h.syncSpy).toHaveBeenCalled()
  })
})

describe('Pending Codex accounts', () => {
  async function setupCodex() {
    const accountsRoot = join(makeTempDir('orca-pending-codex-'), 'codex-accounts')
    mkdirSync(accountsRoot, { recursive: true })
    const managedHomePaths = new CodexManagedHomePath()
    vi.spyOn(managedHomePaths, 'getRoot').mockReturnValue(accountsRoot)
    const managedHomes = new CodexManagedHomeLifecycle(managedHomePaths)
    const [homeA, homeB, homeReal] = await Promise.all([
      managedHomes.create('codex-pending-a'),
      managedHomes.create('codex-pending-b'),
      managedHomes.create('codex-real-1')
    ])
    writeFileSync(
      join(homeReal.managedHomePath, 'auth.json'),
      makeCodexAuth('existing@example.test', 'ws-real', 'prov-real', 'Real WS')
    )
    const mk = (
      id: string,
      ws: string,
      prov: string,
      home: string,
      pending: boolean
    ): CodexManagedAccount => ({
      id,
      email: pending ? 'alex@example.test' : 'existing@example.test',
      workspaceAccountId: ws,
      providerAccountId: prov,
      workspaceLabel: ws,
      managedHomePath: home,
      managedHomeRuntime: 'host',
      createdAt: pending ? 200 : 50,
      updatedAt: pending ? 200 : 50,
      lastAuthenticatedAt: pending ? 0 : 50,
      ...(pending ? { signedOutAt: 200 } : {})
    })
    const [pendingA, pendingB, real] = [
      mk('codex-pending-a', 'ws-a', 'prov-a', homeA.managedHomePath, true),
      mk('codex-pending-b', 'ws-b', 'prov-b', homeB.managedHomePath, true),
      mk('codex-real-1', 'ws-real', 'prov-real', homeReal.managedHomePath, false)
    ]
    let settings = {
      codexManagedAccounts: [pendingA, pendingB, real],
      activeCodexManagedAccountId: null as string | null,
      activeCodexManagedAccountIdsByRuntime: { host: null as string | null, wsl: {} },
      managedAccountDisplayNames: { codex: { 'codex-pending-a': 'Alex Codex A' } }
    } as unknown as GlobalSettings
    const store = {
      getSettings: () => settings,
      updateSettings: (patch: Partial<GlobalSettings>) => {
        settings = { ...settings, ...patch }
      }
    }
    const identity = new CodexAccountIdentity((path, id) => managedHomePaths.assert(path, id))
    const [syncAllSpy, refreshQuotaSpy, evictCacheSpy, clearLastWrittenSpy] = [
      vi.fn(async () => {}),
      vi.fn(async () => {}),
      vi.fn(),
      vi.fn()
    ]
    const configMirror = {
      safeSyncToManagedHomes: syncAllSpy,
      safeSyncIntoManagedHome: vi.fn(async () => {}),
      readForManagedHome: vi.fn(async () => null),
      assertOAuthAccountAddAllowed: vi.fn()
    }
    const rateLimits = {
      refreshForCodexAccountChange: refreshQuotaSpy,
      evictInactiveCodexCache: evictCacheSpy,
      deleteAccountReadings: vi.fn()
    }
    const runtimeHome = {
      syncForCurrentSelection: vi.fn(),
      clearLastWrittenAuthJson: clearLastWrittenSpy
    }
    const sharedDeps = {
      store: store as never,
      rateLimits: rateLimits as never,
      runtimeHome: runtimeHome as never,
      configMirror: configMirror as never
    }
    const selection = new CodexAccountSelection({
      ...sharedDeps,
      lifecycle: {},
      resolveSystemDefault: async () => ({
        hasAuth: true,
        authKind: 'oauth',
        email: 'alex@example.test',
        providerAccountId: 'prov-a',
        workspaceLabel: 'WS A'
      }),
      readIdentityFromHostHome: (path, id, validate) =>
        identity.readFromTrustedHome(managedHomePaths.assert(path, id) as string, validate),
      removeManagedHome: managedHomes.safeRemove.bind(managedHomes),
      discardResetAttempts: async () => {}
    })
    const registration = new CodexAccountRegistration({
      ...sharedDeps,
      readIdentityFromHome: identity.readFromHome.bind(identity),
      selection,
      managedHomePaths,
      managedHomes,
      login: async () => {}
    })
    return {
      selection,
      registration,
      pendingA,
      pendingB,
      real,
      syncAllSpy,
      refreshQuotaSpy,
      evictCacheSpy,
      clearLastWrittenSpy,
      getSettings: () => settings
    }
  }

  it('guards list repair, select, pinned launch, readiness and inactive usage while pending', async () => {
    const h = await setupCodex()
    writeFileSync(
      join(h.pendingA.managedHomePath, 'auth.json'),
      makeCodexAuth('hijack@example.test', 'ws-hijack', 'prov-hijack')
    )
    const rowA = (await h.selection.list()).accounts.find((a) => a.id === h.pendingA.id)!
    expect(rowA).toMatchObject({
      needsSignIn: true,
      email: 'alex@example.test',
      workspaceAccountId: 'ws-a'
    })
    await expect(h.selection.select(h.pendingA.id)).rejects.toThrow(
      CODEX_ACCOUNT_NEEDS_SIGN_IN_MESSAGE
    )
    const readinessArgs = {
      codexHomePath: h.pendingA.managedHomePath,
      settings: h.getSettings(),
      target: { runtime: 'host' as const }
    }
    expect(isCodexHomeAuthReadyForLaunch(readinessArgs)).toBe(false)
    expect(await waitForManagedCodexAuthReady(readinessArgs)).toBe(false)
    expect(() =>
      assertPendingClaudeLoginMatches(
        { email: 'alex@example.test', organizationUuid: null },
        { email: 'alex@example.test', organizationUuid: 'org-a' }
      )
    ).toThrow(PendingAccountSignInError)
    expect(() =>
      assertPendingCodexLoginMatches(
        { email: 'alex@example.test', workspaceAccountId: null, providerAccountId: null },
        { email: 'alex@example.test', workspaceAccountId: 'ws-a', providerAccountId: 'prov-a' }
      )
    ).toThrow(PendingAccountSignInError)
    expect(() =>
      resolveCodexHomeAfterManagedAuthReadiness({
        selectedCodexHomePath: h.pendingA.managedHomePath,
        requiredCodexHomePath: h.pendingA.managedHomePath,
        getSettings: h.getSettings,
        target: { runtime: 'host' },
        resolveCurrent: () => null,
        resolveAfterUnavailable: () => null
      })
    ).toThrow(CODEX_ACCOUNT_NEEDS_SIGN_IN_MESSAGE)
    expect(
      resolveInactiveCodexAccounts(h.getSettings(), () => ({ kind: 'skip' })).map((e) => e.id)
    ).toEqual([h.real.id])
    const live = providerLiveUsageAccounts(() => ({
      ...h.getSettings(),
      claudeManagedAccounts: []
    }))
    expect(live('codex', h.pendingA.managedHomePath)).toBeUndefined()
    expect(live('codex', h.real.managedHomePath)?.account.accountId).toBe(h.real.id)
  })

  it('validates staging auth before atomic write, clears crashed auth on retry, and fills same ID in place', async () => {
    const h = await setupCodex()
    writeFileSync(
      join(h.pendingA.managedHomePath, 'auth.json'),
      makeCodexAuth('stale@example.test', 'ws-stale', 'prov-stale')
    )
    const reauthA = (authJson?: string, opts?: { activateIfSelectionWasEmpty?: boolean }) =>
      h.registration.reauthenticate(h.pendingA.id, opts, async (staging) => {
        if (authJson !== undefined) {
          writeFileSync(join(staging, 'auth.json'), authJson)
        }
      })
    await expect(reauthA(makeCodexAuth('wrong@example.test', 'ws-a', 'prov-a'))).rejects.toSatisfy(
      isSignInErr('identityMismatch', 'wrong@example.test')
    )
    expect(existsSync(join(h.pendingA.managedHomePath, 'auth.json'))).toBe(false)
    expect(existsSync(join(h.pendingA.managedHomePath, '.orca-reauth-login'))).toBe(false)
    await expect(reauthA(makeCodexAuth('alex@example.test', 'ws-b', 'prov-b'))).rejects.toSatisfy(
      isSignInErr('identityMismatch', 'workspace')
    )
    await expect(reauthA()).rejects.toSatisfy(isSignInErr('unverified'))
    await expect(
      reauthA(JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-fake' }))
    ).rejects.toSatisfy(isSignInErr('unverified'))

    const resA = await reauthA(makeCodexAuth('alex@example.test', 'ws-a', 'prov-a', 'WS A'), {
      activateIfSelectionWasEmpty: true
    })
    const filledA = h.selection.requireAccount(h.pendingA.id)
    expect(isPendingManagedAccount(filledA)).toBe(false)
    expect(filledA.createdAt).toBe(200)
    expect(filledA.signedOutAt).toBeUndefined()
    expect(resA.activeAccountId).toBeNull()
    expect(resA.accounts.find((a) => a.id === h.pendingA.id)?.needsSignIn).toBeUndefined()
    expect(resA.accounts.find((a) => a.id === h.pendingB.id)?.needsSignIn).toBe(true)
    expect(h.syncAllSpy).not.toHaveBeenCalled()
    expect(h.refreshQuotaSpy).not.toHaveBeenCalled()
    expect(h.clearLastWrittenSpy).toHaveBeenCalledWith(h.pendingA.id)
    expect(h.evictCacheSpy).toHaveBeenCalledWith(h.pendingA.id)
    expect(readFileSync(join(h.pendingA.managedHomePath, 'auth.json'), 'utf-8')).toContain(
      'fake-access'
    )

    await h.registration.reauthenticate(h.pendingB.id, undefined, async (staging) =>
      writeFileSync(
        join(staging, 'auth.json'),
        makeCodexAuth('alex@example.test', 'ws-b', 'prov-b', 'WS B')
      )
    )
    expect(isPendingManagedAccount(h.selection.requireAccount(h.pendingB.id))).toBe(false)

    await h.registration.reauthenticate(h.real.id, undefined, async (staging) =>
      writeFileSync(
        join(staging, 'auth.json'),
        makeCodexAuth('updated@example.test', 'ws-u', 'prov-u')
      )
    )
    expect(h.selection.requireAccount(h.real.id).email).toBe('updated@example.test')
    expect(h.syncAllSpy).toHaveBeenCalled()
  })

  it('propagates bounded identityMismatch and unverified error codes through HostAccountSignInFlows', async () => {
    const flows = new HostAccountSignInFlows(async (_provider, _channel, accountId) => {
      throw new PendingAccountSignInError(
        accountId === 'mismatch' ? 'identityMismatch' : 'unverified',
        'Verification failed.'
      )
    }, 'linux')
    const s1 = flows.start('owner-1', 'claude', 'mismatch')
    expect((await flows.wait('owner-1', s1.flowId, s1.revision)).errorCode).toBe('identityMismatch')
    const s2 = flows.start('owner-1', 'codex', 'unverified')
    expect((await flows.wait('owner-1', s2.flowId, s2.revision)).errorCode).toBe('unverified')
  })
})
