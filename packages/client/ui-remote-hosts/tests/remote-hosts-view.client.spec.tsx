// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectivityResult, InstalledArtifact, RemoteHostId, RemoteHostProgress, RemoteHostView, SshConfigHost } from '@deepseek-ai/dsh-remote-hosts/types'
import { RemoteHostsView, type RemoteHostsViewProps } from '../src/client/RemoteHostsView.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t = makeTranslate(zh)
const hostId = '11111111-1111-4111-8111-111111111111' as RemoteHostId

function host(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: hostId,
    name: 'Build host', host: 'build.example.test', port: 22, username: 'runner',
    fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    platform: 'linux', architecture: 'x64', authentication: { kind: 'password' }, reverseMappings: [],
    state: 'offline',
    ...overrides,
  }
}

export function evidence(overrides: Partial<ConnectivityResult> = {}): ConnectivityResult {
  return { fingerprint: host().fingerprint, platform: 'linux', architecture: 'x64', ...overrides }
}



type Face = {
  list: () => Promise<RemoteResult<RemoteHostView[]>>
  upsert: RemoteHostsViewProps['upsert']
  verify: RemoteHostsViewProps['verify']
  keyFilePicker: RemoteHostsViewProps['keyFilePicker']
  pickKeyFile: RemoteHostsViewProps['pickKeyFile']
  listKeyFiles: RemoteHostsViewProps['listKeyFiles']
  connect: RemoteHostsViewProps['connect']
  openRemote: RemoteHostsViewProps['openRemote']
  disconnect: RemoteHostsViewProps['disconnect']
  remove: RemoteHostsViewProps['remove']
  upgrade: RemoteHostsViewProps['upgrade']
  revoke: RemoteHostsViewProps['revoke']
  installArtifact: RemoteHostsViewProps['installArtifact']
  pickArtifactFile: RemoteHostsViewProps['pickArtifactFile']
  listSshConfigHosts: RemoteHostsViewProps['listSshConfigHosts']
}

function mount(overrides: Partial<Face> = {}, initialHosts: RemoteHostView[] = []) {
  const face: Face = {
    list: vi.fn(async () => ({ ok: true as const, value: initialHosts })),
    upsert: vi.fn(async () => ({ ok: true as const, value: host() })),
    verify: vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const, value: evidence() })),
    keyFilePicker: vi.fn<RemoteHostsViewProps['keyFilePicker']>(async () => ({ ok: true as const, value: { kind: 'native' as const } })),
    pickKeyFile: vi.fn<RemoteHostsViewProps['pickKeyFile']>(async () => ({ ok: true as const, value: {} })),
    listKeyFiles: vi.fn<RemoteHostsViewProps['listKeyFiles']>(async () => ({ ok: true as const, value: {
      path: '/home/me/.ssh', parent: '/home/me', entries: [], truncated: false,
    } })),
    connect: vi.fn(async () => ({ ok: true as const, value: host({ state: 'connected' }) })),
    openRemote: vi.fn(),
    disconnect: vi.fn(async () => ({ ok: true as const, value: undefined })),
    remove: vi.fn(async () => ({ ok: true as const, value: undefined })),
    upgrade: vi.fn(async () => ({ ok: true as const, value: host({ state: 'connected' }) })),
    revoke: vi.fn(async () => ({ ok: true as const, value: undefined })),
    installArtifact: vi.fn<RemoteHostsViewProps['installArtifact']>(async () => ({ ok: true as const,
      value: { platform: 'linux', architecture: 'x64', version: '1.2.3', digest: 'a'.repeat(64) } })),
    pickArtifactFile: vi.fn(async () => ({ ok: true as const, value: {} })),
    listSshConfigHosts: vi.fn(async () => ({ ok: true as const, value: [] })),
    ...overrides,
  }
  const props = {
    ...face,
    t,
  } as unknown as RemoteHostsViewProps
  const view = render(<RemoteHostsView {...props} />)
  return { face, props, view }
}

/** Fill the target and credential fields every save path requires. */
function completeDraft(target: string): void {
  fireEvent.change(screen.getByLabelText(zh.name), { target: { value: 'New host' } })
  fireEvent.change(screen.getByLabelText(zh.host), { target: { value: target } })
  fireEvent.change(screen.getByLabelText(zh.username), { target: { value: 'runner' } })
  fireEvent.change(screen.getByLabelText(zh.password), { target: { value: 'secret' } })
}

function saveButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: zh.save }) as HTMLButtonElement
}

/** The pick button stays disabled until the interaction probe lands; wait for the enabled native default. */
async function enabledKeyFileButton(): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const button = screen.getByRole<HTMLButtonElement>('button', { name: zh.chooseKeyFile })
    expect(button.disabled).toBe(false)
    return button
  })
}

