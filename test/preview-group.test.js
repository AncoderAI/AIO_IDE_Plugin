'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { WorkbenchHost, renderWorkbenchHtml } = require('../src/workbench')

function setup(groups) {
  const actions = []
  const panel = { active: true, viewColumn: 1, reveal(column) { actions.push(['reveal', column]) } }
  let notify
  const tabs = {
    all: groups,
    onDidChangeTabGroups() { return { dispose() {} } },
    onDidChangeTabs(listener) {
      notify = listener
      return { dispose() {} }
    },
    async close(group) {
      actions.push(['close', group.viewColumn])
      tabs.all = tabs.all.filter(candidate => candidate !== group)
    },
  }
  const writes = []
  const host = new WorkbenchHost({
    commands: { executeCommand: async command => {
      if (command === 'vscode.getEditorLayout') return { orientation: 0 }
      if (command === 'workbench.action.moveEditorToRightGroup') tabs.all.push({ viewColumn: 2, tabs: [] })
      actions.push(command)
    } },
    ViewColumn: { Active: -1 },
    Uri: { file: String },
    window: {
      tabGroups: tabs,
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      createWebviewPanel: (_type, _title, column) => { actions.push(['create', column]); return panel },
    },
  }, { extensionPath: '.', globalState: { update: async (...args) => writes.push(args) } })
  return { host, panel, tabs, actions, writes, notify: opened => notify({ opened }) }
}

test('empty startup creates one AIO tab without opening an editor group or changing the sidebar', async () => {
  const { host, actions } = setup([{ viewColumn: 1, tabs: [] }])
  await host.createWorkbenchPanel('.')
  assert.deepEqual(actions, [['create', 1]])
})

test('startup reuses an empty pair left by older preview versions', async () => {
  const { host, actions } = setup([{ viewColumn: 1, tabs: [] }, { viewColumn: 2, isActive: true, tabs: [] }])
  await host.createWorkbenchPanel('.')
  assert.deepEqual(actions, [['close', 1], ['create', 2]])
})

test('existing single editor gets an AIO group on the right', async () => {
  const { host, actions } = setup([{ viewColumn: 1, tabs: [{}] }])
  await host.createWorkbenchPanel('.')
  assert.deepEqual(actions, ['workbench.action.newGroupRight', ['create', -1], 'workbench.action.lockEditorGroup'])
})

test('multiple occupied groups are neither reoriented nor locked', async () => {
  const { host, actions } = setup([{ viewColumn: 1, tabs: [{}] }, { viewColumn: 2, tabs: [{}] }])
  await host.createWorkbenchPanel('.')
  assert.deepEqual(actions, [['create', 2]])
})

test('first file opened with AIO alone keeps its editor group on the left', async () => {
  const group = { viewColumn: 1, tabs: [] }
  const { host, panel, actions, notify } = setup([group])
  host.panel = await host.createWorkbenchPanel('.')
  const aio = { group, input: { viewType: 'mainThreadWebview-aio.workbench' } }
  group.tabs.push(aio)
  notify([aio])
  assert.deepEqual(actions, [['create', 1]])
  const file = { group, input: { uri: {} } }
  group.tabs.push(file)
  notify([file])
  notify([file])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.panel, panel)
  assert.deepEqual(actions, [['create', 1], ['reveal', 1], 'workbench.action.moveEditorToRightGroup',
    'workbench.action.lockEditorGroup', 'workbench.action.focusFirstEditorGroup'])
})

test('only valid visibility updates from the current panel are persisted', async () => {
  const { host, panel, writes } = setup([])
  host.panel = panel
  host.service = {}
  const send = (visible, sender = panel) => host.handleMessage({ type: 'aio:sidebar-visibility', visible }, sender)
  await send('false')
  await send(false, {})
  await send(false)
  await send(true)
  assert.deepEqual(writes, [['workbench.sidebarVisible', false], ['workbench.sidebarVisible', true]])
  const html = (value) => renderWorkbenchHtml('<head></head>', { cspSource: 'test' }, '/', '/bridge', undefined,
    undefined, undefined, undefined, value)
  assert.match(html(), /name="aio-sidebar-visible" content="true"/)
  assert.match(html(false), /name="aio-sidebar-visible" content="false"/)
})
