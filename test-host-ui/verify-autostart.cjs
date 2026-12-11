'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

async function installVsix(code, vsix, profileArguments) {
  const directory = path.dirname(code);
  const candidates = [directory, ...(await fs.readdir(directory)).filter(name => /^[0-9a-f]{8,}$/i.test(name)).map(name => path.join(directory, name))];
  for (const candidate of candidates) {
    const cli = path.join(candidate, 'resources/app/out/cli.js');
    if (!(await fs.stat(cli).catch(() => null))?.isFile()) continue;
    execFileSync(code, [cli, ...profileArguments, '--install-extension', vsix], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 60000,
    });
    return;
  }
  throw new Error('VS Code CLI entry point missing beside ' + code);
}

async function waitFor(predicate, description, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + description);
}

async function workbenchSurface(app, startedAt) {
  return waitFor(async () => {
    for (const page of app.windows().filter(window => !window.isClosed()).reverse()) {
      for (const frame of page.frames()) {
        const report = await frame.evaluate(async () => {
          if (!window.__TAURI__ || !document.querySelector('#root')?.innerText.trim()) return undefined;
          return { text: document.querySelector('#root').innerText.slice(0, 120) };
        }).catch(() => undefined);
        if (report) return { page, frame, report, visibleMs: Math.round(performance.now() - startedAt) };
      }
    }
  }, 'automatically opened AIO workbench');
}

async function verifySingleWorkbench(surface, testRightCorrection = false) {
  const editorGroups = surface.page.locator('.part.editor .editor-group-container');
  const aioIsRightmost = () => editorGroups.evaluateAll(groups => {
    const positions = groups.map(group => ({ x: group.getBoundingClientRect().x, aio: /AIO (工作台|Workbench)/i.test(group.textContent) }));
    const aio = positions.find(position => position.aio);
    return Boolean(aio && aio.x === Math.max(...positions.map(position => position.x)));
  });
  const initialCount = await editorGroups.count();
  assert.ok(initialCount >= 1 && initialCount <= 2);
  const frames = [];
  for (const frame of surface.page.frames()) {
    if (await frame.evaluate(() => Boolean(window.__TAURI__ && document.querySelector('#root'))).catch(() => false)) frames.push(frame);
  }
  assert.equal(frames.length, 1, 'AIO autostart created more than one workbench Webview.');
  const tabs = surface.page.locator('.tabs-container .tab').filter({ hasText: /AIO (工作台|Workbench)/i });
  assert.equal(await tabs.count(), 1, 'AIO autostart created more than one editor tab.');
  assert.equal(await aioIsRightmost(), true,
    'AIO workbench was not in the rightmost editor group.');
  if (testRightCorrection) {
    await tabs.click();
    await surface.page.keyboard.press('Control+K');
    await surface.page.keyboard.press('Control+\\');
    await waitFor(async () => (await editorGroups.count()) === initialCount + 1 && await aioIsRightmost(),
    'AIO to move right after creating another editor group');
  }
  assert.ok(surface.report.text.includes('AIO') || /项目|Projects/i.test(surface.report.text), 'AIO React workbench did not render.');
}

async function launch(_electron, code, profile, extensions, workspace) {
  const args = ['--new-window', '--disable-workspace-trust', '--disable-updates', '--skip-welcome', '--skip-release-notes',
    `--user-data-dir=${profile}`, `--extensions-dir=${extensions}`];
  if (workspace) args.push(workspace);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return _electron.launch({ executablePath: code, env, timeout: 60000, args });
}

async function chooseLanguage(frame, current, next) {
  if (await frame.locator('.aio-panel-toggle-left').getAttribute('aria-expanded') === 'false') await frame.locator('.aio-panel-toggle-left').click();
  await frame.locator('.sidebar').getByText(current === 'en' ? 'Settings' : '设置', { exact: true }).last().click();
  await frame.locator('.settings-nav').getByText(current === 'en' ? 'Appearance' : '外观', { exact: true }).click();
  const selector = frame.locator('select').filter({ has: frame.locator('option[value="zh-CN"]') });
  await selector.selectOption(next);
  await frame.waitForFunction(locale => document.documentElement.lang === locale, next);
  await frame.getByRole('button', { name: next === 'en' ? /^(Show|Hide) sidebar$/ : /^(显示|收起)左侧栏$/ }).waitFor();
  await waitFor(() => frame.evaluate(async locale => {
    const settings = await window.__TAURI__.core.invoke('desktop_request', { channel: 'settings:get', args: [] });
    return settings.locale === locale;
  }, next), 'saved language');
}

