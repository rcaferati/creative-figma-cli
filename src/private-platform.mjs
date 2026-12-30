import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { parentPort, Worker, workerData } from 'node:worker_threads'
import { check } from './commands.mjs'

const windows = process.platform === 'win32'

// Windows mode bits do not describe access. Create directories with an
// owner-only inheritable DACL from the start. Never repair an existing ACL.
// The helper takes only a fixed verb and a base64 path, never executable
// input. Check every ancestor before following the next component.
const aclScript = String.raw`
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inherit = [Security.AccessControl.InheritanceFlags]'ObjectInherit,ContainerInherit'
$rights = [Security.AccessControl.FileSystemRights]::FullControl
$private = [Security.AccessControl.DirectorySecurity]::new()
$private.SetOwner($sid)
$private.SetAccessRuleProtection($true, $false)
$private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,$rights,$inherit,'None','Allow'))

while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $verb,$encoded = $line.Split(' ')
    $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
    $at = [IO.Path]::GetPathRoot($path)
    if ([IO.DriveInfo]::new($at).DriveType -ne 'Fixed') { throw 'drive' }
    foreach ($part in $path.Substring($at.Length).Split('\')) {
      $at = [IO.Path]::Combine($at,$part)
      if ($verb -eq 'create' -and ![IO.Directory]::Exists($at)) {
        [void][IO.Directory]::CreateDirectory($at,$private)
      }
      if ([IO.File]::GetAttributes($at) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
    }
    if ($verb -eq 'file') { $acl = [IO.File]::GetAccessControl($path) }
    else { $acl = [IO.Directory]::GetAccessControl($path) }
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
    if ($descriptor.Owner.Value -ne $sid.Value -or $descriptor.DiscretionaryAcl.Count -ne 1) { throw 'owner' }
    $rule = $descriptor.DiscretionaryAcl[0]
    if ($rule.AceType -ne 'AccessAllowed' -or $rule.SecurityIdentifier.Value -ne $sid.Value -or
        $rule.AccessMask -ne [int]$rights -or $rule.PropagationFlags -ne 'None' -or
        ($verb -ne 'file' -and $rule.InheritanceFlags -ne $inherit)) { throw 'access' }
    [Console]::WriteLine('ok')
  } catch { [Console]::WriteLine('unsafe') }
}
`

