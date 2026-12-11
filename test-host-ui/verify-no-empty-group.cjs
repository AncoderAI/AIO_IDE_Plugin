'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

async function waitFor(predicate, description, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + description);
}

async function installVsix(code, vsix, profileArguments) {
  const directory = path.dirname(code);
  const candidates = [directory, ...(await fs.readdir(directory))
    .filter(name => /^[0-9a-f]{8,}$/i.test(name)).map(name => path.join(directory, name))];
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

async function launch(_electron, code, profileArguments, workspace, cliEnvironment) {
  const env = { ...process.env, ...cliEnvironment };
  delete env.ELECTRON_RUN_AS_NODE;
  return _electron.launch({
    executablePath: code,
    env,
    timeout: 60000,
    args: ['--new-window', '--disable-workspace-trust', '--disable-updates', '--skip-welcome', '--skip-release-notes',
      ...profileArguments, workspace],
  });
}

async function workbenchWindow(app) {
  return waitFor(async () => {
    for (const page of app.windows().filter(window => !window.isClosed()).reverse()) {
      for (const frame of page.frames()) {
        if (await frame.evaluate(() => Boolean(window.__TAURI__ && document.querySelector('.aio-panel-toggle-left') && document.querySelector('#root')?.innerText.trim())).catch(() => false)) {
          return { window: page, surface: frame };
        }
      }
    }
  }, 'AIO workbench');
}

function editorGroups(window) {
  return window.locator('.part.editor .editor-group-container');
}

async function groupReport(window) {
  return editorGroups(window).evaluateAll(groups => groups.map(group => {
    const rect = group.getBoundingClientRect();
    const tabs = [...group.querySelectorAll('.tab')].map(tab => tab.textContent.trim()).filter(Boolean);
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height), tabs };
  }).sort((left, right) => left.x - right.x || left.y - right.y));
}

async function assertOnlyAio(window) {
  await waitFor(async () => (await editorGroups(window).count()) === 1, 'startup to contain only the AIO group');
  const report = await groupReport(window);
  assert.equal(report.length, 1);
  assert.equal(report[0].tabs.some(tab => /AIO (工作台|Workbench)/i.test(tab)), true);
}

async function openFileBesideAio(window, filename) {
  await window.keyboard.press('Control+Shift+E');
  await window.locator('.explorer-folders-view').getByText(filename, { exact: true }).first().click();
  await waitFor(async () => {
    const groups = await groupReport(window);
    return groups.length === 2 && groups[0].tabs.some(name => name.includes(filename)) &&
      groups[1].tabs.some(name => /AIO (工作台|Workbench)/i.test(name));
  }, 'file preview beside AIO (' + filename + ')', 10000).catch(async error => {
    throw new Error(error.message + ': ' + JSON.stringify(await groupReport(window)));
  });
  const report = await groupReport(window);
  assert.equal(report[0].tabs.some(tab => tab.includes(filename)), true, 'File preview must be left of AIO.');
  assert.equal(report[1].tabs.some(tab => /AIO (工作台|Workbench)/i.test(tab)), true, 'AIO must remain rightmost.');
  assert.equal(report.every(group => group.tabs.length > 0), true, 'Opening a file left an empty editor group.');
}

