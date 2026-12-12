'use strict';

function installCloseActions({ app, window, dialog, makeTray, platform, currentWork }) {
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
      const detail = [
        platform === 'linux' ? '后台运行会将窗口最小化并保持登录。' :
          '后台运行会隐藏窗口并保持登录，可从系统托盘重新打开。',
        currentWork(),
        'VPS 上已经启动的直播会继续运行。',
      ].filter(Boolean).join('\n');
      const background = '后台运行';
      const exit = '退出软件';
      const cancel = '取消';
      const buttons = fromTray ? [exit, cancel] : [background, exit, cancel];
      const options = {
        type: 'question',
        title: 'StreamBridge Desktop',
        message: fromTray ? '退出 StreamBridge？' : '关闭 StreamBridge 窗口',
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