// Keep one hidden Windows PowerShell process for synchronous journal calls.
// A worker drains its pipes even when the caller is waiting. No permissions
// are cached. Losing the helper, an unexpected reply or a timeout fails shut.
if (windows && workerData === 'creative-figma-acl') {
  // Unlike the main Node thread, a Windows worker's env copy is case-sensitive.
  // Resolve only the system installation, never a shell from PATH or the cwd.
  const root = Object.keys(process.env).find(k => k.toUpperCase() === 'SYSTEMROOT')
  check(root, 'windows-permissions-unavailable')
  const exe = join(windowsPath(process.env[root]), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(aclScript, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let pending, failed = false
  function finish(result) {
    if (pending) {
      Atomics.store(pending, 0, result)
      Atomics.notify(pending, 0)
      pending = null
    }
  }
  function stop() { failed = true; finish(-1) }
  child.on('error', stop)
  child.on('exit', stop)
  child.stdin.on('error', stop)
  createInterface({ input: child.stdout }).on('error', stop).on('line', line => {
    if (pending && (line === 'ok' || line === 'unsafe')) finish(line === 'ok' ? 1 : 2)
    else stop()
  })
  parentPort.on('message', ({ request, result }) => {
    pending = result
    if (failed) finish(-1)
    else child.stdin.write(request + '\n')
  })
}

let aclWorker
export function windowsPath(path) {
  // Refuse UNC shares, drive-relative names, Win32 device aliases, trailing
  // dots/spaces, alternate streams and traversal before any filesystem I/O.
  // The helper receives UTF-8. Never let it check a replacement character
  // while the filesystem sees an unpaired UTF-16 surrogate.
  check(typeof path === 'string' && path.isWellFormed() && /^[a-z]:[\\/]/i.test(path), 'unsafe-private-path')
  const parts = path.slice(3).split(/[\\/]/).filter(Boolean)
  check(parts.length > 0 && parts.every(part => !/[\x00-\x1f<>:"|?*]|[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part)), 'unsafe-private-path')
  return win32.normalize(path).replace(/\\$/, '')
}

function windowsAccess(path, verb, reason) {
  const request = verb + ' ' + Buffer.from(windowsPath(path)).toString('base64')
  // A first interactive logon can spend more than ten seconds loading
  // Windows PowerShell. Give only that cold start extra time. Every call
  // still waits for an explicit result from the original ACL check.
  const timeout = aclWorker ? 10000 : 30000
  if (!aclWorker) {
    const worker = new Worker(new URL(import.meta.url), { workerData: 'creative-figma-acl', execArgv: [] })
    worker.on('error', () => { if (aclWorker === worker) aclWorker = undefined })
    worker.unref()
    aclWorker = worker
  }
  const result = new Int32Array(new SharedArrayBuffer(4))
  aclWorker.postMessage({ request, result })
  if (Atomics.wait(result, 0, 0, timeout) === 'timed-out' || Atomics.load(result, 0) < 0) {
    aclWorker.terminate()
    aclWorker = undefined
    throw new Error('windows-permissions-unavailable')
  }
  check(Atomics.load(result, 0) === 1, reason)
}

function ownerOnly(info) {
  return windows || (info.uid === process.getuid() && !(info.mode & 0o077))
}

export function privateDir(path, create = false) {
  const reason = 'unsafe-private-directory'
  if (windows) {
    path = windowsPath(path)
    if (!create) lstatSync(path) // Preserve ENOENT for discovery.
    windowsAccess(path, create ? 'create' : 'dir', reason)
  } else if (create) mkdirSync(path, { mode: 0o700, recursive: true })
  const info = lstatSync(path)
  check(info.isDirectory() && ownerOnly(info), reason)
  const real = realpathSync.native(path)
  if (recording && !recording.dirs.has(path)) recording.dirs.set(path, { real, entries:listing(path) })
  return real
}

export function privateFile(path, reason = 'unsafe-private-file') {
  if (windows) windowsAccess(path, 'file', reason)
  const info = lstatSync(path)
  check(info.isFile() && info.nlink === 1 && ownerOnly(info), reason)
  return info
}

// On Windows with libuv 1.49, lstat can report device 0 while fstat
// returns the actual volume. Verify the volume through a second handle
// to the checked path. Never accept an inode alone as proof of identity.
export function sameFile(path, entry, fd, opened) {
  if (entry.ino !== opened.ino) return false
  if (!windows || entry.dev !== 0) return entry.dev === opened.dev
  const second = openSync(path, constants.O_RDONLY)
  try {
    const current = lstatSync(path, { bigint: true })
    const first = fstatSync(fd, { bigint: true })
    const other = fstatSync(second, { bigint: true })
    return current.isFile() && first.isFile() && other.isFile() &&
      first.dev === other.dev && first.ino === other.ino && current.ino === first.ino &&
      (current.dev === 0n || current.dev === first.dev) && current.nlink === first.nlink
  } finally { closeSync(second) }
}

function withPrivateFile(path, reason, max, read) {
  const entry = privateFile(path, reason)
  check(entry.size <= max, reason)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = fstatSync(fd)
    check(info.isFile() && info.nlink === 1 && ownerOnly(info) && info.size <= max &&
      sameFile(path, entry, fd, info), reason)
    return read(fd)
  } finally { closeSync(fd) }
}

// Synchronous, process-local dependency recording only during journal checks.
// Retain hashes and directory membership, never file contents or write authority.
let recording
const listing = path => JSON.stringify(readdirSync(path).sort())
// Identifying a resident must not read the staged recipe or its private payload.
export function privateStartsWith(path, prefix, reason) {
  const bytes = Buffer.from(prefix)
  return withPrivateFile(path, reason, Infinity, fd => {
    const header = Buffer.alloc(bytes.length)
    return readSync(fd, header, 0, header.length, 0) === header.length && bytes.equals(header)
  })
}

export function readPrivate(path, reason = 'unsafe-private-file', max = Infinity) {
  const data = withPrivateFile(path, reason, max, readFileSync)
  if (recording) {
    const hash = createHash('sha256').update(data).digest('hex')
    const old = recording.files.get(path)
    if (old && old.hash !== hash) recording.unstable = true
    recording.files.set(path, { hash, size:data.length })
  }
  return data
}

export function tracePrivateReads(inspect) {
  if (recording) return { result:inspect() }
  const trace = { dirs:new Map(), files:new Map() }
  recording = trace
  try {
    const result = inspect()
    return { result, trace:trace.unstable ? undefined : trace }
  } finally { recording = undefined }
}

// Check every dependency again, even if mtime, size and inode match.
// A bounded read buffer avoids allocating a second copy of a large receipt.
export function unchangedPrivateReads(trace, buffer) {
  if (!trace || recording) return false
  try {
    for (const [path, { real, entries }] of trace.dirs) {
      if (privateDir(path) !== real || listing(path) !== entries) return false
    }
    for (const [path, { hash, size }] of trace.files) {
      const match = withPrivateFile(path, 'invalid-journal', size, fd => {
        const sum = createHash('sha256')
        let total = 0, n
        while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
          total += n
          if (total > size) return false
          sum.update(buffer.subarray(0, n))
        }
        return total === size && sum.digest('hex') === hash
      })
      if (!match) return false
    }
    return true
  } catch { return false }
}

export function writePrivate(path, bytes, flush = false) {
  if (windows) windowsPath(path)
  privateDir(dirname(path))
  const fd = openSync(path, 'wx', 0o600)
  try {
    // Verify inherited permissions on the empty file before writing data.
    const entry = privateFile(path)
    const info = fstatSync(fd)
    check(sameFile(path, entry, fd, info) && info.nlink === 1 && ownerOnly(info),
      'unsafe-private-file')
    writeFileSync(fd, bytes)
    if (flush) fsyncSync(fd)
  } finally { closeSync(fd) }
  if (flush && !windows) {
    const dir = openSync(dirname(path), 'r')
    try { fsyncSync(dir) } finally { closeSync(dir) }
  }
}

export function privateAddress(base, name = 'reads.sock') {
  check(/^[a-z][a-z0-9-]{0,40}\.sock$/.test(name), 'unsafe-reader-socket')
  const address = join(base, name)
  if (windows || Buffer.byteLength(address) <= 100) return address
  // Keep legacy Desktop addresses, including the short macOS temp fallback.
  const id = createHash('sha256').update(base).digest('hex').slice(0, 16)
  const dir = privateDir(join(realpathSync(tmpdir()), 'cf-' + id), true)
  const short = join(dir, name === 'reads.sock' ? 'r' : name)
  check(Buffer.byteLength(short) <= 100, 'shorter-home-required')
  return short
}
