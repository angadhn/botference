// hub-live.mjs — LIVE DICTATION FOR THE HUB: the owner's Hub page (on its own
// origin, on a phone) opens  wss://<this companion's public name>/hub-link/live?ticket=…
// and this companion pipes that one socket to Council on 127.0.0.1, where the
// Cohere worker is (cohere-live.mjs). Netlify functions cannot carry a
// WebSocket, so the page connects here directly; this host is the one the Hub
// already reaches (BLYG_HUB_STUDIO_URL) and is not behind Cloudflare Access,
// so no Cloudflare change is needed.
//
// What is checked here, before a byte is piped (live-ticket.mjs verifyTicket):
// the ticket's signature by the paired hub-link key, its key id, its expiry,
// and that the page's Origin is the paired Hub's. Council checks the same
// again and spends the ticket (single use). The pipe forwards only the
// WebSocket handshake headers and Origin; no cookie, no Cloudflare header. A
// refused upgrade is a bare 401/404 and the log says only which check failed.
import net from 'node:net';
import { verifyTicket, readTicketKey } from '../shared/live-ticket.mjs';

export const HUB_LIVE_PATH = '/hub-link/live';
export const HUB_LIVE_LIMITS = Object.freeze({ perMinute: 12 });

/** deps: { keyDir, councilPort, log(line), now() } → upgrade(req, socket, head) for server.on('upgrade') */
export function createHubLive({ keyDir, councilPort = Number(process.env.BOTFERENCE_COUNCIL_PORT) || 4187, log = () => { }, now = Date.now } = {}) {
  const recent = [];
  const refuse = (socket, status, why) => {
    log(`hub-live: refused (${why})`);
    try { socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 429 ? 'Too Many Requests' : 'Not Found'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { }
    try { socket.destroy(); } catch { }
  };
  return function upgrade(req, socket, head) {
    socket.on('error', () => { });
    let url;
    try { url = new URL(req.url || '', 'http://localhost'); } catch { return refuse(socket, 404, 'url'); }
    if (url.pathname !== HUB_LIVE_PATH) return;
    const key = readTicketKey(keyDir);
    if (!key) return refuse(socket, 404, 'link off');
    const wsKey = String(req.headers['sec-websocket-key'] || '');
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !/^[A-Za-z0-9+/=]{16,64}$/.test(wsKey)) return refuse(socket, 404, 'not a websocket');
    const t = now();
    while (recent.length && t - recent[0] > 60_000) recent.shift();
    if (recent.length >= HUB_LIVE_LIMITS.perMinute) return refuse(socket, 429, 'rate');
    recent.push(t);
    const ticket = url.searchParams.get('ticket') || '';
    const v = verifyTicket(ticket, { key, origin: req.headers.origin });
    if (!v.ok) return refuse(socket, 401, v.why);
    const up = net.connect(councilPort, '127.0.0.1');
    up.on('error', () => { try { socket.destroy(); } catch { } });
    socket.on('close', () => up.destroy());
    up.on('close', () => socket.destroy());
    up.on('connect', () => {
      up.write(`GET /ws?dictation=cohere&ticket=${encodeURIComponent(ticket)} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${councilPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n`
        + `Origin: ${key.hub_origin}\r\nX-Forwarded-For: hub-live\r\n\r\n`);
      if (head && head.length) up.write(head);
      socket.pipe(up); up.pipe(socket);
      log('hub-live: piped to Council');
    });
  };
}
