import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopTaskLease } from '../src/desktop-task-lease.js'

describe('desktop task lease', () => {
  let directory: string | undefined

  afterEach(async () => {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    directory = undefined
  })

  it('allows only one process lease and releases it at task end', async () => {
    directory = await mkdtemp(join(tmpdir(), 'hypercua-lease-test-'))
    const first = new DesktopTaskLease(join(directory, 'desktop-task'))
    const second = new DesktopTaskLease(join(directory, 'desktop-task'))
    const taskId = await first.acquire()

    await expect(second.acquire()).rejects.toMatchObject({ code: 'DESKTOP_BUSY' })
    await expect(first.require('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ code: 'DESKTOP_TASK_REQUIRED' })

    await first.release(taskId)
    const secondTaskId = await second.acquire()
    await second.release(secondTaskId)
  })

  it('recovers a stale lease left by a process that is no longer running', async () => {
    directory = await mkdtemp(join(tmpdir(), 'hypercua-lease-stale-test-'))
    const lockPath = join(directory, 'desktop-task')
    await mkdir(lockPath)
    const recordPath = join(lockPath, 'owner.json')
    await writeFile(recordPath, JSON.stringify({ taskId: 'stale', processId: 2_000_000_000, processIdentity: 'stale-process' }))
    const staleTime = new Date(Date.now() - 120_000)
    await utimes(recordPath, staleTime, staleTime)

    const second = new DesktopTaskLease(lockPath)
    const secondTaskId = await second.acquire()
    await second.release(secondTaskId)
    expect(secondTaskId).toMatch(/[0-9a-f-]{36}/)
  })

  it('reclaims a stale lease when the operating system has reused its process id', async () => {
    directory = await mkdtemp(join(tmpdir(), 'hypercua-lease-reused-pid-test-'))
    const lockPath = join(directory, 'desktop-task')
    await mkdir(lockPath)
    const recordPath = join(lockPath, 'owner.json')
    await writeFile(recordPath, JSON.stringify({ taskId: 'stale', processId: process.pid, processIdentity: 'previous-process-instance' }))
    const staleTime = new Date(Date.now() - 120_000)
    await utimes(recordPath, staleTime, staleTime)

    const lease = new DesktopTaskLease(lockPath)
    const taskId = await lease.acquire()
    await lease.release(taskId)
    expect(taskId).toMatch(/[0-9a-f-]{36}/)
  })
})
