'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { configPath, publicProfile, resolveConfigPath, runInstaller, saveProfile } = require('../src/cli-setup')
const { WorkbenchHost } = require('../src/workbench')

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aio-cli-setup-test-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return { home, environment: {} }
}

test('configuration follows the active account, root and OMP profile', async t => {
  const { home } = await fixture(t)
  const customAgent = path.join(home, 'custom-agent')
  const env = { PI_CONFIG_DIR: '.custom-omp', PI_CODING_AGENT_DIR: customAgent, PI_PROFILE: 'Legacy' }
  assert.equal(configPath('omp', home, env), path.join(home, '.custom-omp', 'profiles', 'legacy', 'agent', 'models.yml'))
  assert.equal(configPath('omp', home, { ...env, OMP_PROFILE: '' }), path.join(customAgent, 'models.yml'))
  assert.equal(configPath('omp', home, { ...env, OMP_PROFILE: 'Team' }),
    path.join(home, '.custom-omp', 'profiles', 'team', 'agent', 'models.yml'))
  assert.equal(configPath('omp', home, { PI_CONFIG_DIR: '.custom-omp' }), path.join(home, '.custom-omp', 'agent', 'models.yml'))
  assert.equal(configPath('claude', home, {}), path.join(home, '.claude', 'settings.json'))
  assert.equal(configPath('claude', home, { CLAUDE_CONFIG_DIR: path.join(home, 'custom-claude') }),
    path.join(home, 'custom-claude', 'settings.json'))
})

test('OMP loads, opens and updates an existing models.yaml in place', async t => {
  const options = await fixture(t)
  const yml = configPath('omp', options.home, options.environment)
  const yaml = path.join(path.dirname(yml), 'models.yaml')
  await fs.mkdir(path.dirname(yml), { recursive: true })
  await fs.writeFile(yaml, '# preserve these models\nproviders: {}\n')
  assert.equal(await resolveConfigPath('omp', options), yaml)
  assert.equal((await publicProfile('omp', options)).path, yaml)
  assert.equal((await saveProfile('omp', { url: 'https://example.test/v1', model: 'test/model', key: 'dummy' }, options)).path, yaml)
  assert.match(await fs.readFile(yaml, 'utf8'), /^# preserve these models/)
  await assert.rejects(fs.stat(yml), { code: 'ENOENT' })
  await fs.writeFile(yml, 'providers: {}\n')
  assert.equal(await resolveConfigPath('omp', options), yml)
})

test('Claude settings update URL, model and credential without removing other settings', async t => {
  const options = await fixture(t)
  const file = configPath('claude', options.home, options.environment)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, '{"permissions":{"allow":["Read"]},"env":{"UNRELATED":"kept","ANTHROPIC_API_KEY":"old"}}')
  const visible = await saveProfile('claude', { url: 'https://gateway.example/', model: 'team/claude', key: 'dummy-claude-token' }, options)
  const saved = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.deepEqual(saved.permissions, { allow: ['Read'] })
  assert.equal(saved.env.UNRELATED, 'kept')
  assert.equal(saved.env.ANTHROPIC_API_KEY, '')
  assert.equal(saved.env.ANTHROPIC_AUTH_TOKEN, 'dummy-claude-token')
  assert.equal(saved.env.ANTHROPIC_BASE_URL, 'https://gateway.example')
  assert.equal(saved.env.ANTHROPIC_MODEL, 'team/claude')
  assert.equal(saved.model, 'team/claude')
  assert.equal(visible.hasKey, true)
  assert.equal(visible.path, file)
  assert.doesNotMatch(JSON.stringify(visible), /dummy-claude-token|UNRELATED/)
  await saveProfile('claude', { url: visible.url, model: 'other/model', key: '' }, options)
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).env.ANTHROPIC_AUTH_TOKEN, 'dummy-claude-token')
})

test('OMP updates only the managed provider entry and does not expose existing keys', async t => {
  const options = await fixture(t)
  const file = configPath('omp', options.home, options.environment)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const old = '# User comment\nproviders:\n    another:\n      apiKey: dummy-unrelated-token\n'
  await fs.writeFile(file, old)
  const first = await saveProfile('omp', { url: 'https://gateway.example/v1', model: 'team/model', key: 'dummy-omp-key' }, options)
  await saveProfile('omp', { url: first.url, model: 'other/model', key: '' }, options)
  const result = await fs.readFile(file, 'utf8')
  assert.match(result, /# User comment\nproviders:\n    aio-custom:/)
  assert.ok(result.endsWith('    another:\n      apiKey: dummy-unrelated-token\n'))
  assert.equal(result.match(/aio-custom:/g).length, 1)
  assert.match(result, /"baseUrl":"https:\/\/gateway.example\/v1","apiKey":"dummy-omp-key"/)
  assert.match(result, /"id":"other\/model"/)
  const visible = await publicProfile('omp', options)
  assert.equal(visible.model, 'other/model')
  assert.doesNotMatch(JSON.stringify(visible), /dummy-/)
  assert.match(visible.contents, /\*\*\*\*/)
})

test('invalid input and preexisting unmanaged entries leave user files untouched', async t => {
  const options = await fixture(t)
  const file = configPath('omp', options.home, options.environment)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const before = 'providers:\n  aio-custom:\n    custom: true\n'
  await fs.writeFile(file, before)
  await assert.rejects(saveProfile('omp', { url: 'file:///x', model: 'model', key: 'dummy' }, options), /base URL/)
  await assert.rejects(saveProfile('omp', { url: 'https://example.test', model: 'model', key: 'dummy' }, options), /already exists/)
  assert.equal(await fs.readFile(file, 'utf8'), before)
})

test('installer uses fixed official HTTPS URLs and passes no API keys to its child processes', async () => {
  const urls = { omp: 'https://omp.sh/install.ps1', claude: 'https://claude.ai/install.ps1', codex: 'https://chatgpt.com/codex/install.ps1' }
  for (const [agent, url] of Object.entries(urls)) {
    const calls = []
    await runInstaller(agent, {
      exec: async (...args) => calls.push(args), platform: 'win32',
      environment: { SystemRoot: 'C:\\Windows', ANTHROPIC_API_KEY: 'dummy-existing' },
    })
    assert.equal(calls[0][1].at(-1), url)
    assert.match(calls[1][0], /powershell\.exe$/)
    assert.ok(calls[1][1].includes('-File'))
    assert.ok(!('ANTHROPIC_API_KEY' in calls[1][2].env))
  }
  await assert.rejects(runInstaller('invalid'), /unavailable/)
})

test('install action detects the CLI again and enables its AIO entry', async () => {
  const calls = []
  let installed = false
  const host = new WorkbenchHost({
    workspace: { isTrusted: true },
    ProgressLocation: { Notification: 15 },
    window: { createOutputChannel: () => ({}), withProgress: (_options, callback) => callback() },
  }, {}, { runCliInstaller: async id => { installed = true; calls.push(['installer', id]) } })
  const service = { request: async (...args) => {
    calls.push(args)
    return [{ id: 'omp', available: installed, installed: true, enabled: false }]
  } }
  assert.deepEqual(await host.cliSetupRequest('aio-cli:install', ['omp'], service), { available: true })
  assert.deepEqual(calls, [['coding-plugins:list', [true]], ['installer', 'omp'],
    ['coding-plugins:list', [true]], ['coding-plugins:set', ['omp', 'enable']]])
})
