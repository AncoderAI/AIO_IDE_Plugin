'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const run = promisify(execFile)

const RECIPES = Object.freeze({
  omp: ['https://omp.sh/install.ps1', 'https://omp.sh/install', '/bin/sh'],
  claude: ['https://claude.ai/install.ps1', 'https://claude.ai/install.sh', '/bin/bash'],
  codex: ['https://chatgpt.com/codex/install.ps1', 'https://chatgpt.com/codex/install.sh', '/bin/sh'],
})
const supportsProfile = agent => agent === 'omp' || agent === 'claude'
const MANAGED_PROVIDER = 'aio-custom'
const MASK = '********'

function parseProfile(value) {
  const { url, model, key } = value || {}
  if (typeof url !== 'string' || url.length > 2048 || /\s/.test(url.trim())) throw new Error('Enter a valid API base URL.')
  let endpoint
  try { endpoint = new URL(url.trim()) } catch { throw new Error('Enter a valid API base URL.') }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Use an HTTP or HTTPS API base URL without embedded credentials, query, or fragment.')
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,255}$/.test(model.trim())) throw new Error('Enter a valid model ID.')
  if (typeof key !== 'string' || !key.trim() || key.length > 4096 || /[\x00-\x1f\x7f]/.test(key)) throw new Error('Enter a valid API key.')
  return { url: endpoint.href.replace(/\/$/, ''), model: model.trim(), key: key.trim() }
}

function configPath(agent, home = os.homedir(), environment = process.env) {
  if (!supportsProfile(agent)) throw new Error('Select OMP or Claude Code.')
  if (agent === 'claude') {
    const directory = environment.CLAUDE_CONFIG_DIR?.trim()
    return path.join(directory && path.isAbsolute(directory) ? directory : path.join(home, '.claude'), 'settings.json')
  }
  const root = path.join(home, environment.PI_CONFIG_DIR || '.omp')
  const profile = (environment.OMP_PROFILE ?? environment.PI_PROFILE ?? '').trim().toLowerCase()
  if (profile && profile !== 'default') {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(profile)) throw new Error('The active OMP profile name is invalid.')
    return path.join(root, 'profiles', profile, 'agent', 'models.yml')
  }
  const custom = environment.PI_CODING_AGENT_DIR?.trim()
  return path.join(custom && path.isAbsolute(custom) ? custom : path.join(root, 'agent'), 'models.yml')
}

async function resolveConfigPath(agent, options = {}) {
  const filename = configPath(agent, options.home, options.environment)
  if (agent !== 'omp') return filename
  try { await fs.stat(filename); return filename }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const alternate = path.join(path.dirname(filename), 'models.yaml')
  try { await fs.stat(alternate); return alternate }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  return filename
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseObject(text) {
  if (!text.trim()) return {}
  let value
  try { value = JSON.parse(text) } catch { throw new Error('The existing settings JSON is invalid. No changes were written.') }
  if (!record(value)) throw new Error('The existing settings file must contain an object.')
  return value
}

function managedOmpLine(text) {
  return text.split(/\r?\n/).find(line => /^ +aio-custom: \{.*\} # Managed by AIO$/.test(line))
}

function ompProvider({ url, model, key }) {
  return { api: 'openai-completions', baseUrl: url, apiKey: key, models: [{ id: model, name: model }] }
}

function readOmp(text) {
  const line = managedOmpLine(text)
  let value
  try {
    value = line ? JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1))
      : text.trim().startsWith('{') ? parseObject(text).providers?.[MANAGED_PROVIDER] : undefined
  } catch { return {} }
  return { url: value?.baseUrl, model: value?.models?.[0]?.id, key: value?.apiKey }
}

function readClaude(text) {
  const value = parseObject(text)
  return { url: value.env?.ANTHROPIC_BASE_URL, model: value.model || value.env?.ANTHROPIC_MODEL,
    key: value.env?.ANTHROPIC_AUTH_TOKEN || value.env?.ANTHROPIC_API_KEY }
}

