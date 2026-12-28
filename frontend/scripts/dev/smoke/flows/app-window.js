'use strict';

// The desktop window: the screens come from the app address, the content policy
// reports nothing in normal use, and the window makes no network connection of
// its own. The main process makes all server requests.

const dgram = require('dgram');
const net = require('net');
const os = require('os');

const PAGE = 'cbapp://app/index.html';
const GATHER_LIMIT_MS = 8000;

/** Runs before the page's own scripts, so a violation during the load is kept. */
const COLLECT = `
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => {
    window.__csp.push({ directive: e.violatedDirective, blocked: e.blockedURI, line: e.lineNumber });
  });
`;

/** Gathers ICE candidates against a STUN and a TURN server at this address. */
const gather = (ip, udpPort, tcpPort) => `(async () => {
  const pc = new RTCPeerConnection({ iceServers: [
    { urls: ${JSON.stringify('stun:' + ip + ':' + udpPort)} },
    { urls: ${JSON.stringify('turn:' + ip + ':' + tcpPort + '?transport=tcp')}, username: 'u', credential: 'c' },
  ] });
  pc.createDataChannel('probe');
  const gathered = new Promise((resolve) => {
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') resolve();
    });
    setTimeout(resolve, ${GATHER_LIMIT_MS});
  });
  await pc.setLocalDescription(await pc.createOffer());
  await gathered;
  const state = pc.iceGatheringState;
  pc.close();
  return state;
})()`;

/** A TCP server and a UDP socket on `ip` that count each contact. */
async function listen(ip) {
  const counts = { tcp: 0, udp: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    counts.tcp += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => { counts.udp += 1; });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, ip, resolve);
  });
  await new Promise((resolve, reject) => {
    udp.once('error', reject);
    udp.bind(0, ip, resolve);
  });
  return {
    counts,
    tcpPort: server.address().port,
    udpPort: udp.address().port,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      udp.close();
    },
  };
}

/** One connection and one datagram from this process, to show that both are counted. */
async function proveListeners(t, ip, probe) {
  const socket = net.connect(probe.tcpPort, ip);
  socket.on('error', () => {});
  const sender = dgram.createSocket('udp4');
  sender.send('probe', probe.udpPort, ip);
  try {
    await t.waitFor(() => probe.counts.tcp === 1 && probe.counts.udp === 1,
      'the probe listeners to count this process', 5000);
  } finally {
    socket.destroy();
    sender.close();
  }
  probe.counts.tcp = 0;
  probe.counts.udp = 0;
}

module.exports = {
  name: 'app-window',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const href = await t.eval('location.href');
    if (href !== PAGE) t.fail('the window shows ' + href + ', expected ' + PAGE);

    // --- The content policy: load the dashboard again and open a folder.
    await t.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: COLLECT });
    await t.eval('window.__before = true; true');
    await t.cdp.send('Page.reload');
    await t.waitFor(async () => {
      try {
        return await t.eval("!window.__before && !!document.querySelector('.folder-card')");
      } catch {
        return false; // the old page is going away
      }
    }, 'the dashboard after the reload');
    await t.openFolderCard(await t.folderId());
    await t.waitRow('readme.txt');
    const violations = await t.eval('window.__csp');
    if (!Array.isArray(violations)) t.fail('the violation collector did not run in the reloaded page');
    if (violations.length) t.fail('content policy violations: ' + JSON.stringify(violations));
    await t.shot('app-window');

    // The policy is in force and the collector hears it: an inline style is refused.
    await t.eval(`(() => {
      const probe = document.createElement('div');
      probe.setAttribute('style', 'color: red');
      document.body.appendChild(probe);
      return true;
    })()`);
    await t.wait("window.__csp.some((v) => v.directive.startsWith('style-src'))", 5000);

    // --- No connection from the window, also to an address of this computer.
    const address = Object.values(os.networkInterfaces()).flat()
      .find((i) => !i.internal && (i.family === 'IPv4' || i.family === 4));
    if (!address) t.fail('this computer has no external IPv4 address to probe');
    const probe = await listen(address.address);
    try {
      await proveListeners(t, address.address, probe);
      const state = await t.eval(gather(address.address, probe.udpPort, probe.tcpPort));
      // 'new' means that no gathering started, so zero counts would prove nothing.
      if (state === 'new') t.fail('the page did not start to gather candidates');
      if (probe.counts.tcp !== 0 || probe.counts.udp !== 0) {
        t.fail('the window reached the probe: ' + probe.counts.tcp + ' TCP connections, '
          + probe.counts.udp + ' UDP datagrams');
      }
    } finally {
      probe.close();
    }
  },
};
