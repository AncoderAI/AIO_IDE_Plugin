(function () {
  'use strict'

  const agents = new Map([['OMP', 'omp'], ['Claude Code', 'claude'], ['Codex', 'codex']])
  const copy = () => document.documentElement.lang.startsWith('zh')
    ? {
        install: '一键安装 CLI', installing: '正在安装…', installed: 'CLI 已检测。首次运行时请按提示登录或配置模型。',
        undetected: '安装程序已结束。请重启 VS Code 后重新检测 CLI。',
        configure: 'LLM 设置', save: '保存到 CLI 配置', open: '在编辑器中打开原文件',
        url: 'URL', model: 'Model ID', key: 'Key', keySaved: '已保存，留空以保留原密钥',
        saved: '已保存。请打开新的 CLI 会话。', noContent: '尚未配置 URL 和 Model ID。',
        configFile: '用户配置文件', ompExisting: '这个配置文件已存在，尚未添加 AIO 专用模型。可打开原文件查看其他模型。',
        content: '相关配置（密钥已隐藏）', ompHint: '填写 OpenAI 兼容接口的基础地址。保存后可在 OMP 中通过 /model 选择该模型。',
        claudeHint: '填写 Anthropic 兼容服务的基础地址。通过自定义地址连接时使用 Bearer Key。',
      }
    : {
        install: 'Install CLI', installing: 'Installing…', installed: 'CLI detected. Follow the CLI prompts to sign in or configure a model.',
        undetected: 'The installer finished. Restart VS Code and run detection again.',
        configure: 'LLM settings', save: 'Save to CLI config', open: 'Open original file in editor',
        url: 'URL', model: 'Model ID', key: 'Key', keySaved: 'Saved. Leave blank to keep the current key.',
        saved: 'Saved. Start a new CLI session to apply it.', noContent: 'URL and Model ID have not been configured.',
        configFile: 'User configuration file', ompExisting: 'This file exists and has no AIO-managed model. Open the original file to see other models.',
        content: 'Relevant configuration (key hidden)', ompHint: 'Enter an OpenAI-compatible base URL. Use /model in OMP to select the saved model.',
        claudeHint: 'Enter an Anthropic-compatible base URL. A custom URL uses Bearer authentication.',
      }
  const request = (channel, ...args) => window.__TAURI__.core.invoke('desktop_request', { channel: 'aio-cli:' + channel, args })
  const create = (tag, value) => {
    const element = document.createElement(tag)
    if (value) element.textContent = value
    return element
  }
  const button = (label, type = 'button') => {
    const control = create('button', label)
    control.type = type
    control.className = 'button button--compact'
    return control
  }
  const status = (label, failure = false) => {
    const value = create('p', label)
    value.setAttribute('role', failure ? 'alert' : 'status')
    value.className = failure ? 'settings-error' : 'settings-status'
    return value
  }
  const errorLabel = error => error instanceof Error ? error.message : String(error)

  function configureForm(agent, words) {
    const section = create('details')
    section.className = 'aio-cli-config'
    const summary = create('summary', words.configure)
    const hint = create('p', agent === 'omp' ? words.ompHint : words.claudeHint)
    const form = create('form')
    form.className = 'aio-cli-config__fields'
    const fields = Object.fromEntries(['url', 'model', 'key'].map(field => {
      const label = create('label')
      const input = create('input')
      label.append(create('span', words[field]), input)
      input.type = field === 'key' ? 'password' : field === 'url' ? 'url' : 'text'
      input.autocomplete = 'off'
      input.required = true
      input.spellcheck = false
      form.append(label)
      return [field, input]
    }))
    const save = button(words.save, 'submit')
    const filePath = create('code')
    const open = button(words.open)
    const documentView = create('div')
    const output = create('div')
    const contents = create('pre')
    documentView.className = 'aio-cli-config__preview'
    documentView.append(create('p', words.configFile), filePath, open, create('p', words.content), contents)
    form.append(save)
    section.append(summary, hint, form, documentView, output)

    let loaded = false
    let busy = false
    save.disabled = true
    open.disabled = true
    const show = value => {
      loaded = true
      fields.url.value = value.url
      fields.model.value = value.model
      fields.key.value = ''
      fields.key.required = !value.hasKey
      fields.key.placeholder = value.hasKey ? words.keySaved : ''
      filePath.textContent = value.path
      contents.textContent = value.contents || (agent === 'omp' && value.exists ? words.ompExisting : words.noContent)
      open.disabled = !value.exists
      save.disabled = false
    }
    section.addEventListener('toggle', async () => {
      if (!section.open || loaded || busy) return
      busy = true
      try { show(await request('profile', agent)) }
      catch (error) { output.replaceChildren(status(errorLabel(error), true)) }
      finally { busy = false }
    })
    form.addEventListener('submit', async event => {
      event.preventDefault()
      if (busy || !form.reportValidity()) return
      busy = true
      save.disabled = true
      const settings = Object.fromEntries(Object.entries(fields).map(([field, input]) => [field, input.value]))
      fields.key.value = ''
      try {
        show(await request('save-profile', agent, settings))
        output.replaceChildren(status(words.saved))
      } catch (error) { output.replaceChildren(status(errorLabel(error), true)) }
      finally { busy = false; save.disabled = false }
    })
    open.addEventListener('click', async () => {
      try { await request('open-config', agent) }
      catch (error) { output.replaceChildren(status(errorLabel(error), true)) }
    })
    return section
  }

  function mount() {
    const group = document.querySelector('section[aria-labelledby="coding-cli-plugins-heading"]')
    if (!group) return
    for (const row of group.querySelectorAll('.runtime-card')) {
      if (row.querySelector('.aio-cli-setup')) continue
      const agent = agents.get(row.querySelector('strong')?.textContent.trim())
      if (!agent) continue
      const words = copy()
      const controls = create('div')
      controls.className = 'aio-cli-setup'
      const install = button(words.install)
      const feedback = create('div')
      install.dataset.aioInstallCli = agent
      install.addEventListener('click', async () => {
        install.disabled = true
        install.textContent = words.installing
        try {
          const { available } = await request('install', agent)
          feedback.replaceChildren(status(available ? words.installed : words.undetected, !available))
          if (available) group.querySelector('.settings-group__heading button')?.click()
        } catch (error) { feedback.replaceChildren(status(errorLabel(error), true)) }
        finally { install.disabled = false; install.textContent = words.install }
      })
      controls.append(install, feedback)
      if (agent !== 'codex') controls.append(configureForm(agent, words))
      row.append(controls)
    }
  }

  const start = () => {
    new MutationObserver(mount).observe(document.body, { childList: true, subtree: true })
    mount()
  }
  if (document.body) start()
  else document.addEventListener('DOMContentLoaded', start, { once: true })
})()
