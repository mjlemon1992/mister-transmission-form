var test = require("node:test");
var assert = require("node:assert");
var srv = require("./server.js");
var validateCheckin = srv.validateCheckin;
var buildCustomerPayload = srv.buildCustomerPayload;

function goodIndividual() {
  return {
    customerType: "individual", firstName: "Jane", lastName: "Doe",
    address: "1 Main St", city: "Red Deer", postcode: "T4N 0T0",
    phone: "403-555-0123", email: "jane@example.com",
    year: "2019", make: "Toyota", model: "Camry",
    color: "Blue", vsize: "LightDuty", source: "google"
  };
}
function goodFleet() {
  var b = goodIndividual();
  b.customerType = "fleet";
  b.companyName = "Acme Corp";
  return b;
}

test("valid individual passes", function() {
  assert.strictEqual(validateCheckin(goodIndividual()), null);
});

test("valid fleet passes", function() {
  assert.strictEqual(validateCheckin(goodFleet()), null);
});

test("individual missing lastName fails", function() {
  var b = goodIndividual(); delete b.lastName;
  assert.match(validateCheckin(b), /firstName and lastName/);
});

test("fleet missing companyName fails", function() {
  var b = goodFleet(); delete b.companyName;
  assert.match(validateCheckin(b), /companyName/);
});

test("bad year fails", function() {
  var b = goodIndividual(); b.year = "banana";
  assert.match(validateCheckin(b), /year/);
  b.year = "1850";
  assert.match(validateCheckin(b), /year/);
});

test("short phone fails, formatted phone passes", function() {
  var b = goodIndividual(); b.phone = "555-0123";
  assert.match(validateCheckin(b), /phone/);
  b.phone = "(403) 555-0123";
  assert.strictEqual(validateCheckin(b), null);
});

test("fleet payload never contains firstName/lastName", function() {
  var p = buildCustomerPayload(goodFleet());
  assert.strictEqual(p.customerType, "Fleet");
  assert.strictEqual(p.companyName, "Acme Corp");
  assert.ok(!("firstName" in p), "firstName must be absent for fleet");
  assert.ok(!("lastName" in p), "lastName must be absent for fleet");
});

test("individual payload contains names, no companyName", function() {
  var p = buildCustomerPayload(goodIndividual());
  assert.strictEqual(p.customerType, "Customer");
  assert.strictEqual(p.firstName, "Jane");
  assert.strictEqual(p.lastName, "Doe");
  assert.ok(!("companyName" in p));
});

test("phone/email are arrays with primary flag", function() {
  var p = buildCustomerPayload(goodIndividual());
  assert.deepStrictEqual(p.emails, [{ email: "jane@example.com", primary: true }]);
  assert.deepStrictEqual(p.phoneNumbers, [{ number: "403-555-0123", primary: true }]);
});

test("declaration is server-side and mentions the key terms", function() {
  assert.match(srv.DECLARATION, /valid insurance and registration/);
  assert.match(srv.DECLARATION, /\$20 per day plus tax/);
  assert.match(srv.DECLARATION, /5 days/);
});

// --- Turning one shop's form off (CHECKIN_OFF) ------------------------------
// Runs the real server in its own process per setting, because the setting is
// read at boot. No Shopmonkey key is set, so nothing can reach a real account.
var spawn = require("node:child_process").spawn;

function withServer(off, fn) {
  var port = 41000 + Math.floor(Math.random() * 8000);
  var env = Object.assign({}, process.env, { PORT: String(port), CHECKIN_OFF: off, SM_API_KEY: "", SM_API_KEY_KELOWNA: "", CHECKIN_TOKEN: "t", VOIP_ENABLED: "" });
  var child = spawn(process.execPath, ["server.js"], { cwd: __dirname, env: env, stdio: ["ignore", "pipe", "ignore"] });
  var up = new Promise(function(resolve, reject) {
    child.stdout.on("data", function(d) { if (/Server running/.test(String(d))) resolve(); });
    child.on("exit", function() { reject(new Error("server exited early")); });
  });
  var base = "http://127.0.0.1:" + port;
  return up.then(function() { return fn(base); }).finally(function() { child.kill(); });
}
function post(base, body) {
  return fetch(base + "/checkin", { method: "POST", headers: { "Content-Type": "application/json", "X-Checkin-Token": "t" }, body: JSON.stringify(body) });
}

test("CHECKIN_OFF=reddeer refuses Red Deer and leaves Kelowna alone", async function() {
  await withServer("reddeer", async function(base) {
    // No location, the Red Deer slug, and any name that files into its account.
    for (var loc of [undefined, "", "reddeer", "Red Deer", "mistertransmission106"]) {
      var r = await post(base, Object.assign(goodIndividual(), { location: loc }));
      assert.strictEqual(r.status, 410, "location " + loc);
      assert.match((await r.json()).error, /front desk/);
    }
    var k = await post(base, Object.assign(goodIndividual(), { location: "kelowna" }));
    assert.notStrictEqual(k.status, 410);
    assert.strictEqual((await (await fetch(base + "/config")).json()).closed, true);
    assert.strictEqual((await (await fetch(base + "/config?loc=kelowna")).json()).closed, false);
  });
});

test("with CHECKIN_OFF empty, no shop is refused as closed", async function() {
  await withServer("", async function(base) {
    assert.strictEqual((await post(base, goodIndividual())).status === 410, false);
    assert.strictEqual((await (await fetch(base + "/config")).json()).closed, false);
  });
});
