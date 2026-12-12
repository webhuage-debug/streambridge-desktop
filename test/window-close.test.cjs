'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));
const { installCloseActions } = require('../src/window-close.cjs');

function fixture(platform = 'win32', behavior = {}) {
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
    ...behavior,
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

test('remembered quit asks during local work, and restoring a remembered background window skips the dialog', async () => {
  let choice;
  let preference = 'exit';
  let work = '素材正在上传。';
  const d = fixture('win32', {
    currentWork: () => work,
    getPreference: () => preference,
    savePreference: async next => { preference = next; },
    requestChoice: options => new Promise(resolve => { choice = { options, resolve }; }),
  });
  d.close();
  assert.deepEqual(choice.options, {minimizes:false, work});
  choice.resolve({action:'cancel',remember:true});
  await tick();
  assert.equal(preference,'exit');
  d.close();
  choice.resolve({action:'background',remember:true});
  await tick();
  assert.equal(preference,'background');
  assert.equal(d.visible,false);
  d.app.emit('second-instance');
  assert.equal(d.visible,true);
  work = '';
  choice = null;
  d.close();
  assert.equal(choice,null);
  assert.equal(d.visible,false);
});

test('unavailable renderer falls back to the native dialog', async () => {
  const d = fixture('win32', { requestChoice: () => null });
  d.close();
  await tick();
  assert.equal(d.dialogCalls,1);
  d.choose(2);
  await tick();
  assert.equal(d.visible,true);
});
