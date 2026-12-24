var test = require("node:test");
var assert = require("node:assert");
var http = require("node:http");
var lib = require("./shop-day.js");

var URLS = { kelowna: "https://ops.example/shop-day/k", reddeer: "" };
// A dashboard whose answer, and a clock whose time, the test sets.
function rig() {
  var r = { t: 1000000, asked: 0, answer: true };
  r.closedToday = lib.shopDay(URLS, {
    now: function() { return r.t; },
    ask: function(url) {
      assert.strictEqual(url, URLS.kelowna);
      r.asked++;
      return r.answer === "fail" ? Promise.reject(new Error("down")) : Promise.resolve(r.answer);
    }
  });
  r.after = function(minutes) { r.t += minutes * 60000; return r.closedToday("kelowna"); };
  return r;
}
async function quietly(fn) {
  var real = console.error; console.error = function() {};
  try { return await fn(); } finally { console.error = real; }
}

test("says what the calendar says, and follows a change within a minute", async function() {
  var r = rig();
  assert.strictEqual(await r.closedToday("kelowna"), true);
  r.answer = false;
  assert.strictEqual(await r.after(0.9), true);
  assert.strictEqual(await r.after(0.2), false);
  assert.strictEqual(r.asked, 2);
});

test("many tablets at once make one request", async function() {
  var r = rig();
  var all = await Promise.all([1, 2, 3, 4].map(function() { return r.closedToday("kelowna"); }));
  assert.deepStrictEqual(all, [true, true, true, true]);
  assert.strictEqual(r.asked, 1);
});

test("a shop with no address is open and never asked about", async function() {
  var r = rig();
  assert.strictEqual(await r.closedToday("reddeer"), false);
  assert.strictEqual(await r.closedToday("constructor"), false);
  assert.strictEqual(await r.closedToday(undefined), false);
  assert.strictEqual(r.asked, 0);
});

test("dashboard down: open, and asked again only after a minute", async function() {
  var r = rig(); r.answer = "fail";
  await quietly(async function() {
    assert.strictEqual(await r.closedToday("kelowna"), false);
    assert.strictEqual(await r.after(0.5), false);
    assert.strictEqual(r.asked, 1);
    r.answer = true;
    assert.strictEqual(await r.after(0.6), true);
  });
});

test("dashboard down on a closed day: stays closed for half an hour, then open", async function() {
  var r = rig();
  await quietly(async function() {
    assert.strictEqual(await r.closedToday("kelowna"), true);
    r.answer = "fail";
    assert.strictEqual(await r.after(5), true);
    assert.strictEqual(await r.after(24), true);
    assert.strictEqual(await r.after(2), false);
  });
});

test("reads a real answer, and refuses anything it can't be sure of", async function() {
  var reply = null;
  var srv = http.createServer(function(req, res) { reply(res); });
  await new Promise(function(ok) { srv.listen(0, "127.0.0.1", ok); });
  var url = "http://127.0.0.1:" + srv.address().port + "/shop-day";
  function send(code, body) { reply = function(res) { res.statusCode = code; res.end(body); }; return lib.askDashboard(url, 300); }
  try {
    assert.strictEqual(await send(200, '{"date":"2026-12-24","open":false}'), true);
    assert.strictEqual(await send(200, '{"date":"2026-12-29","open":true}'), false);
    await assert.rejects(send(404, '{"error":"Unknown shop","open":false}'), /HTTP 404/);
    await assert.rejects(send(200, "<html>"), /unexpected answer/);
    await assert.rejects(send(200, "null"), /unexpected answer/);
    await assert.rejects(send(200, '{"open":"false"}'), /unexpected answer/);
    await assert.rejects(send(200, '{"open":false,"x":"' + "y".repeat(5000) + '"}'), /too long/);
    reply = function() {};   // takes the call and never answers
    await assert.rejects(lib.askDashboard(url, 100), /timed out/);
    reply = function(res) {   // drips for ever
      var t = setInterval(function() { res.write(" "); }, 20);
      res.on("close", function() { clearInterval(t); });
    };
    await assert.rejects(lib.askDashboard(url, 150), /timed out/);
    reply = function(res) { res.write('{"open":'); setTimeout(function() { res.destroy(); }, 20); };
    await assert.rejects(lib.askDashboard(url, 300));
  } finally { srv.closeAllConnections && srv.closeAllConnections(); srv.close(); }
  await assert.rejects(lib.askDashboard(url, 300), /ECONNREFUSED/);
  await assert.rejects(lib.askDashboard("not an address", 300));
});