async function exerciseFiles(window, surface, filenames) {
  for (const filename of filenames) {
    await window.evaluate((name) => {
      const trace = { rightFrames: 0, sampledFrames: 0, running: true };
      window.__aioFileTrace = trace;
      const sample = () => {
        if (!trace.running) return;
        const groups = [...document.querySelectorAll('.part.editor .editor-group-container')];
        const hasTab = (group, match) => [...group.querySelectorAll('.tab')].some(tab => match(tab.textContent.trim()));
        const aio = groups.find(group => hasTab(group, label => /AIO (工作台|Workbench)/i.test(label)));
        const file = groups.find(group => hasTab(group, label => label.includes(name)));
        if (file && aio && file !== aio) {
          trace.sampledFrames++;
          if (file.getBoundingClientRect().left > aio.getBoundingClientRect().left + 2) trace.rightFrames++;
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, filename);
    try {
      await openFileBesideAio(window, filename);
      const layout = await assertRestoredLayout(window, filename, 2);
      await assertStableOnHover(surface, window, layout);
      const fileTab = window.locator('.tab').filter({ hasText: filename }).first();
      await fileTab.hover();
      await fileTab.locator('.action-label.codicon-close').click();
      await waitFor(async () => !(await fileTab.count()), 'file tab close');
      await assertOnlyAio(window);
    } finally {
      const trace = await window.evaluate(() => {
        window.__aioFileTrace.running = false;
        return window.__aioFileTrace;
      });
      console.log(JSON.stringify({ file: filename, observedFrames: trace.sampledFrames, framesOnRight: trace.rightFrames }));
      assert.equal(trace.rightFrames, 0, filename + ' appeared to the right of AIO.');
    }
  }
}

async function sidebarState(surface, expanded) {
  const toggle = surface.locator('.aio-panel-toggle-left');
  const sidebar = surface.locator('.app-shell > :is(.auto-hide-panel--sidebar, .sidebar)');
  await waitFor(async () => await toggle.getAttribute('aria-expanded') === String(expanded)
    && await sidebar.isVisible() === expanded, 'saved AIO sidebar state');
  return toggle;
}

async function assertRestoredLayout(window, filename, count) {
  const report = await groupReport(window);
  const isAio = name => /AIO (工作台|Workbench)/i.test(name);
  assert.equal(report.length, count, JSON.stringify(report));
  assert.equal(report.filter(group => group.tabs.some(isAio)).length, 1, JSON.stringify(report));
  assert.equal(report.flatMap(group => group.tabs).filter(isAio).length, 1, JSON.stringify(report));
  assert.ok(report.every(group => group.tabs.length > 0), JSON.stringify(report));
  if (count > 1) {
    const aio = report.find(group => group.tabs.some(isAio));
    const files = report.filter(group => group.tabs.some(name => name.includes(filename)));
    assert.equal(files.length, count - 1, JSON.stringify(report));
    assert.ok(files.every(file => file.x + file.width <= aio.x + 2), JSON.stringify(report));
    if (count === 3) {
      assert.equal(files[0].x, files[1].x, JSON.stringify(report));
      assert.ok(files[0].y + files[0].height <= files[1].y + 2, JSON.stringify(report));
    }
  }
  return report;
}

async function assertStableOnHover(surface, window, report) {
  await surface.locator('.title-toolbar__identity').hover();
  for (let sample = 0; sample < 8; sample++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(await groupReport(window), report, 'Hover changed the editor layout.');
  }
}

async function splitFileDown(window) {
  const file = window.locator('.monaco-editor[data-uri$="/first.txt"]').first();
  await file.click();
  await waitFor(() => file.evaluate(element => element.contains(document.activeElement)), 'focus in the left editor');
  await window.keyboard.press('Control+Shift+P');
  const palette = window.locator('.quick-input-widget input[role=combobox]');
  await palette.fill('>View: Split Editor Down');
  await window.getByRole('option', { name: /Split Editor Down/i }).first().waitFor();
  await window.keyboard.press('Enter');
  await waitFor(async () => await editorGroups(window).count() === 3, 'user-created vertical split');
}

async function verifyCliSetup(surface, environment) {
  const sidebar = surface.locator('.app-shell > :is(.sidebar, .auto-hide-panel--sidebar)');
  const left = surface.locator('.aio-panel-toggle-left');
  if (await left.getAttribute('aria-expanded') === 'false') await left.click();
  await sidebar.getByText(/^(插件|Plugins)$/, { exact: true }).last().click();
  const cards = surface.locator('section[aria-labelledby="coding-cli-plugins-heading"] .runtime-card');
  await waitFor(async () => await cards.locator('[data-aio-install-cli]').count() === 3, 'three CLI install buttons');
  if (environment.OMP_BINARY) {
    const ompCard = cards.filter({ has: surface.getByText('OMP', { exact: true }) });
    await waitFor(async () => await ompCard.getByText(environment.OMP_BINARY, { exact: true }).count() === 1,
      'the installed OMP executable path');
  }
  for (const [agent, label, target, url] of [
    ['omp', 'OMP', path.join(environment.PI_CODING_AGENT_DIR, 'models.yaml'), 'https://gateway.example/v1'],
    ['claude', 'Claude Code', path.join(environment.CLAUDE_CONFIG_DIR, 'settings.json'), 'https://gateway.example'],
  ]) {
    const form = cards.filter({ has: surface.getByText(label, { exact: true }) }).locator('.aio-cli-config');
    await form.locator('summary').click();
    await waitFor(async () => await form.locator('code').textContent() === target, 'configuration path for ' + agent);
    const token = 'dummy-' + agent + '-test-key';
    await form.getByLabel('URL', { exact: true }).fill(url);
    await form.getByLabel('Model ID', { exact: true }).fill('test/' + agent);
    await form.getByLabel('Key', { exact: true }).fill(token);
    assert.equal(await form.getByLabel('Key', { exact: true }).getAttribute('type'), 'password');
    await form.getByRole('button', { name: /Save to CLI config|保存到 CLI 配置/ }).click();
    await waitFor(async () => (await form.locator('pre').textContent()).includes('test/' + agent), 'redacted preview for ' + agent);
    assert.doesNotMatch(await form.locator('pre').textContent(), new RegExp(token));
    assert.equal(await form.getByLabel('Key', { exact: true }).inputValue(), '');
    const data = await fs.readFile(target, 'utf8');
    assert.ok(data.includes(url) && data.includes('test/' + agent) && data.includes(token));
    assert.ok(data.includes('fixture-setting-preserved'));
  }
  await assert.rejects(fs.stat(path.join(environment.PI_CODING_AGENT_DIR, 'models.yml')), { code: 'ENOENT' });
  console.log(JSON.stringify({ cliInstallButtons: 3, nativeConfigFilesVerified: 2, keysMaskedInPreview: true,
    installedOmpPathVerified: Boolean(environment.OMP_BINARY), ompYamlUpdatedInPlace: true }));
}

async function main() {
  const upstream = process.env.AIO_SOURCE || path.resolve(__dirname, '../../AIO');
  const { _electron } = createRequire(path.join(upstream, 'package.json'))('playwright');
  const code = process.env.VSCODE_EXECUTABLE_PATH;
  if (!code || !path.isAbsolute(code)) throw new Error('Set VSCODE_EXECUTABLE_PATH to Code.exe.');
  const vsix = path.resolve(process.argv[2] || path.join(__dirname, '../dist/aio-ide.vsix'));
  const rounds = Number(process.env.AIO_RESTART_ROUNDS || 12);
  if (!Number.isSafeInteger(rounds) || rounds < 9) throw new Error('AIO_RESTART_ROUNDS must be an integer of at least 9.');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aio-no-empty-group-'));
  const project = path.join(root, 'project');
  const profile = path.join(root, 'profile');
  const extensions = path.join(root, 'extensions');
  const filename = 'first.txt';
  const otherFiles = ['second.txt', 'third.txt', 'fourth.txt'];
  const profileArguments = [`--user-data-dir=${profile}`, `--extensions-dir=${extensions}`];
  await Promise.all([
    fs.mkdir(project),
    fs.mkdir(path.join(profile, 'User'), { recursive: true }),
  ]);
  await Promise.all([filename, ...otherFiles].map(file => fs.writeFile(path.join(project, file), 'preview fixture ' + file)));
  await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({ 'window.restoreWindows': 'all' }));
  const cliEnvironment = {
    PI_CODING_AGENT_DIR: path.join(root, 'omp-config'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'),
  };
  await Promise.all(Object.values(cliEnvironment).map(directory => fs.mkdir(directory)));
  await Promise.all([
    fs.writeFile(path.join(cliEnvironment.PI_CODING_AGENT_DIR, 'models.yaml'), '# fixture-setting-preserved\nproviders: {}\n'),
    fs.writeFile(path.join(cliEnvironment.CLAUDE_CONFIG_DIR, 'settings.json'), '{"fixture":"fixture-setting-preserved"}'),
  ]);
  if (process.env.AIO_CHECK_OMP_BINARY) cliEnvironment.OMP_BINARY = process.env.AIO_CHECK_OMP_BINARY;
  await installVsix(code, vsix, profileArguments);
  let app;
  try {
    if (process.env.AIO_CLI_SETUP_ONLY === '1') {
      app = await launch(_electron, code, profileArguments, project, cliEnvironment);
      const { surface } = await workbenchWindow(app);
      await verifyCliSetup(surface, cliEnvironment);
      return;
    }
    let expectedSidebar = true;
    let expectedGroups = 1;
    for (let round = 1; round <= rounds; round++) {
      try {
        app = await launch(_electron, code, profileArguments, project, cliEnvironment);
        const { window, surface } = await workbenchWindow(app);
        const loadedGroups = expectedGroups;
        const loadedSidebar = expectedSidebar;
        if (round === 1) await assertOnlyAio(window);
        const toggle = await sidebarState(surface, loadedSidebar);
        const report = await assertRestoredLayout(window, filename, loadedGroups);
        await assertStableOnHover(surface, window, report);

        assert.equal(await surface.getByRole('button', { name: /File preview|文件预览/i }).count(), 0);
        if (round === 4) {
          await exerciseFiles(window, surface, [filename, ...otherFiles, filename, otherFiles[1]]);
          await openFileBesideAio(window, filename);
          expectedGroups = 2;
        }
        if (round === 8) {
          await splitFileDown(window);
          expectedGroups = 3;
        }

        await toggle.click();
        expectedSidebar = !loadedSidebar;
        await sidebarState(surface, expectedSidebar);
        const closingLayout = await assertRestoredLayout(window, filename, expectedGroups);
        await assertStableOnHover(surface, window, closingLayout);
        await sidebarState(surface, expectedSidebar);
        if (round === rounds) await verifyCliSetup(surface, cliEnvironment);
        await app.close();
        assert.ok(window.isClosed(), 'VS Code did not close.');
        app = undefined;
        console.log(JSON.stringify({ round, loadedGroups, loadedSidebar, savedGroups: expectedGroups,
          savedSidebar: expectedSidebar, closed: true }));
      } catch (error) {
        throw new Error('VS Code restart cycle ' + round + ' failed', { cause: error });
      }
    }
    console.log(JSON.stringify({ passed: rounds, closed: rounds, sameProfile: true, fileOpenCloseCycles: 6, distinctFiles: 4 }));
  } finally {
    await app?.close().catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
