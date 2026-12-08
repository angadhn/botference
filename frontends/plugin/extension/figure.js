// figure.js — the SANDBOXED page that draws a plot an agent made (manifest "sandbox": an opaque origin, no extension APIs, no cookies or
// storage, no network: its CSP is the one in the manifest's content_security_policy.sandbox). The drawer frames this page and sends the
// plot's HTML as ONE message; this page writes it into itself. Whatever the plot does, it runs here and nowhere else.
// Messages are taken from the parent window only, once.
(function () {
  'use strict';
  var taken = false;
  window.addEventListener('message', function (e) {
    if (taken || e.source !== window.parent || !e.data || typeof e.data.bfFigureHtml !== 'string') return;
    taken = true;
    var html = e.data.bfFigureHtml;
    document.open();
    document.write('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<style>html,body{margin:0;background:#fff}</style>' + html);
    document.close();
  });
  // tell the drawer the frame is alive (a host page whose policy refuses to frame an extension page never gets here)
  window.parent.postMessage({ bfFigure: 'ready' }, '*');
})();
