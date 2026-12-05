import { execFileSync } from 'node:child_process'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { artifact, fixture, fixtureArchitecture, fixturePlatform } from './fixture.ts'
import { archiveEntries, installArtifact } from '../src/install.ts'

const target = `${fixturePlatform}-${fixtureArchitecture}`

/** One minimal ustar entry whose only purpose is its member name. */
function craftedArchive(name: string): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write('00000000000\0', 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([header, Buffer.alloc(1024)])
}

it('installs a verified artifact from a directory or an archive and replaces the previous build', async () => {
  const f = await fixture()
  try {
    const root = join(f.root, 'artifacts')
    const built = join(f.root, 'built')
    // The fixture already installed its own artifact; a rebuilt copy replaces it.
    const digest = await artifact(built)
    expect(await f.ctx.remoteHosts.installArtifact({ path: join(built, target) })).toEqual({
      platform: fixturePlatform, architecture: fixtureArchitecture, version: 'test', digest,
    })
    expect((JSON.parse(await readFile(join(root, target, 'manifest.json'), 'utf8')) as { version: string }).version).toBe('test')
    // The source directory survives the install untouched.
    expect(await readdir(join(built, target))).toContain('manifest.json')

    execFileSync('tar', ['-czf', join(f.root, 'release.tar.gz'), '-C', built, target])
    const installed = await installArtifact(root, join(f.root, 'release.tar.gz'))
    expect(installed.digest).toBe(digest)
    expect(await readdir(root)).toEqual([target])
    await expect(f.ctx.remoteHosts.installArtifact({ path: 'relative/path' })).rejects.toThrow('INVALID_INPUT')
  } finally { await f.cleanup() }
}, 40_000)

it('refuses sources that are not one verified artifact and keeps the installed build', async () => {
  const f = await fixture()
  try {
    const root = join(f.root, 'artifacts')
    const before = await readFile(join(root, target, 'manifest.sha256'), 'utf8')
    await expect(installArtifact(root, join(f.root, 'missing'))).rejects.toThrow('ARTIFACT_SOURCE_NOT_FOUND')
    await expect(installArtifact(root, 'relative')).rejects.toThrow('INVALID_ARTIFACT_SOURCE')
    await writeFile(join(f.root, 'notes.txt'), 'not an artifact')
    await expect(installArtifact(root, join(f.root, 'notes.txt'))).rejects.toThrow('INVALID_ARTIFACT_SOURCE')
    await writeFile(join(f.root, 'broken.tar.gz'), 'not a tar archive at all')
    await expect(installArtifact(root, join(f.root, 'broken.tar.gz'))).rejects.toThrow('INVALID_ARTIFACT_SOURCE')

    // A member outside the archive's own tree is refused before anything is extracted.
    const escape = join(f.root, 'escape.tar')
    await writeFile(escape, craftedArchive('../escape'))
    await expect(installArtifact(root, escape)).rejects.toThrow('INVALID_ARTIFACT_SOURCE')
    expect(await readdir(f.root)).not.toContain('escape')

    // Two top-level targets name no single artifact.
    const two = join(f.root, 'two')
    await artifact(two)
    const second = fixturePlatform === 'linux' ? 'darwin' : 'linux'
    await mkdir(join(two, `${second}-${fixtureArchitecture}`))
    execFileSync('tar', ['-czf', join(f.root, 'two.tar.gz'), '-C', two, target, `${second}-${fixtureArchitecture}`])
    await expect(installArtifact(root, join(f.root, 'two.tar.gz'))).rejects.toThrow('INVALID_ARTIFACT_SOURCE')

    // A corrupted file inside an otherwise well-formed archive fails its digest.
    const tampered = join(f.root, 'tampered')
    await artifact(tampered)
    await writeFile(join(tampered, target, 'app/lib/bin.js'), 'tampered')
    execFileSync('tar', ['-czf', join(f.root, 'tampered.tar.gz'), '-C', tampered, target])
    await expect(installArtifact(root, join(f.root, 'tampered.tar.gz'))).rejects.toThrow('ARTIFACT_HASH_MISMATCH')

    // A wrong target name is not an artifact directory.
    const wrong = join(f.root, 'wrong', 'not-a-target')
    await artifact(join(f.root, 'wrong'))
    await mkdir(wrong)
    await expect(installArtifact(root, wrong)).rejects.toThrow('INVALID_ARTIFACT_SOURCE')
    // Every failed import leaves no staging directory behind and the installed build unchanged.
    expect(await readdir(root)).toEqual([target])
    expect(await readFile(join(root, target, 'manifest.sha256'), 'utf8')).toBe(before)
  } finally { await f.cleanup() }
}, 40_000)