async function setWorkbenchAutostart(frame, language, enabled) {
  const chinese = language === 'zh-CN';
  if (await frame.locator('.aio-panel-toggle-left').getAttribute('aria-expanded') === 'false') await frame.locator('.aio-panel-toggle-left').click();
  await frame.locator('.sidebar').getByText(chinese ? '设置' : 'Settings', { exact: true }).last().click();
  await frame.locator('.settings-nav').getByText(chinese ? '常规' : 'General', { exact: true }).click();
  const label = chinese ? '启动 VS Code 时打开 AIO 工作台' : 'Open AIO Workbench when VS Code starts';
  const toggle = frame.locator('.settings-toggle').filter({ hasText: label });
  const input = toggle.locator('input[type="checkbox"]');
  await input.waitFor();
  assert.equal(await input.isChecked(), !enabled, 'Unexpected initial workbench startup setting.');
  await toggle.click();
  await waitFor(() => input.isChecked().then(value => value === enabled), 'workbench startup toggle');
  await waitFor(() => frame.evaluate(async value => {
    const settings = await window.__TAURI__.core.invoke('desktop_request', { channel: 'settings:get', args: [] });
    return settings.launchAtLogin === value;
  }, enabled), 'saved workbench startup setting');
}

async function runWindow(_electron, code, profile, extensions, workspace, testRightCorrection = false, language, startupSetting) {
  const startedAt = performance.now();
  const app = await launch(_electron, code, profile, extensions, workspace);
  try {
    await app.firstWindow({ timeout: 60000 });
    const surface = await workbenchSurface(app, startedAt);
    await verifySingleWorkbench(surface, testRightCorrection);
    if (language) {
      await surface.frame.waitForFunction(locale => document.documentElement.lang === locale, language);
      await chooseLanguage(surface.frame, language, language === 'en' ? 'zh-CN' : 'en');
    }
    if (startupSetting !== undefined) {
      const currentLanguage = language === 'en' ? 'zh-CN' : 'en';
      await setWorkbenchAutostart(surface.frame, currentLanguage, startupSetting);
    }
    const meta = await surface.frame.evaluate(() => window.__TAURI__.core.invoke('desktop_request', { channel: 'app:get-meta', args: [] }));
    if (testRightCorrection) {
      const tabs = surface.page.locator('.tabs-container .tab').filter({ hasText: /AIO (工作台|Workbench)/i });
      await tabs.click({ button: 'middle' });
      await tabs.waitFor({ state: 'detached' });
      await surface.page.locator('.activitybar').getByRole('tab', { name: /^AIO\b/i }).click();
      await workbenchSurface(app, startedAt);
      assert.equal(await tabs.count(), 1, 'Activity icon must open one full workbench.');
      await surface.page.locator('.part.sidebar .explorer-viewlet').waitFor({ state: 'visible' });
      assert.equal(await surface.page.locator('.part.sidebar').getByText(/^(Coding Agents|编程智能体)$/).count(), 0);
    }
    return { version: meta.version, visibleMs: surface.visibleMs, readyMs: Math.round(performance.now() - startedAt) };
  } finally {
    await app.close();
  }
}

async function main() {
  const upstream = process.env.AIO_SOURCE || path.resolve(__dirname, '../../AIO');
  const { _electron } = createRequire(path.join(upstream, 'package.json'))('playwright');
  const code = process.env.VSCODE_EXECUTABLE_PATH;
  if (!code || !path.isAbsolute(code)) throw new Error('Set VSCODE_EXECUTABLE_PATH to Code.exe.');
  const vsix = path.resolve(process.argv[2] || path.join(__dirname, '../dist/aio-ide.vsix'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aio-autostart-'));
  const project = path.join(root, '首次项目');
  const profile = path.join(root, 'profile');
  const extensions = path.join(root, 'extensions');
  await Promise.all([fs.mkdir(project), fs.mkdir(path.join(profile, 'User'), { recursive: true })]);
  await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({ 'window.restoreWindows': 'none' }));
  await installVsix(code, vsix, [`--user-data-dir=${profile}`, `--extensions-dir=${extensions}`]);
  try {
    const first = await runWindow(_electron, code, profile, extensions, project, false, 'zh-CN');
    const restart = await runWindow(_electron, code, profile, extensions, project, false, 'en', false);
    const app = await launch(_electron, code, profile, extensions, project);
    try {
      const page = await app.firstWindow();
      const icon = page.locator('.activitybar').getByRole('tab', { name: /^AIO\b/i });
      await icon.waitFor();
      const tabs = page.locator('.tabs-container .tab').filter({ hasText: /AIO (工作台|Workbench)/i });
      await new Promise(resolve => setTimeout(resolve, 5000));
      assert.equal(await tabs.count(), 0, 'Disabled autostart still opened AIO');
      await icon.click();
      const surface = await workbenchSurface(app, performance.now());
      assert.equal(await tabs.count(), 1, 'Manual open must still work');
      await setWorkbenchAutostart(surface.frame, 'zh-CN', true);
    } finally { await app.close(); }
    const empty = await runWindow(_electron, code, profile, extensions, undefined, true);
    assert.equal(first.version, restart.version);
    assert.equal(restart.version, empty.version);
    process.stdout.write(JSON.stringify({ version: first.version, firstLaunch: first, restart, emptyWindow: empty, duplicateTabs: 0 }) + '\n');
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
