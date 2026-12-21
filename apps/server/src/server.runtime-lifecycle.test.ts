import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildServer, startConsoleServer } from './server.js'
import { AgentSessionStore } from './storage/agent-sessions-store.js'
import { initializeStorage, resetDatabaseForTests } from './storage/database.js'

const TOKEN = 'lifecycle-token'
const headers = { 'x-devtask-token': TOKEN }
const directories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * 创建临时目录并登记清理。
 * @param prefix 目录前缀
 * @returns 临时目录路径
 */
async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

/**
 * 获取一个当前空闲的回环端口。
 * @returns 端口号
 */
async function getFreePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address() as AddressInfo
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  return address.port
}

/**
 * 轮询等待子进程输出指定就绪标记。
 * @param child 子进程
 * @param marker 就绪文本前缀
 * @param timeoutMs 超时毫秒
 * @returns 标记所在行
 */
async function waitForLine(
  child: ReturnType<typeof spawn>,
  marker: string,
  timeoutMs = 20_000,
): Promise<string> {
  return new Promise((resolveLine, reject) => {
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      reject(new Error(`等待子进程输出超时：${marker}\nstdout=${stdout}\nstderr=${stderr}`))
    }, timeoutMs)
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString('utf8')
      const line = stdout.split(/\r?\n/).find((item) => item.startsWith(marker))
      if (line) {
        clearTimeout(timer)
        resolveLine(line)
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`子进程提前退出 code=${code}\nstdout=${stdout}\nstderr=${stderr}`))
    })
  })
}

/**
 * 轮询等待 HTTP 端口可连接。
 * @param port 端口
 * @param timeoutMs 超时毫秒
 */