describe('RemoteHostsView', () => {
  it('requires a connectivity test before saving and records the tested evidence', async () => {
    const list = vi.fn(async () => ({ ok: true as const, value: [] }))
    const upsert = vi.fn(async (input: Parameters<RemoteHostsViewProps['upsert']>[0]) => ({ ok: true as const, value: host({
      name: input.name, host: input.host, username: input.username,
    }) }))
    const connect = vi.fn(async () => ({ ok: true as const, value: host({ state: 'connected' }) }))
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const,
      value: evidence({ platform: 'darwin', architecture: 'arm64' }) }))
    mount({ list, upsert, connect, verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('key.example.test')

    // A draft that has never been tested cannot be saved, and no field asks for a fingerprint.
    expect(saveButton().disabled).toBe(true)
    expect(document.body.textContent).not.toContain(evidence().fingerprint)

    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(verify).toHaveBeenCalledTimes(1) })
    expect(verify.mock.calls[0]?.[0]).toEqual({ host: 'key.example.test', port: 22, username: 'runner',
      secrets: { kind: 'password', password: 'secret' } })

    // An undecided target follows what the test detected; the status line names it.
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    expect(screen.getByRole('status').textContent).toContain('darwin/arm64')
    expect(screen.getByRole('status').textContent).toContain(evidence().fingerprint)

    fireEvent.click(screen.getByLabelText(zh.saveCredentials))
    fireEvent.click(saveButton())
    await waitFor(() => { expect(upsert).toHaveBeenCalledTimes(1) })
    const saved = upsert.mock.calls[0]?.[0]
    expect(saved?.fingerprint).toBe(evidence().fingerprint)
    expect(saved?.platform).toBe('darwin')
    expect(saved?.architecture).toBe('arm64')
    expect(saved?.secrets).toBeUndefined()
    expect(connect).toHaveBeenCalledWith(hostId, { kind: 'password', password: 'secret' })
  })

  it('invalidates a completed test whenever the tested target or credentials change', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })

    // Each edit invalidates the evidence the save would otherwise reuse.
    for (const edit of [
      () => { fireEvent.change(screen.getByLabelText(zh.host), { target: { value: 'other.example.test' } }) },
      () => { fireEvent.change(screen.getByLabelText(zh.port), { target: { value: '2222' } }) },
      () => { fireEvent.change(screen.getByLabelText(zh.username), { target: { value: 'other' } }) },
      () => { fireEvent.change(screen.getByLabelText(zh.password), { target: { value: 'other-secret' } }) },
    ]) {
      edit()
      await waitFor(() => { expect(saveButton().disabled).toBe(true) })
      expect(screen.queryByRole('status')).toBeNull()
    }

    // Platform overrides are deployment choices, not part of what was tested.
    fireEvent.click(screen.getByRole('button', { name: zh.optionalSettings }))
    fireEvent.change(screen.getByLabelText(zh.platform), { target: { value: 'win32' } })
    expect(saveButton().disabled).toBe(true)
  })

  it('keeps a failed connectivity test from enabling save and reports its reason', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: false as const,
      error: { code: 'verify', message: 'verify rejected', details: {} } }))
    const upsert = vi.fn(async () => { throw 'plain rejection' })
    mount({ verify, upsert })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.change(screen.getByLabelText(zh.remoteOrigin), { target: { value: 'http://model.example.test' } })
    fireEvent.change(screen.getByLabelText(zh.localPort), { target: { value: '65536' } })
    fireEvent.click(screen.getByRole('button', { name: zh.addMapping }))
    expect(screen.getByRole('alert').textContent).toContain('valid origin and local port')

    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('verify rejected') })
    expect(saveButton().disabled).toBe(true)

    // A successful retry clears the failure and opens the save path.
    verify.mockResolvedValueOnce({ ok: true as const, value: evidence() })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
  })

  it('drops a stale test when a later test fails', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>()
      .mockResolvedValueOnce({ ok: true as const, value: evidence() })
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'verify', message: 'verify rejected', details: {} } })
    mount({ verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })

    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('verify rejected') })
    expect(saveButton().disabled).toBe(true)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('clears a stale test when the draft is reopened', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })

    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    expect(saveButton().disabled).toBe(true)
  })

  it('tests a private key with its passphrase and submits it without one', async () => {
    const upsert = vi.fn(async (input: Parameters<RemoteHostsViewProps['upsert']>[0]) => ({ ok: true as const, value: host(input) }))
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const, value: evidence() }))
    mount({ upsert, verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.name), { target: { value: 'Key host' } })
    fireEvent.change(screen.getByLabelText(zh.host), { target: { value: 'key.example.test' } })
    fireEvent.change(screen.getByLabelText(zh.username), { target: { value: 'runner' } })
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    // Pasting is opt-in: until then only the host path input and the picker serve the key.
    expect(screen.queryByLabelText(zh.privateKey)).toBeNull()
    await enabledKeyFileButton()
    fireEvent.click(screen.getByLabelText(zh.manualPaste))
    expect(screen.getByLabelText(zh.privateKey)).toHaveProperty('disabled', false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.chooseKeyFile }).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(zh.privateKey), { target: { value: 'PRIVATE KEY' } })
    fireEvent.change(screen.getByLabelText(zh.passphrase), { target: { value: 'phrase' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(verify).toHaveBeenCalledTimes(1) })
    expect(verify.mock.calls[0]?.[0].secrets).toEqual({ kind: 'key', privateKey: 'PRIVATE KEY', passphrase: 'phrase' })

    // Dropping the passphrase invalidates the test; the retest carries no passphrase.
    fireEvent.change(screen.getByLabelText(zh.passphrase), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(verify).toHaveBeenCalledTimes(2) })
    expect(verify.mock.calls[1]?.[0].secrets).toEqual({ kind: 'key', privateKey: 'PRIVATE KEY' })

    fireEvent.click(screen.getByRole('button', { name: zh.save }))
    await waitFor(() => { expect(upsert).toHaveBeenCalledTimes(1) })
    expect(upsert.mock.calls[0]?.[0].secrets).toEqual({ kind: 'key', privateKey: 'PRIVATE KEY' })
  })

  it('records a valid reverse mapping and removes it again', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('mapping.example.test')
    fireEvent.change(screen.getByLabelText(zh.localHost), { target: { value: '127.0.0.2' } })
    fireEvent.change(screen.getByLabelText(zh.localPort), { target: { value: '7000' } })
    fireEvent.change(screen.getByLabelText(zh.remoteOrigin), { target: { value: 'http://model.example.test:9000' } })
    fireEvent.click(screen.getByRole('button', { name: zh.addMapping }))
    expect(screen.getByText(/model\.example\.test:9000/)).toBeTruthy()
    expect(screen.getByText(/127\.0\.0\.2:7000/)).toBeTruthy()
    // A successful add clears the origin field for the next mapping.
    expect(screen.getByLabelText(zh.remoteOrigin)).toHaveProperty('value', '')

    fireEvent.click(screen.getByRole('button', { name: zh.removeMapping }))
    expect(screen.queryByText(/model\.example\.test/)).toBeNull()
  })

  it('keeps an architecture override through a later connectivity test', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const, value: evidence() }))
    const upsert = vi.fn(async (input: Parameters<RemoteHostsViewProps['upsert']>[0]) => ({ ok: true as const, value: host(input) }))
    mount({ verify, upsert })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('arm.example.test')
    // The optional section hides the target overrides until opened.
    expect(screen.queryByLabelText(zh.architecture)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.optionalSettings }))
    expect(screen.getByLabelText<HTMLSelectElement>(zh.architecture).value).toBe('auto')
    fireEvent.change(screen.getByLabelText(zh.architecture), { target: { value: 'arm64' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(saveButton())
    await waitFor(() => { expect(upsert).toHaveBeenCalledTimes(1) })
    // The operator's architecture choice survives; the platform follows the test's own detection.
    expect(upsert.mock.calls[0]?.[0].architecture).toBe('arm64')
    expect(upsert.mock.calls[0]?.[0].platform).toBe('linux')
  })

  it('surfaces a non-Error save rejection', async () => {
    const upsert = vi.fn(async () => { throw 'plain save failure' })
    mount({ upsert })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(saveButton())
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('plain save failure') })
  })

  it('submits the recorded reverse mappings with the tested host', async () => {
    const upsert = vi.fn(async (input: Parameters<RemoteHostsViewProps['upsert']>[0]) => ({ ok: true as const, value: host({
      name: input.name, host: input.host, username: input.username,
    }) }))
    mount({ upsert })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('mapping.example.test')
    fireEvent.change(screen.getByLabelText(zh.remoteOrigin), { target: { value: 'http://model.example.test:9000' } })
    fireEvent.click(screen.getByRole('button', { name: zh.addMapping }))
    fireEvent.click(screen.getByRole('button', { name: zh.optionalSettings }))
    fireEvent.change(screen.getByLabelText(zh.platform), { target: { value: 'win32' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(saveButton())
    await waitFor(() => { expect(upsert).toHaveBeenCalledTimes(1) })
    // A platform override survives the test's detected evidence.
    expect(upsert.mock.calls[0]?.[0].platform).toBe('win32')
    expect(upsert.mock.calls[0]?.[0].reverseMappings).toEqual([
      { localHost: '127.0.0.1', localPort: 3000, remoteOriginalOrigin: 'http://model.example.test:9000' },
    ])
  })

  it('surfaces a non-Error connectivity-test rejection', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => { throw 'plain verify failure' })
    mount({ verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('plain verify failure') })
  })

  it('ignores a submit that arrives without recorded test evidence', async () => {
    const upsert = vi.fn(async () => ({ ok: true as const, value: host() }))
    const { view } = mount({ upsert })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    // The save control is disabled, but a form submit event can still reach the handler.
    fireEvent.submit(view.container.querySelector('form')!)
    await waitFor(() => { expect(upsert).not.toHaveBeenCalled() })
  })

  it('renders refresh failures and performs disconnect/remove actions', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: [host({ state: 'connected' })] })
      .mockResolvedValue({ ok: false as const, error: { code: 'offline', message: 'list unavailable', details: {} } })
    const disconnect = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const remove = vi.fn(async () => ({ ok: true as const, value: undefined }))
    mount({ list, disconnect, remove }, [host({ state: 'connected' })])
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.disconnect })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('list unavailable') })
    fireEvent.click(screen.getByRole('button', { name: zh.disconnect }))
    await waitFor(() => { expect(disconnect).toHaveBeenCalledWith(hostId) })
    fireEvent.click(screen.getByRole('button', { name: zh.remove }))
    await waitFor(() => { expect(remove).toHaveBeenCalledWith(hostId) })
  })

  it('uses a fallback for malformed failure messages and non-Error action rejections', async () => {
    const connect = vi.fn(async () => ({ ok: false as const, error: { code: 'bad', message: 42, details: {} } } as never))
    mount({ connect }, [host()])
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.connect })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.connect }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain(zh.actionFailed) })
    connect.mockRejectedValueOnce('plain failure')
    fireEvent.click(screen.getByRole('button', { name: zh.connect }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('plain failure') })
  })

  it('surfaces remote submit failures from both save and initial ephemeral connect', async () => {
    const upsert = vi.fn(async () => ({ ok: false as const, error: { code: 'denied', message: 'save denied', details: {} } }))
    mount({ upsert })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(saveButton())
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('save denied') })
  })

  it('keeps an ephemeral host draft open when its first connection fails', async () => {
    const upsert = vi.fn(async () => ({ ok: true as const, value: host() }))
    const connect = vi.fn(async () => ({ ok: false as const, error: { code: 'offline', message: 'connect denied', details: {} } }))
    mount({ upsert, connect })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(screen.getByLabelText(zh.saveCredentials))
    fireEvent.click(saveButton())
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('connect denied') })
    expect(screen.getByLabelText(zh.name)).toBeTruthy()
  })

  it('closes the editor drawer with the Escape key', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    expect(screen.getByLabelText(zh.name)).toBeTruthy()
    // Other keys leave the drawer open; only Escape closes it.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' })
    expect(screen.getByLabelText(zh.name)).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByLabelText(zh.name)).toBeNull()
  })

  it('cancels a new host draft without persisting it', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
    expect(screen.queryByLabelText(zh.name)).toBeNull()
  })

  it.each([
    ['connecting', zh.stateConnecting],
    ['deploying', zh.stateDeploying],
    ['error', zh.stateError],
  ] as const)('labels the %s lifecycle state and refreshes while it is pending', async (state, label) => {
    const callbacks: TimerHandler[] = []
    const originalInterval = globalThis.setInterval
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((handler, timeout) => {
      if (timeout === 1_000) callbacks.push(handler)
      return originalInterval(handler, timeout)
    })
    const { face, view } = mount({}, [host({ state })])
    await waitFor(() => { expect(screen.getByText(label)).toBeTruthy() })
    if (state === 'connecting' || state === 'deploying') {
      expect(callbacks).toHaveLength(1)
      const refresh = callbacks[0]
      if (typeof refresh === 'function') (refresh as () => void)()
      await waitFor(() => { expect(face.list).toHaveBeenCalledTimes(2) })
    }
    view.unmount()
    interval.mockRestore()
  })

  it('shows connection feedback immediately and renders deployment progress from the next poll', async () => {
    const callbacks: TimerHandler[] = []
    const originalInterval = globalThis.setInterval
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((handler, timeout) => {
      if (timeout === 1_000) callbacks.push(handler)
      return originalInterval(handler, timeout)
    })
    let releaseConnect!: (result: RemoteResult<RemoteHostView>) => void
    const progress: RemoteHostProgress = { phase: 'uploading', current: 1, total: 2 }
    const list = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: [host()] })
      .mockResolvedValueOnce({ ok: true as const, value: [host({ state: 'deploying', progress })] })
    const connect = vi.fn(() => new Promise<RemoteResult<RemoteHostView>>((resolve) => { releaseConnect = resolve }))
    try {
      mount({ list, connect }, [host()])
      await waitFor(() => { expect(screen.getByRole('button', { name: zh.connect })).toBeTruthy() })

      fireEvent.click(screen.getByRole('button', { name: zh.connect }))
      expect(screen.getByText(zh.stateConnecting)).toBeTruthy()
      expect(screen.queryByRole('progressbar')).toBeNull()
      expect(screen.getByRole('button', { name: zh.connect }).hasAttribute('disabled')).toBe(true)

      const refresh = callbacks[0]
      expect(refresh).toBeDefined()
      if (typeof refresh === 'function') (refresh as () => void)()
      await waitFor(() => { expect(screen.getByRole('progressbar')).toBeTruthy() })
      expect(screen.getByText(zh.progressUploading)).toBeTruthy()
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1')
      expect(screen.getByRole('progressbar').getAttribute('aria-valuemax')).toBe('2')

      releaseConnect({ ok: true, value: host({ state: 'connected' }) })
    } finally {
      interval.mockRestore()
    }
  })

  it('renders indeterminate progress for non-upload deployment phases', async () => {
    const progress: RemoteHostProgress = { phase: 'verifying', current: 0, total: 2 }
    mount({}, [host({ state: 'deploying', progress })])
    await waitFor(() => { expect(screen.getByRole('progressbar')).toBeTruthy() })
    expect(screen.getByText(zh.progressVerifying)).toBeTruthy()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuemax')).toBeNull()
    expect(screen.queryByText('0/2')).toBeNull()
  })

  it.each([
    ['an Error', new Error('switch rejected')],
    ['a non-Error', 'switch blew up'],
  ] as const)('reports openRemote switch failures from %s without leaving the page', async (_kind, rejection) => {
    const openRemote = vi.fn().mockRejectedValue(rejection)
    mount({ openRemote }, [host({ state: 'connected' })])
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.openRemote })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.openRemote }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('switch') })
    // The roster and the opener stay on the page; only the failure is reported.
    expect(screen.getByRole('button', { name: zh.openRemote })).toBeTruthy()
  })

  it.each([
    ['an Error', new Error('roster fetch crashed')],
    ['a non-Error', 'roster blew up'],
  ] as const)('surfaces roster refresh rejections from %s', async (_kind, rejection) => {
    const list = vi.fn().mockRejectedValue(rejection)
    mount({ list }, [])
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('roster') })
  })

  it('ignores a roster rejection that settles after a newer refresh has taken over', async () => {
    const callbacks: TimerHandler[] = []
    const originalInterval = globalThis.setInterval
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((handler, timeout) => {
      if (timeout === 1_000) callbacks.push(handler)
      return originalInterval(handler, timeout)
    })
    const stale = Promise.withResolvers<never>()
    const list = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: [host({ state: 'connecting' })] })
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValue({ ok: true as const, value: [host()] })
    try {
      mount({ list }, [])
      await waitFor(() => { expect(screen.getByText(zh.stateConnecting)).toBeTruthy() })
      const refresh = callbacks[0]
      expect(refresh).toBeDefined()
      if (typeof refresh !== 'function') return
      ;(refresh as () => void)()
      ;(refresh as () => void)()
      await waitFor(() => { expect(screen.getByRole('button', { name: zh.connect })).toBeTruthy() })
      stale.reject(new Error('stale roster crash'))
      await waitFor(() => { expect(list.mock.calls.length).toBeGreaterThanOrEqual(3) })
      // The stale rejection never reaches the alert surface.
      await waitFor(() => { expect(screen.getByRole('button', { name: zh.connect })).toBeTruthy() })
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      interval.mockRestore()
    }
  })

  it('renders failed Remote results instead of refreshing as if the action succeeded', async () => {
    const connect = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'denied', message: 'permission denied', details: {} },
    }))
    mount({ connect }, [host()])

    await waitFor(() => { expect(screen.getByRole('button', { name: zh.connect })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.connect }))

    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('permission denied') })
  })

  it('offers the remote workspace opener only after the SSH session is connected', async () => {
    const openRemote = vi.fn()
    mount({ openRemote }, [host({ state: 'connected' })])
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.openRemote })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.openRemote }))
    expect(openRemote).toHaveBeenCalledWith(hostId)
  })


  it('adopts the picked host path from the native chooser and invalidates a completed test', async () => {
    let releasePick: (() => void) | undefined
    const pickKeyFile = vi.fn<RemoteHostsViewProps['pickKeyFile']>(async () => {
      await new Promise<void>((resolve) => { releasePick = resolve })
      return { ok: true as const, value: { path: '/home/me/.ssh/id_ed25519' } }
    })
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const, value: evidence() }))
    mount({ pickKeyFile, verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.host), { target: { value: 'key.example.test' } })
    fireEvent.change(screen.getByLabelText(zh.username), { target: { value: 'runner' } })
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    fireEvent.change(screen.getByLabelText(zh.keyPath), { target: { value: '/home/me/.ssh/id_ed25519' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })

    fireEvent.click(await enabledKeyFileButton())
    await waitFor(() => { expect(pickKeyFile).toHaveBeenCalledTimes(1) })
    // While the chooser is open every drawer action — including Escape — stays locked.
    expect(saveButton().disabled).toBe(true)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.getByLabelText(zh.name)).toBeTruthy()
    releasePick?.()
    // The picked path becomes the tested secret's source: the host reads the file itself.
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>(zh.keyPath).value).toBe('/home/me/.ssh/id_ed25519') })
    expect(saveButton().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(verify.mock.calls.at(-1)?.[0].secrets).toEqual({ kind: 'key', privateKeyPath: '/home/me/.ssh/id_ed25519' }) })
  })

  it('leaves the draft untouched when the file chooser is dismissed', async () => {
    const pickKeyFile = vi.fn<RemoteHostsViewProps['pickKeyFile']>(async () => ({ ok: true as const, value: {} }))
    mount({ pickKeyFile })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    fireEvent.click(await enabledKeyFileButton())
    await waitFor(() => { expect(pickKeyFile).toHaveBeenCalledTimes(1) })
    expect(screen.getByLabelText<HTMLInputElement>(zh.keyPath).value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('surfaces chooser failures without touching the draft', async () => {
    const pickKeyFile = vi.fn<RemoteHostsViewProps['pickKeyFile']>(async () => ({ ok: false as const,
      error: { code: 'picker', message: 'picker unavailable', details: {} } }))
    mount({ pickKeyFile })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    fireEvent.click(await enabledKeyFileButton())
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('picker unavailable') })
    expect(screen.getByLabelText<HTMLInputElement>(zh.keyPath).value).toBe('')

    pickKeyFile.mockRejectedValueOnce(new Error('chooser transport died'))
    fireEvent.click(await enabledKeyFileButton())
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('chooser transport died') })
    pickKeyFile.mockRejectedValueOnce('plain pick failure')
    fireEvent.click(await enabledKeyFileButton())
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('plain pick failure') })
  })

  it('browses host files for the key when the composition serves browse', async () => {
    const pickKeyFile = vi.fn()
    const keyFilePicker = vi.fn<RemoteHostsViewProps['keyFilePicker']>(async () => ({ ok: true as const, value: { kind: 'browse' as const } }))
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const, value: evidence() }))
    const listKeyFiles = vi.fn<RemoteHostsViewProps['listKeyFiles']>(async (input?: { path?: string }) => {
      if (input?.path === undefined || input?.path === '/home/me/.ssh') return { ok: true as const, value: {
        path: '/home/me/.ssh', parent: '/home/me',
        entries: [
          { name: '.ssh-config', path: '/home/me/.ssh/.ssh-config', kind: 'file' },
          { name: 'id_ed25519', path: '/home/me/.ssh/id_ed25519', kind: 'file' },
          { name: 'subdir', path: '/home/me/.ssh/subdir', kind: 'directory' },
        ], truncated: false,
      } }
      if (input?.path === '/home/me/.ssh/subdir') return { ok: true as const, value: {
        path: '/home/me/.ssh/subdir', parent: '/home/me/.ssh',
        entries: [{ name: 'nested-key', path: '/home/me/.ssh/subdir/nested-key', kind: 'file' }], truncated: false,
      } }
      if (input?.path === '/home/me') return { ok: true as const, value: {
        path: '/home/me', parent: '/home', entries: [], truncated: false,
      } }
      return { ok: false as const, error: { code: 'remote-host-failed', message: 'remote-hosts: KEY_DIRECTORY_UNREADABLE', details: { reason: 'KEY_DIRECTORY_UNREADABLE' } } }
    })
    mount({ keyFilePicker, pickKeyFile, verify, listKeyFiles })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    await waitFor(() => { expect(screen.getByText(zh.keyFileHintBrowse)).toBeTruthy() })
    const button = await enabledKeyFileButton()
    fireEvent.click(button)
    // The browse composition drives the in-app file browser, never the host chooser RPC.
    expect(pickKeyFile).not.toHaveBeenCalled()
    await waitFor(() => { expect(listKeyFiles).toHaveBeenCalledWith({}) })
    await waitFor(() => { expect(screen.getByRole('dialog', { name: zh.keyBrowserTitle })).toBeTruthy() })

    // Directories enter; the entered level lists; the up row returns.
    fireEvent.click(screen.getByRole('button', { name: 'subdir' }))
    await waitFor(() => { expect(listKeyFiles).toHaveBeenLastCalledWith({ path: '/home/me/.ssh/subdir' }) })
    await waitFor(() => { expect(screen.getByRole('button', { name: 'nested-key' })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.keyBrowserUp }))
    await waitFor(() => { expect(listKeyFiles).toHaveBeenLastCalledWith({ path: '/home/me/.ssh' }) })

    // A picked file becomes the key path as-is and invalidates the tested state.
    fireEvent.click(screen.getByRole('button', { name: 'id_ed25519' }))
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: zh.keyBrowserTitle })).toBeNull() })
    expect(screen.getByLabelText<HTMLInputElement>(zh.keyPath).value).toBe('/home/me/.ssh/id_ed25519')
    expect(screen.getByLabelText<HTMLInputElement>(zh.keyPath)).toBe(document.activeElement)
    fireEvent.change(screen.getByLabelText(zh.host), { target: { value: 'key.example.test' } })
    fireEvent.change(screen.getByLabelText(zh.username), { target: { value: 'runner' } })
    fireEvent.change(screen.getByLabelText(zh.passphrase), { target: { value: 'phrase' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(verify.mock.calls.at(-1)?.[0].secrets).toEqual({ kind: 'key', privateKeyPath: '/home/me/.ssh/id_ed25519', passphrase: 'phrase' }) })

    // An unreadable level surfaces localized copy inside the dialog; dismissing keeps the draft.
    fireEvent.click(button)
    await waitFor(() => { expect(screen.getByRole('dialog', { name: zh.keyBrowserTitle })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.keyBrowserUp }))
    await waitFor(() => { expect(listKeyFiles).toHaveBeenLastCalledWith({ path: '/home/me' }) })
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.keyBrowserUp })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.keyBrowserUp }))
    await waitFor(() => { expect(listKeyFiles).toHaveBeenLastCalledWith({ path: '/home' }) })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorKeyDirectoryUnreadable) })
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.keyBrowserTitle })).getByRole('button', { name: zh.keyBrowserCancel }))
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: zh.keyBrowserTitle })).toBeNull() })
    expect(screen.getByLabelText<HTMLInputElement>(zh.keyPath).value).toBe('/home/me/.ssh/id_ed25519')
  })

  it('localizes connect-time artifact and credential reasons for the saved host', async () => {
    const reason = (why: string) => ({ ok: false as const,
      error: { code: 'remote-host-failed', message: `remote-hosts: ${why}`, details: { reason: why } } })
    const connect = vi.fn<RemoteHostsViewProps['connect']>()
      .mockResolvedValueOnce(reason('ARTIFACT_NOT_FOUND'))
      .mockResolvedValueOnce(reason('CREDENTIAL_REQUIRED'))
      .mockResolvedValueOnce(reason('INVALID_ARTIFACT'))
      .mockResolvedValueOnce(reason('ARTIFACT_HASH_MISMATCH'))
      .mockResolvedValueOnce(reason('CONNECT_FAILED'))
    mount({ connect }, [host()])
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.connect })).toBeTruthy() })
    const ladder = [zh.errorArtifactNotFound, zh.errorCredentialRequired,
      zh.errorArtifactInvalid, zh.errorArtifactInvalid, zh.errorConnectFailed]
    for (const copy of ladder) {
      fireEvent.click(screen.getByRole('button', { name: zh.connect }))
      await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(copy) })
    }
  })

  it('treats a probe that reports failure as no picking interaction', async () => {
    const keyFilePicker = vi.fn<RemoteHostsViewProps['keyFilePicker']>(async () => ({ ok: false as const, error: { code: 'internal', message: 'probe failed', details: {} } }))
    mount({ keyFilePicker })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    await waitFor(() => { expect(screen.getByText(zh.keyFileHintPath)).toBeTruthy() })
    expect(screen.queryByRole('button', { name: zh.chooseKeyFile })).toBeNull()
  })

  it('drops interaction-probe settlements that land after the view departs', async () => {
    let releaseResolve!: (value: { ok: true; value: { kind: 'native' } }) => void
    let releaseReject!: (reason: Error) => void
    const keyFilePicker = vi.fn<RemoteHostsViewProps['keyFilePicker']>()
      .mockImplementationOnce(() => new Promise((resolve) => { releaseResolve = resolve }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { releaseReject = reject }))
    const first = mount({ keyFilePicker })
    first.view.unmount()
    releaseResolve({ ok: true as const, value: { kind: 'native' as const } })
    await Promise.resolve()
    cleanup()
    const second = mount({ keyFilePicker })
    second.view.unmount()
    releaseReject(new Error('late probe failure'))
    await Promise.resolve()
  })

  it('hides the pick affordance when the probe fails or reports failure', async () => {
    const pickKeyFile = vi.fn()
    const keyFilePicker = vi.fn<RemoteHostsViewProps['keyFilePicker']>()
      .mockRejectedValueOnce(new Error('probe crashed'))
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'internal', message: 'probe failed', details: {} } })
    mount({ keyFilePicker, pickKeyFile })
    for (const expectedHint of [zh.keyFileHintPath, zh.keyFileHintPath]) {
      fireEvent.click(screen.getByRole('button', { name: zh.add }))
      fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
      await waitFor(() => { expect(screen.getByText(expectedHint)).toBeTruthy() })
      expect(screen.queryByRole('button', { name: zh.chooseKeyFile })).toBeNull()
      // Manual path entry and pasted content keep working without any interaction.
      fireEvent.change(screen.getByLabelText(zh.keyPath), { target: { value: '/home/me/.ssh/id_ed25519' } })
      fireEvent.click(screen.getByLabelText(zh.manualPaste))
      fireEvent.change(screen.getByLabelText(zh.privateKey), { target: { value: 'PASTED' } })
      fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
    }
  })

  it('maps the carrier remote-host-failed reasons to operator copy instead of wire messages', async () => {
    const failures = [
      { code: 'remote-host-failed', message: 'remote-hosts: KEY_PICKER_UNAVAILABLE', details: { reason: 'KEY_PICKER_UNAVAILABLE' } },
      { code: 'remote-host-failed', message: 'remote-hosts: KEY_PICKER_FAILED', details: { reason: 'KEY_PICKER_FAILED' } },
      { code: 'remote-host-failed', message: 'remote-hosts: KEY_FILE_TOO_LARGE', details: { reason: 'KEY_FILE_TOO_LARGE' } },
      { code: 'remote-host-failed', message: 'remote-hosts: KEY_FILE_READ_FAILED', details: { reason: 'KEY_FILE_READ_FAILED' } },
    ] as const
    const pickKeyFile = vi.fn<RemoteHostsViewProps['pickKeyFile']>()
    for (const failure of failures) pickKeyFile.mockResolvedValueOnce({ ok: false as const, error: failure })
    mount({ pickKeyFile })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    for (const expected of [zh.errorKeyPickUnavailable, zh.errorKeyPickFailed, zh.errorKeyFileTooLarge, zh.errorKeyFileReadFailed]) {
      fireEvent.click(await enabledKeyFileButton())
      await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(expected) })
    }
    expect(screen.getByLabelText<HTMLInputElement>(zh.keyPath).value).toBe('')
  })

  it('reports an unfinished key path before spending a connectivity test on it', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const, value: evidence() }))
    mount({ verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.host), { target: { value: 'key.example.test' } })
    fireEvent.change(screen.getByLabelText(zh.username), { target: { value: 'runner' } })
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })

    // The empty path is the reported case: the placeholder is an example, not a default.
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorKeyPathEmpty) })
    expect(verify).not.toHaveBeenCalled()

    // A directory adopted from the browse flow keeps the same complaint until the file name lands.
    fireEvent.change(screen.getByLabelText(zh.keyPath), { target: { value: '/root/.ssh/' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorKeyPathDirectory) })
    expect(verify).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText(zh.keyPath), { target: { value: '/root/.ssh/id_ed25519' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(verify).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
  })

  it('reports a failed connectivity test as the carrier reason names it', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: false as const,
      error: { code: 'remote-host-failed', message: 'remote-hosts: VERIFY_FAILED', details: { reason: 'VERIFY_FAILED' } } }))
    mount({ verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorVerifyFailed) })
    expect(saveButton().disabled).toBe(true)
  })

  it('localizes the reason a host rejected its input, and keeps a foreign failure message', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>()
      .mockResolvedValueOnce({ ok: false as const,
        error: { code: 'remote-host-failed', message: 'remote-hosts: INVALID_INPUT', details: { reason: 'INVALID_INPUT' } } })
      // A code this build does not know keeps whatever the carrier reported.
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'bad-request', message: 'upstream detail', details: {} } })
      // A foreign failure with no readable message falls back to the generic copy.
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'bad-request', message: '', details: {} } })
    mount({ verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    for (const expected of [zh.errorInvalidInput, 'upstream detail', zh.actionFailed]) {
      fireEvent.click(screen.getByRole('button', { name: zh.test }))
      const text = expected
      await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(text) })
    }
  })

  it('reports an unfinished password or pasted key before spending a connectivity test on it', async () => {
    const verify = vi.fn<RemoteHostsViewProps['verify']>(async () => ({ ok: true as const, value: evidence() }))
    mount({ verify })
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    fireEvent.change(screen.getByLabelText(zh.host), { target: { value: 'host.example.test' } })
    fireEvent.change(screen.getByLabelText(zh.username), { target: { value: 'runner' } })

    // The default login method is password, whose field starts empty.
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorPasswordEmpty) })
    expect(verify).not.toHaveBeenCalled()

    // Pasted key text is the other one-shot credential with the same trap.
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    fireEvent.click(screen.getByLabelText(zh.manualPaste))
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorInlineKeyEmpty) })
    expect(verify).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText(zh.privateKey), { target: { value: 'PASTED KEY' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(verify).toHaveBeenCalledTimes(1) })
  })

  it('does not persist temporary login secrets and uses them for the initial connection', async () => {
    const upsert = vi.fn(async (input: Parameters<RemoteHostsViewProps['upsert']>[0]) => ({ ok: true as const, value: host({
      name: input.name, host: input.host, username: input.username,
    }) }))
    const connect = vi.fn(async () => ({ ok: true as const, value: host({ state: 'connected' }) }))
    mount({ upsert, connect })

    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    completeDraft('host.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(screen.getByLabelText(zh.saveCredentials))
    fireEvent.click(saveButton())

    await waitFor(() => { expect(connect).toHaveBeenCalledTimes(1) })
    const savedInput = upsert.mock.calls[0]?.[0]
    expect(savedInput?.secrets).toBeUndefined()
    expect(connect).toHaveBeenCalledWith(hostId, { kind: 'password', password: 'secret' })
  })
})

