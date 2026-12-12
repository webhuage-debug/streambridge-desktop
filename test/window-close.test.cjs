'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));
const { installCloseActions } = require('../src/window-close.cjs');

function fixture(platform = 'win32') {
  const app = new EventEmitter();
  const window = new EventEmitter();
  let visible = true, minimized = false, trayDestroyed = false;
  let resolveDialog;
  let calls = 0;
  const result = {
    app, window, createdTray: null, options: null,
    close() {
      let prevented = false;
      window.emit('close', { preventDefault() { prevented = true; } });
      return prevented;
    },
    choose(response) { resolveDialog({response}); },
    get visible() { return visible; },
    get minimized() { return minimized; },
    get destroyedTray() { return trayDestroyed; },
    get dialogCalls() { return calls; },
  };
  Object.assign(window,{
    isVisible: () => visible,
    isDestroyed: () => false,
    isMinimized: () => minimized,
    hide: () => { visible = false; },
    show: () => { visible = true; },
    focus: () => {},
    minimize: () => { minimized = true; },
    restore: () => { minimized = false; visible = true; },
  });
  app.quit = () => {
    app.emit('before-quit');
    app.emit('exiting', result.close());
  };
  installCloseActions({
    app, window, platform,
    dialog: {
      showMessageBox(...args) {
        calls++;
        result.options = args.at(-1);
        return new Promise(resolve => { resolveDialog = resolve; });
      }
    },
    makeTray(show, quit) {
      result.createdTray = {show,quit};
      return { destroy() { trayDestroyed = true; } };
    },
    currentWork: () => '素材正在上传。',
  });
  return result;
}

test('closing opens one confirmation, cancel stays open, and background restores from the tray', async () => {
  const d = fixture();
  assert.equal(d.close(),true);
  assert.equal(d.close(),true);
  assert.equal(d.dialogCalls,1);
  assert.deepEqual(d.options.buttons,['后台运行','退出软件','取消']);
  assert.match(d.options.detail,/素材正在上传/);
  d.choose(d.options.cancelId);
  await tick();
  assert(d.visible);
  assert.equal(d.createdTray,null);
  d.close();
  d.choose(0);
  await tick();
  assert.equal(d.visible,false);
  const tray = d.createdTray;
  d.app.emit('second-instance');
  assert(d.visible);
  d.close();
  d.choose(0);
  await tick();
  assert.equal(d.createdTray,tray);
  assert.equal(d.visible,false);
  void tray.quit();
  d.choose(d.options.cancelId);
  await tick();
  assert.equal(d.visible,false);
  void tray.quit();
  const exiting = once(d.app,'exiting');
  d.choose(0);
  assert.deepEqual(await exiting,[false]);
  assert(d.destroyedTray);
});

test('on Linux the background action minimizes and an explicit quit still exits', async () => {
  const d = fixture('linux');
  d.close();
  d.choose(0);
  await tick();
  assert(d.minimized);
  assert.equal(d.createdTray,null);
  d.app.emit('second-instance');
  assert.equal(d.minimized,false);
  d.close();
  const exiting = once(d.app,'exiting');
  d.choose(1);
  assert.deepEqual(await exiting,[false]);
});
