'use strict';

// A right-click in a text field gives the edit menu. A native menu cannot be
// seen under xvfb, so the harness logs the template that the app built.

const fs = require('fs');
const path = require('path');

function menus(t) {
  try {
    return fs.readFileSync(path.join(t.root, 'context-menu.log'), 'utf8').split('\n')
      .filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

module.exports = {
  name: 'text-context-menu',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    await t.click('#header-avatar');
    await t.click('#avatar-dropdown-settings');
    await t.wait("!!document.getElementById('server-url-input')");
    const at = await t.eval(`(() => {
      const el = document.getElementById('server-url-input');
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await t.cdp.send('Input.dispatchMouseEvent', {
        type, x: at.x, y: at.y, button: 'right', clickCount: 1,
      });
    }
    const [menu] = await t.waitFor(() => (menus(t).length ? menus(t) : null), 'a line in context-menu.log', 10000);
    const roles = menu.map((item) => item.role).filter(Boolean);
    for (const role of ['cut', 'copy', 'paste', 'selectAll']) {
      if (!roles.includes(role)) t.fail('the menu has no ' + role + ': ' + JSON.stringify(roles));
    }
  },
};
