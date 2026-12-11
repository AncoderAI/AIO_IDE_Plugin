'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

async function waitFor(predicate, description, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for ' + description);
}

function separated(left, right) {
  return left.x + left.width <= right.x + 2 || right.x + right.width <= left.x + 2
    || left.y + left.height <= right.y + 2 || right.y + right.height <= left.y + 2;
}

async function editorGroups(window) {
  return window.locator('.editor-group-container').evaluateAll(groups => groups.map(group => {
    const rect = group.getBoundingClientRect();
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  }));
}

async function verifyPreviewGroup(window, frame, project) {
  const editor = window.locator('.monaco-editor[data-uri$="/first.txt"]').first();
  await editor.waitFor({ state: 'attached' });
  const tab = window.locator('.tab').filter({ hasText: 'first.txt' }).first();
  await tab.waitFor({ state: 'attached' });

  const initialGroups = await editorGroups(window);
  const initialWorkbench = await (await frame.frameElement()).boundingBox();
  const initialFile = await editor.boundingBox();
  assert.ok(initialWorkbench && initialFile && separated(initialFile, initialWorkbench));
  assert.ok(initialFile.x < initialWorkbench.x, 'AIO opened to the left of the file.');
  assert.equal(await frame.getByRole('button', { name: /File preview|文件预览/i }).count(), 0);
  await frame.locator('.title-toolbar__identity').hover();
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.deepEqual(await editorGroups(window), initialGroups);
  await editor.click();
  await waitFor(() => editor.evaluate(element => element.contains(document.activeElement)), 'file group focus');
  const marker = 'AIO_PREVIEW_SAVED_73491';
  await window.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await window.keyboard.type(marker);
  await window.keyboard.press(process.platform === 'darwin' ? 'Meta+S' : 'Control+S');
  await waitFor(async () => (await fs.readFile(path.join(project, 'first.txt'), 'utf8').catch(() => '')).includes(marker), 'saved editor contents');
  const workbench = frame.locator('.workbench');
  await workbench.hover();
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.deepEqual(await editorGroups(window), initialGroups);
  assert.equal(await tab.count(), 1);

  await editor.click();
  await window.keyboard.press(process.platform === 'darwin' ? 'Meta+\\' : 'Control+\\');
  await waitFor(async () => (await editorGroups(window)).length > initialGroups.length, 'third editor group');
  const split = await editorGroups(window);
  await workbench.hover();
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.deepEqual(await editorGroups(window), split, 'AIO changed a user-created editor split.');
  return { fileLeft: true, hoverStable: true, savedTextPreserved: true, complexGroups: split.length };
}

module.exports = { editorGroups, verifyPreviewGroup };