async function waitForHttp(port: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/v1/health`)
      return
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 30))
    }
  }
}

describe('runtime lifecycle: ownership, readiness and recovery', () => {
  it('buildingServer alone does not modify sessions; lifecycle recovers them and releases ownership', async () => {
    const dataDirectory = await tempDir('devtask-lifecycle-data-')
    const workspacesRoot = await tempDir('devtask-lifecycle-ws-')
    initializeStorage(dataDirectory)
    const seedStore = new AgentSessionStore(dataDirectory)
    const session = await seedStore.createSession({
      title: '流式会话',
      model: 'claude-sonnet-4',
      status: 'streaming',
    })

    const built = buildServer({ token: TOKEN, logger: false, dataDirectory, workspacesRoot })
    const before = await built.inject({
      method: 'GET',
      url: `/api/v1/agent/sessions/${session.id}`,
      headers,
    })
    expect(before.statusCode).toBe(200)
    expect((before.json() as { status: string }).status).toBe('streaming')
    await built.close()

    resetDatabaseForTests()
    const first = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      port: 0,
      backgroundTasks: false,
    })
    try {
      const after = await first.app.inject({
        method: 'GET',
        url: `/api/v1/agent/sessions/${session.id}`,
        headers,
      })
      expect((after.json() as { status: string }).status).toBe('aborted')
    } finally {
      await first.close()
    }

    // 正常关闭释放运行权后，可立即重新启动
    resetDatabaseForTests()
    const second = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      port: 0,
      backgroundTasks: false,
    })
    await second.close()
  })

  it('returns 503 SERVER_STARTING for business APIs while recovery is in progress and allows whitelist', async () => {
    const dataDirectory = await tempDir('devtask-lifecycle-data-')
    const workspacesRoot = await tempDir('devtask-lifecycle-ws-')
    const port = await getFreePort()
    const store = new AgentSessionStore(dataDirectory)
    let resolveRecovery:
      | ((value: { recoveredSessionIds: string[]; recoveredMessageIds: string[] }) => void)
      | undefined
    const recoveryPromise = new Promise<{
      recoveredSessionIds: string[]
      recoveredMessageIds: string[]
    }>((resolvePromise) => {
      resolveRecovery = resolvePromise
    })
    vi.spyOn(store, 'recoverInterruptedSessions').mockReturnValue(
      recoveryPromise as unknown as ReturnType<AgentSessionStore['recoverInterruptedSessions']>,
    )

    const starting = startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      agentSessionStore: store,
      port,
      host: '127.0.0.1',
      backgroundTasks: false,
    })
    try {
      await waitForHttp(port)
      const health = await fetch(`http://127.0.0.1:${port}/api/v1/health`)
      expect(health.status).toBe(200)

      const blocked = await fetch(`http://127.0.0.1:${port}/api/v1/workspaces`, { headers })
      expect(blocked.status).toBe(503)
      expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe(
        'SERVER_STARTING',
      )

      const setupStatus = await fetch(`http://127.0.0.1:${port}/api/v1/setup-status`)
      expect(setupStatus.status).not.toBe(503)

      resolveRecovery?.({ recoveredSessionIds: [], recoveredMessageIds: [] })
      const running = await starting
      try {
        const opened = await fetch(`http://127.0.0.1:${port}/api/v1/workspaces`, { headers })
        expect(opened.status).toBe(200)
      } finally {
        await running.close()
      }
    } catch (error) {
      await starting.catch(() => undefined)
      throw error
    }
  })

  it('releases ownership when listen fails or recovery fails', async () => {
    const dataDirectory = await tempDir('devtask-lifecycle-data-')
    const workspacesRoot = await tempDir('devtask-lifecycle-ws-')
    const port = await getFreePort()
    const occupied = createServer()
    await new Promise<void>((resolveListen) => occupied.listen(port, '127.0.0.1', resolveListen))
    try {
      await expect(
        startConsoleServer({
          token: TOKEN,
          logger: false,
          dataDirectory,
          workspacesRoot,
          port,
          host: '127.0.0.1',
          backgroundTasks: false,
          ownershipRetryWindowMs: 50,
        }),
      ).rejects.toBeTruthy()
    } finally {
      await new Promise<void>((resolveClose) => occupied.close(() => resolveClose()))
    }

    // 端口占用失败后运行权已释放，可重新取得
    const afterListenFailure = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      port: 0,
      backgroundTasks: false,
    })
    await afterListenFailure.close()

    // 会话恢复失败：应用关闭、运行权释放、启动失败
    const failingStore = new AgentSessionStore(dataDirectory)
    vi.spyOn(failingStore, 'recoverInterruptedSessions').mockImplementation(() => {
      throw new Error('recovery failed')
    })
    await expect(
      startConsoleServer({
        token: TOKEN,
        logger: false,
        dataDirectory,
        workspacesRoot,
        agentSessionStore: failingStore,
        port: 0,
        backgroundTasks: false,
      }),
    ).rejects.toThrow('recovery failed')

    const afterRecoveryFailure = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      port: 0,
      backgroundTasks: false,
    })
    await afterRecoveryFailure.close()
  })

  it('keeps two real child processes from sharing one data directory and frees ownership after crash', async () => {
    const dataDirectory = await tempDir('devtask-lifecycle-child-data-')
    const workspacesRoot = await tempDir('devtask-lifecycle-child-ws-')
    await mkdir(workspacesRoot, { recursive: true })
    const port1 = await getFreePort()
    const port2 = await getFreePort()
    const serverModuleUrl = pathToFileURL(
      fileURLToPath(new URL('./server.ts', import.meta.url)),
    ).href
    const childScript = `
      import { startConsoleServer } from ${JSON.stringify(serverModuleUrl)};
      const handle = await startConsoleServer({
        token: 'child-token',
        logger: false,
        dataDirectory: process.env.CHILD_DATA_DIR,
        workspacesRoot: process.env.CHILD_WS_ROOT,
        port: Number(process.env.PORT),
        host: '127.0.0.1',
        backgroundTasks: false,
        ownershipRetryWindowMs: 100,
        ownershipRetryIntervalMs: 30,
      });
      console.log('READY:' + handle.port);
    `
    const cwd = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
    const first = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript],
      {
        cwd,
        env: {
          ...process.env,
          PORT: String(port1),
          CHILD_DATA_DIR: dataDirectory,
          CHILD_WS_ROOT: workspacesRoot,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    try {
      const readyLine = await waitForLine(first, 'READY:', 30_000)
      expect(readyLine).toContain(String(port1))

      const second = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', childScript],
        {
          cwd,
          env: {
            ...process.env,
            PORT: String(port2),
            CHILD_DATA_DIR: dataDirectory,
            CHILD_WS_ROOT: workspacesRoot,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      let secondOutput = ''
      second.stdout?.on('data', (chunk: Buffer) => {
        secondOutput += chunk.toString('utf8')
      })
      second.stderr?.on('data', (chunk: Buffer) => {
        secondOutput += chunk.toString('utf8')
      })
      const secondCode = await new Promise<number | null>((resolveExit) =>
        second.once('exit', (code) => resolveExit(code)),
      )
      expect(secondCode).not.toBe(0)
      expect(secondOutput).toContain('DEVTASK_DATA_DIR')

      // 原运行者仍存活：活动端口可继续访问
      const health = await fetch(`http://127.0.0.1:${port1}/api/v1/health`)
      expect(health.status).toBe(200)

      // 异常终止第一个子进程后，系统自动释放运行权，新运行者可立即启动
      first.kill()
      await new Promise<void>((resolveExit) => first.once('exit', () => resolveExit()))
      resetDatabaseForTests()
      const afterCrash = await startConsoleServer({
        token: TOKEN,
        logger: false,
        dataDirectory,
        workspacesRoot,
        port: 0,
        backgroundTasks: false,
        ownershipRetryWindowMs: 1_500,
        ownershipRetryIntervalMs: 100,
      })
      await afterCrash.close()
    } finally {
      if (first.exitCode === null) first.kill()
    }
  }, 30_000)

  it('rejects a competing runner and frees ownership after graceful close', async () => {
    const dataDirectory = await tempDir('devtask-lifecycle-owner-data-')
    const workspacesRoot = await tempDir('devtask-lifecycle-owner-ws-')
    await mkdir(workspacesRoot, { recursive: true })
    const first = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      port: 0,
      backgroundTasks: false,
    })
    try {
      await expect(
        startConsoleServer({
          token: TOKEN,
          logger: false,
          dataDirectory,
          workspacesRoot,
          port: 0,
          backgroundTasks: false,
          ownershipRetryWindowMs: 80,
          ownershipRetryIntervalMs: 20,
        }),
      ).rejects.toMatchObject({ name: 'RuntimeOwnershipError' })

      // 竞争失败不得影响原运行者
      const health = await fetch(`http://127.0.0.1:${first.port}/api/v1/health`)
      expect(health.status).toBe(200)
    } finally {
      await first.close()
    }

    // 正常关闭释放运行权后可立即重新取得
    const afterClose = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      port: 0,
      backgroundTasks: false,
      ownershipRetryWindowMs: 500,
      ownershipRetryIntervalMs: 50,
    })
    await afterClose.close()
  }, 20_000)

  it('exits non-zero when agent session recovery fails in a child process and releases ownership', async () => {
    const dataDirectory = await tempDir('devtask-lifecycle-recovery-data-')
    const workspacesRoot = await tempDir('devtask-lifecycle-recovery-ws-')
    await mkdir(workspacesRoot, { recursive: true })
    const serverModuleUrl = pathToFileURL(
      fileURLToPath(new URL('./server.ts', import.meta.url)),
    ).href
    const sessionStoreModuleUrl = pathToFileURL(
      fileURLToPath(new URL('./storage/agent-sessions-store.ts', import.meta.url)),
    ).href
    const childScript = `
      import { AgentSessionStore } from ${JSON.stringify(sessionStoreModuleUrl)};
      import { startConsoleServer } from ${JSON.stringify(serverModuleUrl)};
      AgentSessionStore.prototype.recoverInterruptedSessions = () => {
        throw new Error('recovery-failed-sentinel');
      };
      try {
        const handle = await startConsoleServer({
          token: 'child-token',
          logger: false,
          dataDirectory: process.env.CHILD_DATA_DIR,
          workspacesRoot: process.env.CHILD_WS_ROOT,
          port: 0,
          host: '127.0.0.1',
          backgroundTasks: false,
        });
        await handle.close();
        console.log('UNEXPECTED_START');
      } catch (error) {
        console.error('RECOVERY_FAILED:' + (error instanceof Error ? error.message : String(error)));
        process.exitCode = 7;
      }
    `
    const cwd = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript],
      {
        cwd,
        env: {
          ...process.env,
          CHILD_DATA_DIR: dataDirectory,
          CHILD_WS_ROOT: workspacesRoot,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    const exitCode = await new Promise<number | null>((resolveExit) =>
      child.once('exit', (code) => resolveExit(code)),
    )
    expect(exitCode).toBe(7)
    expect(output).toContain('recovery-failed-sentinel')
    expect(output).not.toContain('UNEXPECTED_START')

    // 恢复失败退出后运行权已释放，可立即重新取得
    const afterRecoveryFailure = await startConsoleServer({
      token: TOKEN,
      logger: false,
      dataDirectory,
      workspacesRoot,
      port: 0,
      backgroundTasks: false,
    })
    await afterRecoveryFailure.close()
  }, 30_000)
})