function updateOmp(text, profile) {
  const provider = ompProvider(profile)
  if (text.trim().startsWith('{')) {
    const data = parseObject(text)
    if (data.providers !== undefined && !record(data.providers)) throw new Error('Existing OMP providers must be a mapping.')
    return JSON.stringify({ ...data, providers: { ...data.providers, [MANAGED_PROVIDER]: provider } }, null, 2) + '\n'
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const headers = lines.flatMap((line, index) => /^(?:providers|["']providers["']):/.test(line) ? [index] : [])
  if (headers.length > 1 || lines.some(line => /^\.\.\.(?:\s|$)/.test(line))
    || lines.filter(line => /^---(?:\s|$)/.test(line)).length > 1) throw new Error('The OMP YAML has multiple documents or provider mappings. No changes were written.')
  if (!headers.length) {
    if (lines.some(line => /^\s*providers\s+:|^\s*["']providers["']\s+:/.test(line))) throw new Error('The OMP providers mapping uses an unsupported format.')
    return (text && !text.endsWith('\n') ? text + eol : text)
      + 'providers:' + eol + '  ' + MANAGED_PROVIDER + ': ' + JSON.stringify(provider) + ' # Managed by AIO' + eol
  }
  const index = headers[0]
  if (!/^(?:providers|["']providers["']):\s*(?:\{\}\s*)?(?:#.*)?$/.test(lines[index])) {
    throw new Error('Use a block-style providers mapping in models.yml before updating it from AIO.')
  }
  lines[index] = lines[index].replace(/:\s*\{\}(?=\s*(?:#|$))/, ':')
  let end = index + 1
  while (end < lines.length && (!lines[end].trim() || /^\s+#/.test(lines[end]) || /^ +\S/.test(lines[end]))) end++
  const body = lines.slice(index + 1, end)
  const children = body.filter(line => /^ +[^#\s]/.test(line))
  const indent = children.length ? Math.min(...children.map(line => /^ +/.exec(line)[0].length)) : 2
  const updated = ' '.repeat(indent) + MANAGED_PROVIDER + ': ' + JSON.stringify(provider) + ' # Managed by AIO'
  const entryPattern = /^(?:aio-custom|["']aio-custom["']) *:/
  const existing = body.findIndex(line => /^ +/.exec(line)?.[0].length === indent && entryPattern.test(line.trimStart()))
  if (existing >= 0) {
    if (body[existing] !== managedOmpLine(text)) throw new Error('The aio-custom provider already exists outside AIO management. No changes were written.')
    lines[index + 1 + existing] = updated
  } else {
    lines.splice(index + 1, 0, updated)
  }
  return lines.join(eol)
}

function claudeSettings(text, { url, model, key }) {
  const data = parseObject(text)
  if (data.env !== undefined && !record(data.env)) throw new Error('The existing Claude settings env must be an object.')
  const direct = new URL(url).hostname === 'api.anthropic.com'
  return { ...data, model, env: {
    ...data.env, ANTHROPIC_BASE_URL: url, ANTHROPIC_MODEL: model,
    ANTHROPIC_API_KEY: direct ? key : '', ANTHROPIC_AUTH_TOKEN: direct ? '' : key,
  } }
}

async function readText(filename) {
  try { return (await fs.readFile(filename, 'utf8')).replace(/^\uFEFF/, '') }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
}

async function publicProfile(agent, options = {}) {
  const filename = await resolveConfigPath(agent, options)
  const text = await readText(filename)
  let profile
  try { profile = agent === 'claude' ? readClaude(text || '') : readOmp(text || '') }
  catch { profile = {} }
  const { key } = profile
  let url = ''
  try {
    const parsed = new URL(profile.url)
    if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password
      && !parsed.search && !parsed.hash) url = parsed.href.replace(/\/$/, '')
  } catch {}
  const model = typeof profile.model === 'string' ? profile.model : ''
  // Never expose credentials or unrelated file contents to the webview.
  const contents = url && model ? agent === 'claude'
    ? JSON.stringify(claudeSettings('', { url, model, key: key ? MASK : '' }), null, 2)
    : 'providers:\n  ' + MANAGED_PROVIDER + ': ' + JSON.stringify(ompProvider({ url, model, key: key ? MASK : '' }), null, 2).replace(/\n/g, '\n  ')
    : ''
  return { path: filename, exists: text !== undefined, url: url || '', model: model || '', hasKey: Boolean(key), contents }
}

async function saveProfile(agent, input, options = {}) {
  const filename = await resolveConfigPath(agent, options)
  const target = await fs.realpath(filename).catch(error => {
    if (error.code === 'ENOENT') return filename
    throw error
  })
  const original = await readText(target)
  // Preserve legacy OMP models when neither YAML filename has been created.
  const legacy = agent === 'omp' && original === undefined ? await readText(path.join(path.dirname(target), 'models.json')) : undefined
  const text = original ?? legacy ?? ''
  const previous = agent === 'claude' ? readClaude(text) : readOmp(text)
  const profile = parseProfile({ url: input?.url, model: input?.model, key: input?.key || previous.key })
  const next = agent === 'claude' ? JSON.stringify(claudeSettings(text, profile), null, 2) + '\n' : updateOmp(text, profile)
  await fs.mkdir(path.dirname(target), { recursive: true })
  const temporary = path.join(path.dirname(target), '.aio-' + randomUUID() + '.tmp')
  try {
    await fs.writeFile(temporary, next, { mode: 0o600, flag: 'wx' })
    if (await readText(target) !== original) throw new Error('The settings file changed. Reopen the menu and retry.')
    await fs.rename(temporary, target)
  } finally {
    await fs.unlink(temporary).catch(() => undefined)
  }
  return publicProfile(agent, options)
}

async function runInstaller(agent, { exec = run, platform = process.platform, home = os.homedir(), environment = process.env } = {}) {
  if (!Object.hasOwn(RECIPES, agent) || !['win32', 'darwin', 'linux'].includes(platform)) throw new Error('Automatic CLI installation is unavailable.')
  const [windowsUrl, unixUrl, unixShell] = RECIPES[agent]
  const windows = platform === 'win32'
  const system = path.win32.join(environment.SystemRoot || 'C:\\Windows', 'System32')
  const env = Object.fromEntries(Object.entries(environment).filter(([name]) => /^(path|home|userprofile|username|homedrive|homepath|localappdata|appdata|programfiles(?:\(x86\))?|programdata|systemroot|windir|comspec|pathext|temp|tmp|tmpdir|https?_proxy|no_proxy)$/i.test(name)))
  if (agent === 'codex') env.CODEX_NON_INTERACTIVE = '1'
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'aio-cli-install-'))
  const script = path.join(directory, windows ? 'install.ps1' : 'install.sh')
  const options = { cwd: home, env, timeout: 60_000, maxBuffer: 512 * 1024, windowsHide: true }
  try {
    await exec(windows ? path.win32.join(system, 'curl.exe') : '/usr/bin/curl', [
      '--disable', '--fail', '--silent', '--show-error', '--location', '--max-redirs', '5',
      '--proto', '=https', '--proto-redir', '=https', '--max-filesize', '262144', '--output', script, windows ? windowsUrl : unixUrl,
    ], options)
    const shell = windows ? path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe') : unixShell
    await exec(shell, windows
      ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script]
      : [script], { ...options, timeout: 240_000 })
  } catch {
    throw new Error('The official installer did not finish. Check network access and retry, or install from the provider’s website.')
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined)
  }
}

module.exports = { configPath, parseProfile, publicProfile, resolveConfigPath, runInstaller, saveProfile, supportsProfile }
