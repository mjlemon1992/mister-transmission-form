// Is this shop closed today?
//
// Closed days are booked in ONE place, the shop calendar on the ops dashboard.
// This asks the dashboard, so the form never needs a list of its own.
//
// The answer only darkens the form; it never refuses a check-in. And "don't
// know" means open: the dashboard being down must not close the front desk.
var http = require("http");
var https = require("https");

var FRESH_MS = 60 * 1000;       // ask at most once a minute per shop
var KEEP_MS = 30 * 60 * 1000;   // how long the last good answer stands in for a failed one
var TIMEOUT_MS = 2500;          // the form is waiting on this, so give up quickly

// Resolves true (closed) or false (open); rejects on anything it can't read.
function askDashboard(url, timeoutMs) {
  return new Promise(function(resolve, reject) {
    var req = (/^http:/i.test(url) ? http : https).get(url, function(res) {
      var txt = "";
      res.setEncoding("utf8");
      res.on("data", function(c) {
        txt += c;
        if (txt.length > 4096) fail(new Error("answer too long"));
      });
      res.on("error", fail);
      res.on("end", function() {
        clearTimeout(timer);
        if (res.statusCode !== 200) return reject(new Error("HTTP " + res.statusCode));
        var j = null;
        try { j = JSON.parse(txt); } catch (e) {}
        if (!j || typeof j.open !== "boolean") return reject(new Error("unexpected answer"));
        resolve(!j.open);
      });
    });
    // One limit for the whole request: a socket timeout would let a slow drip run on.
    var timer = setTimeout(function() { fail(new Error("timed out")); }, timeoutMs || TIMEOUT_MS);
    function fail(e) { clearTimeout(timer); reject(e); req.destroy(); }
    req.on("error", fail);
  });
}

// urls: { shop: "https://…" }. A shop with no address is never asked about.
function shopDay(urls, opts) {
  var ask = (opts && opts.ask) || askDashboard;
  var now = (opts && opts.now) || Date.now;
  var seen = {};

  function known(s) { return s.closed && now() - s.answeredAt < KEEP_MS; }

  return function closedToday(shop) {
    var url = Object.prototype.hasOwnProperty.call(urls, shop) ? urls[shop] : "";
    if (!url) return Promise.resolve(false);
    var s = seen[shop] || (seen[shop] = { closed: false, answeredAt: 0, askedAt: null, asking: null });
    if (s.asking) return s.asking;
    if (s.askedAt !== null && now() - s.askedAt < FRESH_MS) return Promise.resolve(known(s));
    s.askedAt = now();
    s.asking = ask(url).then(function(closed) {
      s.closed = closed;
      s.answeredAt = now();
    }, function(e) {
      console.error("Shop calendar (" + shop + ") not read: " + e.message);
    }).then(function() {
      s.asking = null;
      return known(s);
    });
    return s.asking;
  };
}

module.exports = { shopDay: shopDay, askDashboard: askDashboard };
