// When is the form dark? Runs the page's own script on a stand-in tablet: a clock
// the test can move, a screen it can look at, and a server whose answer it sets.
var test = require("node:test");
var assert = require("node:assert");
var fs = require("node:fs");
var path = require("node:path");
var vm = require("node:vm");

var PAGE = ["public/index.html", "index.html"].map(function(p) { return path.join(__dirname, p); }).filter(fs.existsSync)[0];
var SCRIPTS = fs.readFileSync(PAGE, "utf8").split("<script>").slice(1).map(function(s) { return s.split("</script>")[0]; })
  .filter(function(s) { return /getElementById\("(afterhours|pin-gate)"\)/.test(s); });
assert.strictEqual(SCRIPTS.length, 2, "the page's after-hours and settings scripts");

var MIN = 60000, HOUR = 60 * MIN;
var OPEN = { pinRequired: false, closed: false, closedToday: false };
var SHUT = { pinRequired: false, closed: false, closedToday: true };

function tablet(at, answer) {
  var T = { now: new Date(at).getTime(), answer: answer, reloads: 0, asked: 0 };
  var els, timers, wake, reload, seq = 0;
  function later(fn, ms, every) { timers.push({ id: ++seq, at: T.now + (ms || 0), fn: fn, every: every }); return seq; }
  function listen(on) { return function(ev, fn) { (on[ev] = on[ev] || []).push(fn); }; }
  function el(id) {
    if (els[id]) return els[id];
    var e = els[id] = { style: {}, value: "", textContent: "", on: {}, focus: function() {} };
    e.addEventListener = listen(e.on);
    return e;
  }
  function load() {
    els = {}; timers = []; wake = {}; reload = false;
    function FakeDate() { return arguments.length ? new Date(arguments[0]) : new Date(T.now); }
    FakeDate.now = function() { return T.now; };
    var win = {
      document: { hidden: false, getElementById: el, addEventListener: listen(wake) },
      location: { search: "?loc=kelowna&pin=9999", reload: function() { reload = true; } },
      localStorage: { getItem: function() { return null; }, setItem: function() {}, removeItem: function() {} },
      BACKEND: "", LOC: "kelowna", Date: FakeDate, URLSearchParams: URLSearchParams,
      setTimeout: function(f, ms) { return later(f, ms); },
      setInterval: function(f, ms) { return later(f, ms, ms); },
      clearTimeout: function(id) { timers = timers.filter(function(t) { return t.id !== id; }); },
      XMLHttpRequest: function() {
        var x = this;
        x.open = function(m, url) { assert.strictEqual(url, "/config?loc=kelowna"); };
        x.send = function() {
          T.asked++;
          later(function() {
            if (T.answer === "unreachable") return;
            x.status = T.answer.status || 200;
            x.responseText = JSON.stringify(T.answer);
            x.onload();
          }, 200);
        };
      }
    };
    win.window = win;
    vm.createContext(win);
    SCRIPTS.forEach(function(s) { vm.runInContext(s, win); });
  }
  function settle() { if (reload) { T.reloads++; assert.ok(T.reloads < 20, "the page keeps reloading itself"); load(); } }
  function fire(on, ev) { (on[ev] || []).forEach(function(f) { f({}); }); settle(); }
  T.run = function(ms) {
    var end = T.now + ms;
    for (;;) {
      var t = timers.filter(function(x) { return x.at <= end; }).sort(function(a, b) { return a.at - b.at || a.id - b.id; })[0];
      if (!t) break;
      T.now = Math.max(T.now, t.at);
      if (t.every) t.at += t.every; else timers.splice(timers.indexOf(t), 1);
      t.fn();
      settle();
    }
    T.now = end;
    return T;
  };
  T.until = function(when) { return T.run(new Date(when).getTime() - T.now); };
  T.asleepUntil = function(when) {   // a sleeping tablet's timers stand still
    var slept = new Date(when).getTime() - T.now;
    T.now += slept;
    timers.forEach(function(t) { t.at += slept; });
    fire(wake, "visibilitychange");
    return T;
  };
  T.reopen = function() {   // hold for two seconds, type the staff PIN, press the button
    fire(el("afterhours").on, "mousedown"); T.run(2100); fire(el("afterhours").on, "mouseup");
    assert.strictEqual(el("ah-pin").style.display, "flex");
    el("ah-pin-input").value = "9999";
    fire(el("ah-pin-btn").on, "click");
    return T;
  };
  T.screen = function() {
    if (el("afterhours").style.display === "block") return el("ah-note").style.display === "block" ? "dark, closed today" : "dark";
    if (el("closed-screen").style.display === "flex") return "switched off";
    return el("pin-gate").style.display === "flex" ? "pin" : "form";
  };
  load();
  return T;
}

