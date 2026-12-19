import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppSettingsStore } from './app-settings-store.js'
import { maskApiKey, resolveAgentConfig } from './agent-config.js'
import { resetDatabaseForTests } from '../storage/database.js'

const dataDirectories: string[] = []

afterEach(async () => {
  resetDatabaseForTests()
  for (const directory of dataDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function createStore() {
  const directory = await mkdtemp(join(tmpdir(), 'devtask-agent-config-'))
  dataDirectories.push(directory)
  return new AppSettingsStore(directory)
}

describe('maskApiKey', () => {
  it('redacts long, short, and tiny keys without ever exposing plaintext', () => {
    const longKey = 'cb_live_1234567890abcdef'
    const longMask = maskApiKey(longKey)
    expect(longMask).toBe('cb_l****cdef')
    expect(longMask).not.toContain(longKey)

    const shortKey = 'abcd12'
    const shortMask = maskApiKey(shortKey)
    expect(shortMask).toBe('ab****12')
    expect(shortMask).not.toContain(shortKey)

    expect(maskApiKey('xyz')).toBe('****')
    expect(maskApiKey('   ')).toBe('')
  })
})

describe('resolveAgentConfig', () => {
  it('defaults internetEnv to internal and maxTurns when both store and env are empty', async () => {
    const store = await createStore()
    const resolved = await resolveAgentConfig(store, {})

    expect(resolved.hasApiKey).toBe(false)
    expect(resolved.apiKey).toBeUndefined()
    expect(resolved.apiKeyMask).toBeUndefined()
    expect(resolved.apiKeySource).toBe('none')
    expect(resolved.internetEnv).toBe('internal')
    expect(resolved.model).toBeUndefined()
    expect(resolved.maxTurns).toBe(20)
  })

  it('reads CODEBUDDY_INTERNET_ENVIRONMENT/MODEL/MAX_TURNS from env when store is unset, but never reads CODEBUDDY_API_KEY from env', async () => {
    const store = await createStore()
    const resolved = await resolveAgentConfig(store, {
      CODEBUDDY_API_KEY: 'cb_env_secret_987654',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'ioa',
      CODEBUDDY_MODEL: 'claude-sonnet-4',
      CODEBUDDY_MAX_TURNS: '35',
    })

    expect(resolved.hasApiKey).toBe(false)
    expect(resolved.apiKey).toBeUndefined()
    expect(resolved.apiKeySource).toBe('none')
    expect(resolved.apiKeyMask).toBeUndefined()
    expect(resolved.internetEnv).toBe('ioa')
    expect(resolved.model).toBe('claude-sonnet-4')
    expect(resolved.maxTurns).toBe(35)
  })

  it('reads CodeBuddykey from app_settings and ignores env CODEBUDDY_API_KEY', async () => {
    const store = await createStore()
    await store.set('agentApiKey', 'cb_db_secret_abcdef')
    await store.set('agentInternetEnv', 'internal')
    await store.set('agentModel', 'claude-opus-4')
    await store.set('agentMaxTurns', '42')

    const resolved = await resolveAgentConfig(store, {
      CODEBUDDY_API_KEY: 'cb_env_secret_987654',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'overseas-env',
      CODEBUDDY_MODEL: 'claude-sonnet-4',
      CODEBUDDY_MAX_TURNS: '10',
    })

    expect(resolved.apiKey).toBe('cb_db_secret_abcdef')
    expect(resolved.apiKeySource).toBe('settings')
    expect(resolved.apiKeyMask).toBe('cb_d****cdef')
    expect(resolved.internetEnv).toBe('internal')
    expect(resolved.model).toBe('claude-opus-4')
    expect(resolved.maxTurns).toBe(42)
    expect(resolved.storedMaxTurns).toBe(42)
  })

  it('treats explicitly saved empty agentInternetEnv as overseas (empty string) without reverting to internal or env', async () => {
    const store = await createStore()
    await store.set('agentInternetEnv', '')

    const resolved = await resolveAgentConfig(store, {
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
    })

    expect(resolved.internetEnv).toBe('')
  })

  it('does not fall back to env API key when stored agentApiKey was cleared to empty string', async () => {
    const store = await createStore()
    await store.set('agentApiKey', '')

    const resolved = await resolveAgentConfig(store, {
      CODEBUDDY_API_KEY: 'cb_env_fallback_1234',
    })

    expect(resolved.hasApiKey).toBe(false)
    expect(resolved.apiKey).toBeUndefined()
    expect(resolved.apiKeySource).toBe('none')
  })

  it('defaults thinkingMode to adaptive, falls back to CODEBUDDY_AGENT_THINKING, and prioritizes app_settings.agentThinkingMode', async () => {
    const store = await createStore()

    // 默认 adaptive
    const defaultResolved = await resolveAgentConfig(store, {})
    expect(defaultResolved.thinkingMode).toBe('adaptive')

    // 仅环境变量生效
    const envResolved = await resolveAgentConfig(store, {
      CODEBUDDY_AGENT_THINKING: 'disabled',
    })
    expect(envResolved.thinkingMode).toBe('disabled')

    // 配置表优先于环境变量
    await store.set('agentThinkingMode', 'adaptive')
    const settingsResolved = await resolveAgentConfig(store, {
      CODEBUDDY_AGENT_THINKING: 'disabled',
    })
    expect(settingsResolved.thinkingMode).toBe('adaptive')

    // 非法值回退默认 adaptive
    await store.set('agentThinkingMode', 'not-a-mode')
    const invalidResolved = await resolveAgentConfig(store, {})
    expect(invalidResolved.thinkingMode).toBe('adaptive')
  })
})