describe('RemoteHostsView continuity and artifacts', () => {
  const otherId = '22222222-2222-4222-8222-222222222222' as RemoteHostId
  const refusal = (why: string) => ({ ok: false as const,
    error: { code: 'remote-host-failed', message: `remote-hosts: ${why}`, details: { reason: why } } })
  const installed: InstalledArtifact = { platform: 'linux', architecture: 'x64', version: '1.2.3', digest: 'a'.repeat(64) }
  const aliases: SshConfigHost[] = [
    { alias: 'lab', host: '10.0.0.7', port: 2222, username: 'ops', identityFiles: ['/home/me/.ssh/id_ed25519'], proxyJump: 'bastion:22' },
    { alias: 'bare', host: 'bare.example.test', port: 22, username: 'dev', identityFiles: [] },
  ]
  const field = (label: string): HTMLInputElement => screen.getByLabelText(label) as HTMLInputElement
  const openEditor = async (): Promise<void> => {
    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    await screen.findByLabelText(zh.name)
  }
  const submit = (dialog: HTMLElement): void => { fireEvent.submit(dialog.querySelector('form')!) }

  it('renders the reconnecting state, keeps polling, and lets the operator stop the attempts', async () => {
    const callbacks: TimerHandler[] = []
    const originalInterval = globalThis.setInterval
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((handler, timeout) => {
      if (timeout === 1_000) callbacks.push(handler)
      return originalInterval(handler, timeout)
    })
    const disconnect = vi.fn(async () => ({ ok: true as const, value: undefined }))
    try {
      mount({ disconnect }, [host({ state: 'reconnecting' })])
      await screen.findByText(zh.stateReconnecting)
      expect(screen.queryByRole('button', { name: zh.connect })).toBeNull()
      expect(screen.queryByRole('button', { name: zh.openRemote })).toBeNull()
      await waitFor(() => { expect(callbacks.length).toBeGreaterThan(0) })
      fireEvent.click(screen.getByRole('button', { name: zh.disconnect }))
      await waitFor(() => { expect(disconnect).toHaveBeenCalledWith(hostId) })
    } finally {
      interval.mockRestore()
    }
  })

  it('offers an upgrade only while an update is available and reports a busy runtime', async () => {
    const upgrade = vi.fn<RemoteHostsViewProps['upgrade']>().mockResolvedValueOnce(refusal('REMOTE_BUSY'))
    mount({ upgrade }, [host({ state: 'connected', updateAvailable: true }), host({ id: otherId, name: 'Current', state: 'connected' })])
    await waitFor(() => { expect(screen.getAllByRole('button', { name: zh.upgrade })).toHaveLength(1) })
    expect(screen.getAllByRole('button', { name: zh.openRemote })).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: zh.upgrade }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorRemoteBusy) })
    expect(upgrade).toHaveBeenCalledWith(hostId)
  })

  it('revokes a host from its card and names the reason a refusal carries', async () => {
    const revoke = vi.fn<RemoteHostsViewProps['revoke']>().mockResolvedValueOnce(refusal('NOT_CONNECTED'))
    mount({ revoke }, [host()])
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.revoke })).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh.revoke }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorNotConnected) })
    expect(revoke).toHaveBeenCalledWith(hostId)
  })

  it('installs an artifact from a typed path, ignoring Escape while the install runs', async () => {
    let release!: (value: RemoteResult<InstalledArtifact>) => void
    const installArtifact = vi.fn<RemoteHostsViewProps['installArtifact']>(() => new Promise((resolve) => { release = resolve }))
    const { face } = mount({ installArtifact })
    fireEvent.click(screen.getByRole('button', { name: zh.installArtifact }))
    const dialog = screen.getByRole('dialog')
    submit(dialog)
    expect(screen.getByRole('alert').textContent).toBe(zh.artifactPathEmpty)
    expect(installArtifact).not.toHaveBeenCalled()
    fireEvent.change(field(zh.artifactPath), { target: { value: '/downloads/remote-server-linux-x64.tar.gz' } })
    submit(dialog)
    await waitFor(() => { expect(installArtifact).toHaveBeenCalledWith('/downloads/remote-server-linux-x64.tar.gz') })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    release({ ok: true, value: installed })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(screen.getByRole('status').textContent).toBe('已安装远程服务端制品 linux-x64 1.2.3，下次连接或升级时部署。')
    expect(face.installArtifact).toHaveBeenCalledTimes(1)
  })

  it('keeps the install drawer open for a refused path until Escape closes it', async () => {
    const installArtifact = vi.fn<RemoteHostsViewProps['installArtifact']>()
      .mockResolvedValueOnce(refusal('ARTIFACT_SOURCE_NOT_FOUND'))
      .mockResolvedValueOnce(refusal('INVALID_ARTIFACT_SOURCE'))
    mount({ installArtifact })
    fireEvent.click(screen.getByRole('button', { name: zh.installArtifact }))
    fireEvent.change(field(zh.artifactPath), { target: { value: '/downloads/missing.tar.gz' } })
    for (const copy of [zh.errorArtifactSourceNotFound, zh.errorInvalidArtifactSource]) {
      submit(screen.getByRole('dialog'))
      await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(copy) })
      expect(screen.getByRole('dialog')).toBeTruthy()
    }
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.installArtifact }))
    fireEvent.click(screen.getByRole('button', { name: zh.close }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.installArtifact }))
    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('takes the artifact path from the native chooser, keeps it when dismissed, and reports chooser failures', async () => {
    const pickArtifactFile = vi.fn<RemoteHostsViewProps['pickArtifactFile']>()
      .mockResolvedValueOnce({ ok: true as const, value: { path: '/downloads/picked.tar.gz' } })
      .mockResolvedValueOnce({ ok: true as const, value: {} })
      .mockResolvedValueOnce(refusal('KEY_PICKER_FAILED'))
      .mockRejectedValueOnce(new Error('chooser exploded'))
      .mockRejectedValueOnce('chooser offline')
    mount({ pickArtifactFile })
    fireEvent.click(screen.getByRole('button', { name: zh.installArtifact }))
    const choose = async (): Promise<void> => {
      fireEvent.click(await waitFor(() => {
        const button = screen.getByRole<HTMLButtonElement>('button', { name: zh.artifactChoose })
        expect(button.disabled).toBe(false)
        return button
      }))
    }
    await choose()
    await waitFor(() => { expect(field(zh.artifactPath).value).toBe('/downloads/picked.tar.gz') })
    await choose()
    await waitFor(() => { expect(pickArtifactFile).toHaveBeenCalledTimes(2) })
    expect(field(zh.artifactPath).value).toBe('/downloads/picked.tar.gz')
    await choose()
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(zh.errorKeyPickFailed) })
    await choose()
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('chooser exploded') })
    await choose()
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('chooser offline') })
  })

  it('offers no artifact chooser where the composition serves browsing', async () => {
    const keyFilePicker = vi.fn(async () => ({ ok: true as const, value: { kind: 'browse' as const } }))
    mount({ keyFilePicker })
    fireEvent.click(screen.getByRole('button', { name: zh.installArtifact }))
    await waitFor(() => { expect(keyFilePicker).toHaveBeenCalled() })
    await waitFor(() => { expect(screen.queryByRole('button', { name: zh.artifactChoose })).toBeNull() })
    expect(screen.getByLabelText(zh.artifactPath)).toBeTruthy()
  })

  it('adopts an OpenSSH client host into the draft and saves it on the system client', async () => {
    const listSshConfigHosts = vi.fn(async () => ({ ok: true as const, value: aliases }))
    const { face } = mount({ listSshConfigHosts })
    await openEditor()
    await waitFor(() => { expect(screen.getByLabelText(zh.sshConfigImport)).toBeTruthy() })
    expect(screen.getByLabelText(zh.sshConfigImport)).toBeTruthy()
    fireEvent.change(screen.getByLabelText(zh.sshConfigImport), { target: { value: 'lab' } })
    expect(field(zh.name).value).toBe('lab')
    expect(field(zh.host).value).toBe('10.0.0.7')
    expect(field(zh.port).value).toBe('2222')
    expect(field(zh.username).value).toBe('ops')
    expect(field(zh.keyPath).value).toBe('/home/me/.ssh/id_ed25519')
    fireEvent.click(screen.getByRole('button', { name: zh.optionalSettings }))
    expect(field(zh.transport).value).toBe('openssh')
    expect(field(zh.proxyJump).value).toBe('bastion:22')
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(saveButton())
    await waitFor(() => { expect(face.upsert).toHaveBeenCalled() })
    const secrets = { kind: 'key' as const, privateKeyPath: '/home/me/.ssh/id_ed25519' }
    expect(face.verify).toHaveBeenCalledWith({ host: '10.0.0.7', port: 2222, username: 'ops', secrets })
    expect(face.upsert).toHaveBeenCalledWith(expect.objectContaining({
      name: 'lab', host: '10.0.0.7', port: 2222, username: 'ops', transport: 'openssh', proxyJump: 'bastion:22',
      authentication: { kind: 'key' }, secrets, storeCredentials: true,
    }))
  })

  it('keeps a typed name, ignores the placeholder, and leaves the login alone without an identity', async () => {
    const listSshConfigHosts = vi.fn<RemoteHostsViewProps['listSshConfigHosts']>()
      .mockResolvedValueOnce({ ok: true as const, value: aliases })
      .mockResolvedValueOnce({ ok: true as const, value: aliases })
    mount({ listSshConfigHosts })
    await openEditor()
    await waitFor(() => { expect(screen.getByLabelText(zh.sshConfigImport)).toBeTruthy() })
    fireEvent.change(field(zh.name), { target: { value: 'Mine' } })
    fireEvent.change(screen.getByLabelText(zh.sshConfigImport), { target: { value: 'lab' } })
    expect(field(zh.name).value).toBe('Mine')
    fireEvent.change(screen.getByLabelText(zh.sshConfigImport), { target: { value: '' } })
    expect(field(zh.name).value).toBe('Mine')
    expect(field(zh.host).value).toBe('10.0.0.7')
    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))

    await openEditor()
    await waitFor(() => { expect(screen.getByLabelText(zh.sshConfigImport)).toBeTruthy() })
    fireEvent.change(screen.getByLabelText(zh.sshConfigImport), { target: { value: 'bare' } })
    expect(field(zh.name).value).toBe('bare')
    expect(field(zh.host).value).toBe('bare.example.test')
    expect(field(zh.port).value).toBe('22')
    expect(field(zh.username).value).toBe('dev')
    expect(screen.getByLabelText(zh.password)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.optionalSettings }))
    expect(field(zh.transport).value).toBe('openssh')
    expect(field(zh.proxyJump).value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  })

  it('stays manual when the client configuration cannot be listed', async () => {
    const refused = vi.fn<RemoteHostsViewProps['listSshConfigHosts']>().mockResolvedValue(refusal('VERIFY_FAILED'))
    const first = mount({ listSshConfigHosts: refused })
    await openEditor()
    await waitFor(() => { expect(refused).toHaveBeenCalledTimes(1) })
    expect(screen.queryByLabelText(zh.sshConfigImport)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    first.view.unmount()

    const offline = vi.fn<RemoteHostsViewProps['listSshConfigHosts']>().mockRejectedValue('offline')
    mount({ listSshConfigHosts: offline })
    await openEditor()
    await waitFor(() => { expect(offline).toHaveBeenCalledTimes(1) })
    expect(screen.queryByLabelText(zh.sshConfigImport)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('refuses what the system client cannot carry before spending a connectivity test on it', async () => {
    const { face } = mount({})
    await openEditor()
    completeDraft('build.example.test')
    fireEvent.click(screen.getByRole('button', { name: zh.optionalSettings }))
    expect(screen.queryByLabelText(zh.proxyJump)).toBeNull()
    fireEvent.change(screen.getByLabelText(zh.transport), { target: { value: 'openssh' } })
    fireEvent.change(field(zh.proxyJump), { target: { value: 'bastion:22' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    expect(screen.getByRole('alert').textContent).toBe(zh.errorOpensshPassword)
    expect(face.verify).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(zh.auth), { target: { value: 'key' } })
    fireEvent.change(field(zh.keyPath), { target: { value: '/home/me/.ssh/id_ed25519' } })
    fireEvent.change(field(zh.proxyJump), { target: { value: 'ops@bastion/22' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    expect(screen.getByRole('alert').textContent).toBe(zh.errorProxyJump)
    expect(face.verify).not.toHaveBeenCalled()
    // A system-client host without a jump host is saved without the option.
    fireEvent.change(field(zh.proxyJump), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: zh.test }))
    await waitFor(() => { expect(saveButton().disabled).toBe(false) })
    fireEvent.click(saveButton())
    await waitFor(() => { expect(face.upsert).toHaveBeenCalled() })
    const saved = vi.mocked(face.upsert).mock.calls[0]?.[0]
    expect(saved).toMatchObject({ transport: 'openssh', authentication: { kind: 'key' } })
    expect(saved && 'proxyJump' in saved).toBe(false)
  })

  it('names the restart and cleanup phases of an upgrade', async () => {
    mount({}, [host({ state: 'deploying', progress: { phase: 'restarting', current: 1, total: 1 } }),
      host({ id: otherId, state: 'deploying', progress: { phase: 'cleaning', current: 1, total: 1 } })])
    await screen.findByText(zh.progressRestarting)
    expect(screen.getByText(zh.progressCleaning)).toBeTruthy()
  })

  it('localizes reconnect and system-client reasons', async () => {
    const connect = vi.fn<RemoteHostsViewProps['connect']>()
      .mockResolvedValueOnce(refusal('CONNECTION_LOST'))
      .mockResolvedValueOnce(refusal('TRANSPORT_UNAVAILABLE'))
    mount({ connect }, [host()])
    await waitFor(() => { expect(screen.getByRole('button', { name: zh.connect })).toBeTruthy() })
    for (const copy of [zh.errorConnectionLost, zh.errorTransportUnavailable]) {
      fireEvent.click(screen.getByRole('button', { name: zh.connect }))
      await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(copy) })
    }
  })
})