test("an ordinary day is as it was: form by day, black at night, one fresh start at six", function() {
  var t = tablet("2026-12-22T10:00:00", OPEN);
  assert.strictEqual(t.run(1000).screen(), "form");
  assert.strictEqual(t.until("2026-12-22T18:59:00").screen(), "form");
  assert.strictEqual(t.until("2026-12-22T19:01:00").screen(), "dark");
  assert.strictEqual(t.until("2026-12-23T05:59:00").screen(), "dark");
  assert.strictEqual(t.reloads, 0);
  assert.strictEqual(t.until("2026-12-23T06:01:00").screen(), "form");
  assert.strictEqual(t.until("2026-12-23T18:00:00").screen(), "form");
  assert.strictEqual(t.reloads, 1);
});

test("a closed day is dark all day and the form is back on the next open morning", function() {
  var t = tablet("2026-12-24T07:30:00", SHUT);
  assert.strictEqual(t.run(1000).screen(), "dark, closed today");
  assert.strictEqual(t.until("2026-12-24T18:59:00").screen(), "dark, closed today");
  assert.strictEqual(t.until("2026-12-24T19:01:00").screen(), "dark");
  assert.strictEqual(t.until("2026-12-25T12:00:00").screen(), "dark, closed today");
  assert.strictEqual(t.reloads, 0);
  t.until("2026-12-29T00:03:00"); t.answer = OPEN;
  assert.strictEqual(t.until("2026-12-29T05:59:00").screen(), "dark");
  assert.strictEqual(t.until("2026-12-29T06:01:00").screen(), "form");
  assert.strictEqual(t.reloads, 1);
});

test("closed in the middle of the day: dark within minutes, back again if it is cancelled", function() {
  var t = tablet("2026-12-22T13:00:00", OPEN);
  t.until("2026-12-22T14:00:00"); t.answer = SHUT;
  assert.strictEqual(t.run(6 * MIN).screen(), "dark, closed today");
  assert.strictEqual(t.reloads, 0, "a reload would wipe a half-filled form");
  t.answer = OPEN;
  assert.strictEqual(t.run(6 * MIN).screen(), "form");
  assert.strictEqual(t.reloads, 1);
  assert.ok(t.asked < 20, "asks every few minutes, not every tick: " + t.asked);
});

test("staff can reopen a closed day, until closing time and no longer", function() {
  var t = tablet("2026-12-24T09:00:00", SHUT).run(1000).reopen();
  assert.strictEqual(t.screen(), "form");
  assert.strictEqual(t.until("2026-12-24T18:59:00").screen(), "form");
  assert.strictEqual(t.until("2026-12-24T19:01:00").screen(), "dark");
  assert.strictEqual(t.until("2026-12-25T06:01:00").screen(), "dark, closed today");
});

test("cancelling the closure does not wipe a form staff had already reopened", function() {
  var t = tablet("2026-12-24T09:00:00", SHUT).run(1000).reopen();
  t.answer = OPEN;
  assert.strictEqual(t.run(HOUR).screen(), "form");
  assert.strictEqual(t.reloads, 0);
  assert.strictEqual(t.until("2026-12-24T19:01:00").screen(), "dark");
});

test("staff reopening after hours still lasts the night", function() {
  var t = tablet("2026-12-22T20:00:00", OPEN);
  assert.strictEqual(t.run(1000).screen(), "dark");
  assert.strictEqual(t.reopen().until("2026-12-23T05:59:00").screen(), "form");
});

test("no answer changes nothing, and no closure outlives its day", function() {
  ["unreachable", { status: 502, closed: false }, { pinRequired: false }].forEach(function(bad) {
    assert.strictEqual(tablet("2026-12-22T10:00:00", bad).run(HOUR).screen(), "form");
  });
  var t = tablet("2026-12-24T09:00:00", SHUT).run(1000);
  t.answer = { status: 502, closed: false };
  assert.strictEqual(t.run(HOUR).screen(), "dark, closed today");
  t.answer = "unreachable";
  assert.strictEqual(t.until("2026-12-24T18:00:00").screen(), "dark, closed today");
  assert.strictEqual(t.until("2026-12-25T06:01:00").screen(), "form");
});

test("a tablet that slept through the news asks as soon as it wakes", function() {
  var t = tablet("2026-12-23T18:00:00", OPEN).run(1000);
  t.answer = SHUT;
  assert.strictEqual(t.asleepUntil("2026-12-24T10:00:00").run(1000).screen(), "dark, closed today");
  t.answer = OPEN;
  assert.strictEqual(t.asleepUntil("2026-12-29T08:00:00").run(1000).screen(), "form");
});

test("switching the form off or on reaches a tablet that is already open", function() {
  var OFF = { pinRequired: false, closed: true, closedToday: false };
  var t = tablet("2026-12-22T10:00:00", OPEN).run(1000);
  t.answer = OFF;
  assert.strictEqual(t.run(6 * MIN).screen(), "switched off");
  t.answer = OPEN;
  assert.strictEqual(t.run(6 * MIN).screen(), "form");
});

test("the device PIN is asked for when the page opens, never in the middle of a form", function() {
  var PIN = { pinRequired: true, closed: false, closedToday: false };
  assert.strictEqual(tablet("2026-12-22T10:00:00", PIN).run(1000).screen(), "pin");
  var t = tablet("2026-12-22T10:00:00", OPEN).run(1000);
  t.answer = PIN;
  assert.strictEqual(t.run(HOUR).screen(), "form");
});