it('refuses an archive whose expanded bytes or entry count exceed the artifact bounds', async () => {
  const f = await fixture()
  try {
    const root = join(f.root, 'artifacts')
    const oversized = join(f.root, 'oversized.tar')
    // The size field is octal; 2^33 bytes sits far above a deployed closure.
    const header = craftedArchive('linux-x64')
    header.write('20000000000\0', 124)
    header.write('        ', 148)
    let sum = 0
    for (const byte of header.subarray(0, 512)) sum += byte
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
    await writeFile(oversized, header)
    await expect(installArtifact(root, oversized)).rejects.toThrow('INVALID_ARTIFACT_SOURCE')
    // A source carrying a file its manifest does not account for would fail the remote verification.
    const linked = join(f.root, 'linked')
    await artifact(linked)
    await symlink('node', join(linked, target, 'node-link'))
    await expect(installArtifact(root, join(linked, target))).rejects.toThrow('INVALID_ARTIFACT')
  } finally { await f.cleanup() }
}, 40_000)

it('bounds an archive by the listing before anything is extracted', () => {
  const gnu = (mode: string, size: string, name: string) => `${mode} runner/runner ${size} 2026-12-04 23:00 ${name}`
  const bsd = (mode: string, size: string, name: string) => `${mode}  0 runner runner ${size} Dec  4 23:00 ${name}`
  // GNU tar prints owner/group; bsdtar a link count, owner, and group. Directories and links expand to nothing.
  expect(archiveEntries([
    gnu('-rw-r--r--', '4096', 'linux-x64/manifest.json'), gnu('drwxr-xr-x', '0', 'linux-x64/'),
    gnu('lrwxrwxrwx', '0', 'linux-x64/link -> node'), bsd('-rw-r--r--', '10', 'linux-x64/node'), '',
  ].join('\n'))).toBe(4106)
  const refused = (listing: string): void => {
    expect(() => { archiveEntries(listing) }).toThrow('INVALID_ARTIFACT_SOURCE')
  }
  refused(gnu('-rw-r--r--', 'abc', 'linux-x64/manifest.json'))
  refused(gnu('-rw-r--r--', '-5', 'linux-x64/manifest.json'))
  refused(gnu('-rw-r--r--', '5', '/etc/passwd'))
  refused(gnu('-rw-r--r--', '5', 'linux-x64/../escape'))
  refused('-rw-r--r-- runner/runner 5 2026-12-04 23:00')
  refused(`${gnu('-rw-r--r--', '5', 'linux-x64/a')}\n${gnu('-rw-r--r--', '5', 'linux-x64/..')}`)
  refused(Array.from({ length: 200_001 }, () => gnu('-rw-r--r--', '0', 'linux-x64/f')).join('\n'))
  refused(gnu('-rw-r--r--', '8589934593', 'linux-x64/f'))
})

it('refuses an archive whose single entry is a file or whose extraction fails', async () => {
  const f = await fixture()
  try {
    const root = join(f.root, 'artifacts')
    const file = join(f.root, 'file.tar')
    await writeFile(file, craftedArchive(target))
    await expect(installArtifact(root, file)).rejects.toThrow('INVALID_ARTIFACT_SOURCE')
    // A hard link to a member the archive never holds makes the extraction itself fail after a valid listing.
    const header = (name: string, type: string, linkname = ''): Buffer => {
      const block = craftedArchive(name).subarray(0, 512)
      block.write(type, 156)
      block.write(linkname, 157, 100, 'utf8')
      block.write('        ', 148)
      let sum = 0
      for (const byte of block) sum += byte
      block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
      return block
    }
    await writeFile(join(f.root, 'clash.tar'), Buffer.concat([
      header(`${target}/manifest.json`, '0'), header(`${target}/node`, '1', `${target}/missing`), Buffer.alloc(1024),
    ]))
    await expect(installArtifact(root, join(f.root, 'clash.tar'))).rejects.toThrow('INVALID_ARTIFACT_SOURCE')
    await expect(installArtifact('relative', join(f.root, 'file.tar'))).rejects.toThrow('ARTIFACT_ROOT_NOT_ABSOLUTE')
    // A source carrying an extra file below a nested directory is refused as well.
    const nested = join(f.root, 'nested')
    await artifact(nested)
    await mkdir(join(nested, target, 'app/lib/extra'), { recursive: true })
    await writeFile(join(nested, target, 'app/lib/extra/stray.js'), '')
    await expect(installArtifact(root, join(nested, target))).rejects.toThrow('INVALID_ARTIFACT')
    expect(await readdir(root)).toEqual([target])
  } finally { await f.cleanup() }
}, 40_000)
