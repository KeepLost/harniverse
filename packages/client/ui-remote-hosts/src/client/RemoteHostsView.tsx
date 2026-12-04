import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { AuthSecrets, ConnectivityResult, InstalledArtifact, KeyFileListing, KeyFilePicker, ListKeyFilesInput, PickKeyFileResult, RemoteHostId, RemoteHostProgressPhase, RemoteHostView, ReverseMapping, SshConfigHost, SshTransport, UpsertHostInput } from '@deepseek-ai/dsh-remote-hosts/types'
import {
  IconChevronDownOutline14, IconCloseOutline16, IconFolderOpenOutline16, IconGlobeOutline14,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-dashboard/client'
import { remoteIssue, resultError } from './issues.ts'
import { KeyFileBrowser } from './KeyFileBrowser.tsx'
import { NS } from './locales.ts'
import css from './remote-hosts.module.css'

interface RemoteHostsActions {
  list: () => Promise<RemoteResult<RemoteHostView[]>>
  upsert: (input: UpsertHostInput) => Promise<RemoteResult<RemoteHostView>>
  verify: (input: { host: string; port?: number; username: string; secrets: AuthSecrets }) => Promise<RemoteResult<ConnectivityResult>>
  keyFilePicker: () => Promise<RemoteResult<KeyFilePicker>>
  pickKeyFile: () => Promise<RemoteResult<PickKeyFileResult>>
  listKeyFiles: (input: ListKeyFilesInput) => Promise<RemoteResult<KeyFileListing>>
  connect: (id: RemoteHostId, secrets?: AuthSecrets) => Promise<RemoteResult<RemoteHostView>>
  openRemote: (id: RemoteHostId) => void | Promise<void>
  disconnect: (id: RemoteHostId) => Promise<RemoteResult<void>>
  remove: (id: RemoteHostId) => Promise<RemoteResult<void>>
  upgrade: (id: RemoteHostId) => Promise<RemoteResult<RemoteHostView>>
  revoke: (id: RemoteHostId) => Promise<RemoteResult<void>>
  installArtifact: (path: string) => Promise<RemoteResult<InstalledArtifact>>
  pickArtifactFile: () => Promise<RemoteResult<PickKeyFileResult>>
  listSshConfigHosts: () => Promise<RemoteResult<SshConfigHost[]>>
}

export type RemoteHostsViewProps =
  PropsRuntime<'dashboard.center.tab'>
  & InjectFace<RemoteHostsActions>
  & PropsLocale<typeof NS>

type Draft = {
  name: string
  host: string
  port: string
  username: string
  platform: 'auto' | 'linux' | 'darwin' | 'win32'
  architecture: 'auto' | 'x64' | 'arm64'
  kind: 'password' | 'key'
  secret: string
  credential: string
  manualPaste: boolean
  keyPath: string
  remember: boolean
  transport: SshTransport
  proxyJump: string
  mappings: ReverseMapping[]
  mappingLocalHost: string
  mappingLocalPort: string
  mappingOrigin: string
}

/** Evidence from the last successful test, invalidated by any edit to what it tested. */
type Tested = ConnectivityResult

const initialDraft: Draft = {
  name: '', host: '', port: '22', username: '', platform: 'auto',
  architecture: 'auto', kind: 'password', secret: '', credential: '', manualPaste: false, keyPath: '',
  remember: true, transport: 'ssh2', proxyJump: '', mappings: [], mappingLocalHost: '127.0.0.1', mappingLocalPort: '3000',
  mappingOrigin: '',
}

/** Fields whose change invalidates a completed connectivity test. */
const testedFields = ['host', 'port', 'username', 'kind', 'secret', 'credential', 'keyPath', 'manualPaste'] as const

function stateLabel(t: RemoteHostsViewProps['t'], state: RemoteHostView['state']): string {
  const key = state === 'offline'
    ? 'stateOffline'
    : state === 'connecting'
      ? 'stateConnecting'
      : state === 'reconnecting' ? 'stateReconnecting' : state === 'deploying'
        ? 'stateDeploying'
        : state === 'connected' ? 'stateConnected' : 'stateError'
  return t(key)
}

const progressLocaleKeys: Record<RemoteHostProgressPhase, Parameters<RemoteHostsViewProps['t']>[0]> = {
  'checking-artifact': 'progressCheckingArtifact',
  uploading: 'progressUploading',
  verifying: 'progressVerifying',
  authorizing: 'progressAuthorizing',
  starting: 'progressStarting',
  forwarding: 'progressForwarding',
  synchronizing: 'progressSynchronizing',
  restarting: 'progressRestarting',
  cleaning: 'progressCleaning',
}

function progressLabel(t: RemoteHostsViewProps['t'], phase: RemoteHostProgressPhase): string {
  return t(progressLocaleKeys[phase])
}

export function RemoteHostsView({
  list, upsert, verify, keyFilePicker, pickKeyFile, listKeyFiles, connect, openRemote, disconnect, remove,
  upgrade, revoke, installArtifact, pickArtifactFile, listSshConfigHosts, t,
}: RemoteHostsViewProps) {
  const [hosts, setHosts] = useState<RemoteHostView[]>([])
  const [draft, setDraft] = useState(initialDraft)
  const [tested, setTested] = useState<Tested | undefined>()
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState<string | undefined>()
  const [pendingConnect, setPendingConnect] = useState<string | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [pickerKind, setPickerKind] = useState<KeyFilePicker['kind'] | undefined>()
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [keyBrowserOpen, setKeyBrowserOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const [artifactPath, setArtifactPath] = useState('')
  const [installed, setInstalled] = useState<InstalledArtifact | undefined>()
  const [sshHosts, setSshHosts] = useState<SshConfigHost[]>([])
  const keyPathInput = useRef<HTMLInputElement>(null)
  const refreshGeneration = useRef(0)

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current
    try {
      const result = await list()
      if (generation !== refreshGeneration.current) return
      if (result.ok) setHosts(result.value)
      else setError(remoteIssue(t, result.error))
    } catch (cause) {
      if (generation === refreshGeneration.current) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    }
  }, [list, t])

  useEffect(() => {
    void refresh()
    return () => { refreshGeneration.current++ }
  }, [refresh])
  const connecting = pendingConnect !== undefined
    || hosts.some(host => host.state === 'connecting' || host.state === 'deploying' || host.state === 'reconnecting')
  useEffect(() => {
    if (!connecting) return
    const timer = setInterval(() => { void refresh() }, 1_000)
    return () => { clearInterval(timer) }
  }, [connecting, refresh])
  useEffect(() => () => { setHosts([]) }, [])
  // The composed interaction decides the affordance; a failed probe or an
  // unresolved one hides it, leaving manual entry.
  useEffect(() => {
    let cancelled = false
    void keyFilePicker().then(
      (result) => { if (!cancelled) setPickerKind(result.ok ? result.value.kind : undefined) },
      () => { if (!cancelled) setPickerKind(undefined) },
    )
    return () => { cancelled = true }
  }, [keyFilePicker])

  /** Run one host action under the shared busy marker. @returns whether it succeeded. */
  const withBusy = async (id: string, task: () => Promise<RemoteResult<unknown>>): Promise<boolean> => {
    setBusy(id)
    setError(undefined)
    try {
      const result = await task()
      if (!result.ok) throw new Error(remoteIssue(t, result.error))
      await refresh()
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setBusy(undefined)
    }
  }

  /** Adopt the address, port, user, route, and key the OpenSSH client resolves for one alias. */
  const adoptSshConfig = (alias: string): void => {
    const entry = sshHosts.find(item => item.alias === alias)
    if (entry === undefined) return
    const keyPath = entry.identityFiles[0]
    setDraft(previous => ({
      ...previous,
      // A typed name survives; an empty one takes the alias.
      name: previous.name === '' ? entry.alias : previous.name,
      host: entry.host, port: String(entry.port), username: entry.username,
      transport: 'openssh', proxyJump: entry.proxyJump ?? '',
      ...(keyPath === undefined ? {} : { kind: 'key' as const, manualPaste: false, keyPath }),
    }))
    setTested(undefined)
  }

  // The operator's client configuration is an optional shortcut: without a readable one the form stays manual.
  const loadSshConfigHosts = async (): Promise<void> => {
    try {
      const result = await listSshConfigHosts()
      if (result.ok) setSshHosts(result.value)
    } catch {
      // The listing is unavailable on this machine; the form stays manual.
    }
  }

  const connectHost = async (id: RemoteHostId): Promise<void> => {
    setPendingConnect(id)
    try {
      await withBusy(id, () => connect(id))
    } finally {
      setPendingConnect(undefined)
    }
  }

  // Async so a synchronous throw inside `openRemote` is reported the same way
  // as a rejected switch; switching machines never leaves this view.
  const openRemoteHost = async (id: RemoteHostId): Promise<void> => {
    try {
      await openRemote(id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const update = <K extends keyof Draft>(key: K, value: Draft[K]): void => {
    setDraft(previous => ({ ...previous, [key]: value }))
    // A test only describes the exact target and credentials it ran with.
    if ((testedFields as readonly string[]).includes(key)) setTested(undefined)
  }

  const secrets = (): AuthSecrets => draft.kind === 'password'
    ? { kind: 'password', password: draft.credential }
    : draft.manualPaste
      ? { kind: 'key', privateKey: draft.secret, ...(draft.credential.length > 0 ? { passphrase: draft.credential } : {}) }
      : { kind: 'key', privateKeyPath: draft.keyPath, ...(draft.credential.length > 0 ? { passphrase: draft.credential } : {}) }

  const openEditor = (): void => {
    setDraft(initialDraft)
    setTested(undefined)
    setOptionsOpen(false)
    setError(undefined)
    setImporting(false)
    setEditing(true)
    void loadSshConfigHosts()
  }

  const closeEditor = (): void => {
    setEditing(false)
    setTested(undefined)
  }

  /**
   * The draft's own problem as operator copy, or nothing when it is worth
   * sending. Test and save would otherwise reach the Host and come back as the
   * generic `INVALID_INPUT`, which names no field.
   * @returns localized copy for the first blocking field, or undefined.
   */
  const draftIssue = (): string | undefined => {
    // The system client runs without a terminal and reads its jump host from one option value.
    if (draft.transport === 'openssh' && draft.kind === 'password') return t('errorOpensshPassword')
    if (draft.transport === 'openssh' && /[\s\\/]/.test(draft.proxyJump)) return t('errorProxyJump')
    if (draft.kind === 'password') return draft.credential === '' ? t('errorPasswordEmpty') : undefined
    if (draft.manualPaste) return draft.secret === '' ? t('errorInlineKeyEmpty') : undefined
    if (draft.keyPath === '') return t('errorKeyPathEmpty')
    // A key path ending in either separator names a directory: the browse
    // flow adopts a directory and expects the operator to complete the name.
    return /[/\\]$/.test(draft.keyPath) ? t('errorKeyPathDirectory') : undefined
  }

  const testConnection = async (): Promise<void> => {
    const issue = draftIssue()
    if (issue !== undefined) {
      setTested(undefined)
      setError(issue)
      return
    }
    setBusy('test')
    setError(undefined)
    try {
      const result = await verify({ host: draft.host, port: Number(draft.port), username: draft.username, secrets: secrets() })
      const issue = resultError(t, result)
      if (issue) throw issue
      /* v8 ignore next -- resultError rejects every non-ok result before this successful-test branch. */
      if (result.ok) setTested(result.value)
    } catch (cause) {
      setTested(undefined)
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(undefined)
    }
  }

  const chooseKeyFile = async (): Promise<void> => {
    setBusy('pick')
    setError(undefined)
    try {
      const result = await pickKeyFile()
      if (!result.ok) {
        setError(remoteIssue(t, result.error))
        return
      }
      // A cancelled chooser leaves the form untouched.
      if (result.value.path !== undefined) {
        const path = result.value.path
        setDraft(previous => ({ ...previous, keyPath: path }))
        setTested(undefined)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(undefined)
    }
  }

  // A confirmed file from the in-app browser becomes the key path as-is.
  const adoptKeyFile = (path: string): void => {
    setKeyBrowserOpen(false)
    setDraft(previous => ({ ...previous, keyPath: path }))
    setTested(undefined)
    keyPathInput.current?.focus()
  }

  const addMapping = (): void => {
    const port = Number(draft.mappingLocalPort)
    if (!draft.mappingOrigin || !Number.isInteger(port) || port < 1 || port > 65535) {
      setError('Enter a valid origin and local port before adding a mapping.')
      return
    }
    setDraft(previous => ({
      ...previous,
      mappings: [...previous.mappings, {
        localHost: previous.mappingLocalHost,
        localPort: port,
        remoteOriginalOrigin: previous.mappingOrigin,
      }],
      mappingOrigin: '',
    }))
  }

  const submit = async (): Promise<void> => {
    // The form only offers save once a test passed, and every tested edit clears it.
    if (tested === undefined) return
    setBusy('new')
    setError(undefined)
    const authentication = draft.kind === 'password' ? { kind: 'password' as const } : { kind: 'key' as const }
    const submitted = secrets()
    const input: UpsertHostInput = {
      name: draft.name, host: draft.host, port: Number(draft.port), username: draft.username,
      // An undecided target follows what the passed test detected.
      fingerprint: tested.fingerprint,
      platform: draft.platform === 'auto' ? tested.platform : draft.platform,
      architecture: draft.architecture === 'auto' ? tested.architecture : draft.architecture,
      authentication, reverseMappings: draft.mappings,
      ...(draft.transport === 'openssh'
        ? { transport: 'openssh' as const, ...(draft.proxyJump === '' ? {} : { proxyJump: draft.proxyJump }) }
        : {}),
      ...(draft.remember ? { secrets: submitted, storeCredentials: true } : {}),
    }
    try {
      const result = await upsert(input)
      const issue = resultError(t, result)
      if (issue) throw issue
      /* v8 ignore next -- resultError rejects every non-ok result before this successful-save branch. */
      if (!draft.remember && result.ok) {
        const connected = await connect(result.value.id, submitted)
        const connectionIssue = resultError(t, connected)
        if (connectionIssue) throw connectionIssue
      }
      closeEditor()
      setDraft(initialDraft)
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(undefined)
    }
  }

  const onDrawerKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // The key browser's own Escape lands here too through the portal; only a
    // free-standing Escape closes the drawer.
    if (event.key !== 'Escape' || busy !== undefined || keyBrowserOpen) return
    event.preventDefault()
    closeEditor()
  }

  const openImport = (): void => {
    setArtifactPath('')
    setError(undefined)
    setEditing(false)
    setImporting(true)
  }

  const chooseArtifactFile = async (): Promise<void> => {
    setBusy('pick')
    setError(undefined)
    try {
      const result = await pickArtifactFile()
      if (!result.ok) {
        setError(remoteIssue(t, result.error))
        return
      }
      // A cancelled chooser leaves the typed path untouched.
      if (result.value.path !== undefined) setArtifactPath(result.value.path)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(undefined)
    }
  }

  // The drawer closes only on success: a refused path stays there for another try.
  const install = async (): Promise<void> => {
    if (artifactPath === '') {
      setError(t('artifactPathEmpty'))
      return
    }
    if (!await withBusy('install', async () => {
      const result = await installArtifact(artifactPath)
      if (result.ok) setInstalled(result.value)
      return result
    })) return
    setImporting(false)
  }

  const displayedHosts = hosts.map(host =>
    pendingConnect === host.id && (host.state === 'offline' || host.state === 'error')
      ? { ...host, state: 'connecting' as const }
      : host,
  )
  const connectedCount = hosts.filter(host => host.state === 'connected').length

  return (
    <section className={css.view} aria-label={t('title')}>
      <header className={css.header}>
        <span className={css.summary}>{t('summary', { count: String(connectedCount) })}</span>
        <span className={css.headerActions}>
          <button type="button" disabled={busy !== undefined} onClick={() => { void refresh() }}>{t('refresh')}</button>
          <button type="button" disabled={busy !== undefined} onClick={openEditor}>{t('add')}</button>
          <button type="button" disabled={busy !== undefined} onClick={openImport}>{t('installArtifact')}</button>
        </span>
      </header>
      <div className={css.body}>
        {error ? <p className={css.alert} role="alert">{error}</p> : null}
        {installed ? (
          <p className={css.note} role="status">{t('artifactInstalled', {
            target: `${installed.platform}-${installed.architecture}`, version: installed.version,
          })}</p>
        ) : null}
        {hosts.length === 0 && !editing ? <p className={css.note}>{t('empty')}</p> : null}
        {hosts.length > 0 ? (
          <ul className={css.cards}>
            {displayedHosts.map(host => (
              <li className={css.card} key={host.id}>
                <div className={css.cardMain}>
                  <IconGlobeOutline14 />
                  <div><strong>{host.name}</strong><span>
                    {host.username}@{host.host}:{String(host.port)} · {host.platform}/{host.architecture}
                  </span></div>
                </div>
                <div className={css.stateBlock}>
                  <span className={css.statePill} data-state={host.state}>{stateLabel(t, host.state)}</span>
                  {host.state === 'deploying' && host.progress ? (
                    <div className={css.progress}>
                      <div className={css.progressLabel}>{progressLabel(t, host.progress.phase)}</div>
                      <progress
                        max={host.progress.total}
                        value={host.progress.phase === 'uploading' ? host.progress.current : undefined}
                        aria-label={progressLabel(t, host.progress.phase)}
                        {...host.progress.phase === 'uploading'
                          ? { 'aria-valuenow': host.progress.current, 'aria-valuemax': host.progress.total }
                          : {}}
                      />
                      {host.progress.phase === 'uploading' ? (
                        <span className={css.progressCount}>{host.progress.current}/{host.progress.total}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className={css.rowActions}>
                  {host.state === 'connected' ? (
                    <>
                      <button type="button" onClick={() => { void openRemoteHost(host.id) }}>{t('openRemote')}</button>
                      {host.updateAvailable ? (
                        <button type="button" disabled={busy !== undefined}
                          onClick={() => { void withBusy(host.id, () => upgrade(host.id)) }}>{t('upgrade')}</button>
                      ) : null}
                    </>
                  ) : null}
                  {host.state === 'connected' || host.state === 'reconnecting'
                    ? <button type="button" disabled={busy === host.id} onClick={() => { void withBusy(host.id, () => disconnect(host.id)) }}>{t('disconnect')}</button>
                    : <button type="button" disabled={busy === host.id || host.state === 'connecting' || host.state === 'deploying'} onClick={() => { void connectHost(host.id) }}>{t('connect')}</button>}
                  <button type="button" disabled={busy === host.id} onClick={() => { void withBusy(host.id, () => revoke(host.id)) }}>{t('revoke')}</button>
                  <button type="button" disabled={busy === host.id} onClick={() => { void withBusy(host.id, () => remove(host.id)) }}>{t('remove')}</button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {editing ? (
          <div className={css.drawer} role="dialog" aria-label={t('addTitle')} onKeyDown={onDrawerKeyDown}>
            <header className={css.drawerHeader}>
              <span className={css.drawerTitle}>{t('addTitle')}</span>
              <button type="button" className={css.drawerClose} aria-label={t('close')} title={t('close')} onClick={closeEditor}><IconCloseOutline16 /></button>
            </header>
            <form className={css.drawerBody} onSubmit={(event) => { event.preventDefault(); void submit() }}>
              <div className={css.formGrid}>
                {sshHosts.length > 0 ? (
                  <label htmlFor="remote-host-ssh-config" className={css.wideField}>{t('sshConfigImport')}
                    <select id="remote-host-ssh-config" value="" onChange={(event) => { adoptSshConfig(event.target.value) }}>
                      <option value="">{t('sshConfigPlaceholder')}</option>
                      {sshHosts.map(entry => (
                        <option key={entry.alias} value={entry.alias}>
                          {entry.alias} · {entry.username}@{entry.host}:{String(entry.port)}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label htmlFor="remote-host-name">{t('name')}<input id="remote-host-name" required value={draft.name} onChange={(event) => { update('name', event.target.value) }} /></label>
                <label htmlFor="remote-host-address">{t('host')}<input id="remote-host-address" required value={draft.host} onChange={(event) => { update('host', event.target.value) }} /></label>
                <label htmlFor="remote-host-port">{t('port')}<input id="remote-host-port" required inputMode="numeric" value={draft.port} onChange={(event) => { update('port', event.target.value) }} /></label>
                <label htmlFor="remote-host-username">{t('username')}<input id="remote-host-username" required value={draft.username} onChange={(event) => { update('username', event.target.value) }} /></label>
                <label htmlFor="remote-host-auth">{t('auth')}<select id="remote-host-auth" value={draft.kind} onChange={(event) => { update('kind', event.target.value as Draft['kind']) }}><option value="password">{t('password')}</option><option value="key">{t('privateKey')}</option></select></label>
                {draft.kind === 'password' ? (
                  <label htmlFor="remote-host-credential" className={css.wideField}>{t('password')}<input id="remote-host-credential" type="password" required autoComplete="new-password" value={draft.credential} onChange={(event) => { update('credential', event.target.value) }} /></label>
                ) : (
                  <div className={css.keySection}>
                    <div className={css.keyFileRow}>
                      <label htmlFor="remote-host-key-path" className={css.keyPathLabel}>{t('keyPath')}</label>
                      <input
                        id="remote-host-key-path"
                        ref={keyPathInput}
                        className={css.keyPathInput}
                        disabled={draft.manualPaste}
                        placeholder={t('keyPathPlaceholder')}
                        value={draft.keyPath}
                        onChange={(event) => { update('keyPath', event.target.value) }}
                      />
                      {pickerKind !== undefined ? (
                        <button
                          type="button"
                          className={css.keyFileButton}
                          disabled={draft.manualPaste || busy !== undefined}
                          onClick={() => { if (pickerKind === 'native') void chooseKeyFile(); else setKeyBrowserOpen(true) }}
                        ><IconFolderOpenOutline16 />{t('chooseKeyFile')}</button>
                      ) : null}
                    </div>
                    <p className={css.keyFileHint}>{t(draft.manualPaste ? 'keyFileHintPaste' : pickerKind === 'native' ? 'keyFileHint' : pickerKind === 'browse' ? 'keyFileHintBrowse' : 'keyFileHintPath')}</p>
                    <label className={css.checkbox}><input type="checkbox" checked={draft.manualPaste} onChange={(event) => { update('manualPaste', event.target.checked) }} />{t('manualPaste')}</label>
                    {draft.manualPaste ? (
                      <label htmlFor="remote-host-key" className={css.wideField}>{t('privateKey')}<textarea id="remote-host-key" required placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" value={draft.secret} onChange={(event) => { update('secret', event.target.value) }} /></label>
                    ) : null}
                    <label htmlFor="remote-host-credential" className={css.wideField}>{t('passphrase')}<input id="remote-host-credential" type="password" autoComplete="new-password" value={draft.credential} onChange={(event) => { update('credential', event.target.value) }} /></label>
                  </div>
                )}
                <label className={css.checkbox}><input type="checkbox" checked={draft.remember} onChange={(event) => { update('remember', event.target.checked) }} />{t('saveCredentials')}</label>
                <div className={css.optionsSection}>
                  <button type="button" className={css.optionsToggle} aria-expanded={optionsOpen} aria-controls="remote-host-options" onClick={() => { setOptionsOpen(previous => !previous) }}>
                    <IconChevronDownOutline14 size={12} className={css.optionsChevron} />
                    {t('optionalSettings')}
                  </button>
                  {optionsOpen ? (
                    <div id="remote-host-options" className={css.optionsBody}>
                      <label htmlFor="remote-host-platform">{t('platform')}<select id="remote-host-platform" value={draft.platform} onChange={(event) => { update('platform', event.target.value as Draft['platform']) }}><option value="auto">{t('decideAtConnect')}</option><option value="linux">Linux</option><option value="darwin">macOS</option><option value="win32">Windows</option></select></label>
                      <label htmlFor="remote-host-architecture">{t('architecture')}<select id="remote-host-architecture" value={draft.architecture} onChange={(event) => { update('architecture', event.target.value as Draft['architecture']) }}><option value="auto">{t('decideAtConnect')}</option><option value="x64">x64</option><option value="arm64">arm64</option></select></label>
                      <label htmlFor="remote-host-transport">{t('transport')}<select id="remote-host-transport" value={draft.transport} onChange={(event) => { update('transport', event.target.value as Draft['transport']) }}><option value="ssh2">{t('transportSsh2')}</option><option value="openssh">{t('transportOpenssh')}</option></select></label>
                      {draft.transport === 'openssh' ? (
                        <>
                          <label htmlFor="remote-host-proxy-jump">{t('proxyJump')}<input id="remote-host-proxy-jump" placeholder={t('proxyJumpPlaceholder')} value={draft.proxyJump} onChange={(event) => { update('proxyJump', event.target.value) }} /></label>
                          <p className={css.optionsHint}>{t('transportHint')}</p>
                        </>
                      ) : null}
                      <p className={css.optionsHint}>{t('optionalHint')}</p>
                    </div>
                  ) : null}
                </div>
                <div className={css.mappingEditor}>
                  <strong>{t('reverseMappings')}</strong>
                  <p className={css.mappingHint}>{t('mappingHint')}</p>
                  <ul className={css.mappingList}>
                    {draft.mappings.map((mapping, index) => <li className={css.mappingRow} key={`${mapping.remoteOriginalOrigin}-${String(index)}`}><span>{mapping.remoteOriginalOrigin} → {mapping.localHost}:{String(mapping.localPort)}</span><button type="button" className={css.mappingRemove} aria-label={t('removeMapping')} title={t('removeMapping')} onClick={() => { setDraft(previous => ({ ...previous, mappings: previous.mappings.filter((_, itemIndex) => itemIndex !== index) })) }}><IconCloseOutline16 /></button></li>)}
                  </ul>
                  <div className={css.mappingFields}>
                    <input aria-label={t('localHost')} value={draft.mappingLocalHost} onChange={(event) => { update('mappingLocalHost', event.target.value) }} />
                    <input aria-label={t('localPort')} inputMode="numeric" value={draft.mappingLocalPort} onChange={(event) => { update('mappingLocalPort', event.target.value) }} />
                    <input aria-label={t('remoteOrigin')} placeholder="https://remote.example" value={draft.mappingOrigin} onChange={(event) => { update('mappingOrigin', event.target.value) }} />
                    <button type="button" onClick={addMapping}>{t('addMapping')}</button>
                  </div>
                </div>
              </div>
              <p className={css.testHint}>{t('testHint')}</p>
              {tested ? <p className={css.tested} role="status">{t('testPassed')} · {tested.platform}/{tested.architecture} · {tested.fingerprint}</p> : null}
              <div className={css.drawerActions}>
                <button type="button" disabled={busy !== undefined} onClick={() => { void testConnection() }}>{t('test')}</button>
                <button type="submit" className={css.primary} disabled={tested === undefined || busy !== undefined}>{t('save')}</button>
                <button type="button" disabled={busy !== undefined} onClick={closeEditor}>{t('cancel')}</button>
              </div>
            </form>
            <KeyFileBrowser open={keyBrowserOpen} t={t}
              list={path => listKeyFiles(path === undefined ? {} : { path })}
              onPick={adoptKeyFile} onClose={() => { setKeyBrowserOpen(false) }} />
          </div>
        ) : null}
        {importing ? (
          <div className={css.drawer} role="dialog" aria-label={t('installTitle')}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || busy !== undefined) return
              event.preventDefault()
              setImporting(false)
            }}>
            <header className={css.drawerHeader}>
              <span className={css.drawerTitle}>{t('installTitle')}</span>
              <button type="button" className={css.drawerClose} aria-label={t('close')} title={t('close')} onClick={() => { setImporting(false) }}><IconCloseOutline16 /></button>
            </header>
            <form className={css.drawerBody} onSubmit={(event) => { event.preventDefault(); void install() }}>
              <div className={css.formGrid}>
                <label htmlFor="remote-artifact-path" className={css.wideField}>{t('artifactPath')}
                  <input id="remote-artifact-path" required value={artifactPath} onChange={(event) => { setArtifactPath(event.target.value) }} />
                </label>
                {pickerKind === 'native' ? (
                  <button type="button" className={css.keyFileButton} disabled={busy !== undefined} onClick={() => { void chooseArtifactFile() }}>
                    <IconFolderOpenOutline16 />{t('artifactChoose')}
                  </button>
                ) : null}
                <p className={css.optionsHint}>{t('artifactHint')}</p>
              </div>
              <div className={css.drawerActions}>
                <button type="submit" className={css.primary} disabled={busy !== undefined}>{t('installArtifact')}</button>
                <button type="button" disabled={busy !== undefined} onClick={() => { setImporting(false) }}>{t('cancel')}</button>
              </div>
            </form>
          </div>
        ) : null}
      </div>
    </section>
  )
}
