// GET /config through the real server, with a stand-in for the ops dashboard.
var test = require("node:test");
var assert = require("node:assert");
var http = require("node:http");

function listen(handler) {
  var s = http.createServer(handler);
  return new Promise(function(ok) { s.listen(0, "127.0.0.1", function() { ok({ s: s, url: "http://127.0.0.1:" + s.address().port }); }); });
}

test("the form is told when its shop is closed today", async function(t) {
  var asked = [];
  var ops = await listen(function(req, res) {
    asked.push(req.url);
    res.end(JSON.stringify({ date: "2026-12-24", open: false }));
  });
  process.env.SHOP_DAY_URL = ops.url + "/reddeer";
  process.env.SHOP_DAY_URL_KELOWNA = ops.url + "/kelowna";
  process.env.CHECKIN_OFF = "reddeer";
  process.env.SM_API_KEY = "";
  var web = await listen(require("./server.js").app);
  t.after(function() { ops.s.close(); web.s.close(); });

  var r = await fetch(web.url + "/config?loc=kelowna");
  assert.strictEqual(r.headers.get("cache-control"), "no-store");
  assert.deepStrictEqual(await r.json(), { pinRequired: false, closed: false, closedToday: true });
  assert.deepStrictEqual(await (await fetch(web.url + "/config?loc=KELOWNA")).json(), { pinRequired: false, closed: false, closedToday: true });

  // A form that is switched off is closed whatever day it is, so nobody is asked.
  var off = { pinRequired: false, closed: true, closedToday: false };
  assert.deepStrictEqual(await (await fetch(web.url + "/config")).json(), off);
  assert.deepStrictEqual(await (await fetch(web.url + "/config?loc=reddeer")).json(), off);
  assert.deepStrictEqual(await (await fetch(web.url + "/config?loc=constructor")).json(), off);
  assert.deepStrictEqual(asked, ["/kelowna"]);

  // Staff can reopen the form on a closed day, so the server must still take a check-in:
  // this one is turned down for what is missing from it, not for the day.
  var c = await fetch(web.url + "/checkin", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Checkin-Token": "mt-checkin-7f3a" },
    body: JSON.stringify({ location: "kelowna", customerType: "individual" })
  });
  assert.strictEqual(c.status, 400);
});
