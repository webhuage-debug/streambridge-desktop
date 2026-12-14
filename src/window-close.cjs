'use strict';

const { productName } = require('../package.json');

function installCloseActions({ app, window, dialog, makeTray, platform, currentWork,
  requestChoice, getPreference = () => 'ask', savePreference }) {
  let quitting = false;
  let asking = false;
  let tray;

  function show() {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
  }

  function stayInBackground() {
    if (platform === 'linux') {
      window.minimize();
      return;
    }
    try {
      tray ??= makeTray(show, () => ask(true));
      window.hide();
    } catch {
      window.minimize();
    }
  }

  async function ask(fromTray = false) {
    if (asking || quitting || window.isDestroyed()) return;
    asking = true;
    try {
      const work = currentWork();
      const preference = getPreference();
      if (!fromTray && preference === 'background') return stayInBackground();
      if (!fromTray && preference === 'exit' && !work) return app.quit();

      if (!fromTray && requestChoice) {
        const choice = await requestChoice({ minimizes: platform === 'linux', work });
        if (quitting || window.isDestroyed()) return;
        if (choice) {
          if (choice.action === 'cancel') return;
          if (!['background', 'exit'].includes(choice.action)) return;
          if (choice.remember) {
            try { await savePreference(choice.action); }
            catch (error) { console.error('Unable to save close preference:', error.message); }
          }
          if (choice.action === 'background') stayInBackground();
          else app.quit();
          return;
        }
      }
      const detail = [
        platform === 'linux' ? '后台运行会将窗口最小化并保持登录。' :
          '后台运行会隐藏窗口并保持登录，可从系统托盘重新打开。',
        work,
        'VPS 上已经启动的直播会继续运行。',
      ].filter(Boolean).join('\n');
      const background = '后台运行';
      const exit = '退出软件';
      const cancel = '取消';
      const buttons = fromTray ? [exit, cancel] : [background, exit, cancel];
      const options = {
        type: 'question',
        title: productName,
        message: fromTray ? '退出 StreamGo？' : '关闭 StreamGo 窗口',
        detail,
        buttons,
        defaultId: buttons.indexOf(fromTray ? cancel : background),
        cancelId: buttons.indexOf(cancel),
      };
      const { response } = await (window.isVisible() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
      if (quitting || window.isDestroyed()) return;
      if (buttons[response] === background) stayInBackground();
      if (buttons[response] === exit) app.quit();
    } catch (error) {
      // Keep the app open if the operating system cannot present the dialog.
      console.error('Unable to show the close options:', error.message);
    } finally {
      asking = false;
    }
  }

  window.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    void ask();
  });
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('before-quit', () => {
    quitting = true;
    tray?.destroy();
    tray = null;
  });
}

module.exports = { installCloseActions };
