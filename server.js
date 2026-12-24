var express = require("express");
var cors = require("cors");
var https = require("https");
var path = require("path");
var crypto = require("crypto");
var fs = require("fs");
var shopDay = require("./shop-day").shopDay;
var app = express();
app.set("trust proxy", 1); // Railway sits behind a proxy

// --- Config -----------------------------------------------------------------
var SM_API_KEY = (process.env.SM_API_KEY || "").trim();
// Kelowna runs its own separate Shopmonkey account -> its own API key.
var SM_API_KEY_KELOWNA = (process.env.SM_API_KEY_KELOWNA || "").trim();
var SM_BASE = "api.shopmonkey.cloud";
var PORT = process.env.PORT || 3000;

// Simple shared token the form sends with each submission. It is visible in the
// public form source, so it is NOT a secret — it exists to stop naive bots and
// accidental traffic. The real abuse control is the rate limiter below.
// Override with the CHECKIN_TOKEN env var if it ever needs rotating.
var CHECKIN_TOKEN = (process.env.CHECKIN_TOKEN || "mt-checkin-7f3a").trim();

// Optional device-access PIN. Set CHECKIN_PIN in Railway to require a one-time PIN
// per device (remembered client-side) before the form loads AND on every /checkin.
// Empty = gate disabled (form behaves exactly as before).
var CHECKIN_PIN = (process.env.CHECKIN_PIN || "").trim();                 // Red Deer / default location
var CHECKIN_PIN_KELOWNA = (process.env.CHECKIN_PIN_KELOWNA || "").trim();  // Kelowna (its own PIN)
// Which access PIN applies for a given location slug ("" = no gate for that location).
function pinForLoc(raw) {
  var slug = (raw || "").toString().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (slug === "kelowna") return CHECKIN_PIN_KELOWNA;
  return CHECKIN_PIN;
}

// Server-authoritative declaration text. The client displays a copy, but THIS
// is what gets recorded — the client cannot alter the recorded declaration.
var DECLARATION =
  "The vehicle has valid insurance and registration. " +
  "Any fines linked to no insurance, registration, or illegal modifications " +
  "will be passed on to the customer. " +
  "Any vehicle left more than 5 days after completion will be charged $20 per " +
  "day plus tax, unless otherwise authorized by us.";

if (!SM_API_KEY) {
  console.error("FATAL: SM_API_KEY is not set — every check-in will fail. " +
    "Set it in the Railway service variables.");
}

// --- CORS: only our two form origins ---------------------------------------
var ALLOWED_ORIGINS = [
  "https://mjlemon1992.github.io",
  "https://mister-transmission-backend-production.up.railway.app"
];
app.use(cors({
  origin: function(origin, cb) {
    // Same-origin / non-browser requests have no Origin header; allow them —
    // the token + rate limit are the controls for those.
    if (!origin || ALLOWED_ORIGINS.indexOf(origin) !== -1) return cb(null, true);
    return cb(null, false);
  }
}));

app.use(express.json({ limit: "1mb" }));

// --- Shopmonkey client ------------------------------------------------------
function smRequest(method, apiPath, body, apiKey) {
  return new Promise(function(resolve, reject) {
    var data = body ? JSON.stringify(body) : "";
    var options = {
      hostname: SM_BASE,
      port: 443,
      path: "/v3" + apiPath,
      method: method,
      headers: {
        "Authorization": "Bearer " + (apiKey || SM_API_KEY),
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data)
      }
    };
    var req = https.request(options, function(res) {
      var chunks = [];
      res.on("data", function(c) { chunks.push(c); });
      res.on("end", function() {
        var txt = Buffer.concat(chunks).toString();
        if (res.statusCode >= 400) {
          reject(new Error("Shopmonkey " + method + " " + apiPath + " -> " + res.statusCode + ": " + txt));
        } else {
          try { resolve(JSON.parse(txt)); } catch(e) { resolve({}); }
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(15000, function() {
      req.destroy(new Error("Shopmonkey request timed out"));
    });
    if (data) req.write(data);
    req.end();
  });
}
function smPost(apiPath, body, apiKey) { return smRequest("POST", apiPath, body, apiKey); }

// --- Locations: discovered from Shopmonkey at startup (self-maintaining) ----
var LOCATIONS = {};   // slug -> { id, name }
function slugify(v) { return String(v || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
function loadLocations() {
  return smRequest("GET", "/location?limit=50").then(function(r) {
    var list = (r && r.data) || [];
    var map = {};
    list.forEach(function(l) {
      if (!l || !l.id) return;
      map[slugify(l.name)] = { id: l.id, name: l.name };
      if (/red\s*deer/i.test(l.name || "")) map.reddeer = { id: l.id, name: l.name };
      if (/kelowna/i.test(l.name || "")) map.kelowna = { id: l.id, name: l.name };
    });
    if (Object.keys(map).length) LOCATIONS = map;
    console.log("Locations loaded: " + Object.keys(LOCATIONS).map(function(k) {
      return k + "=" + LOCATIONS[k].name;
    }).join(", "));
    return LOCATIONS;
  }).catch(function(e) {
    console.error("Location discovery failed (default-location mode):", e && e.message);
    return LOCATIONS;
  });
}
loadLocations();
// Locations that live in their OWN Shopmonkey account (separate API key).
var KEYED_LOCATIONS = {
  kelowna: { name: "Kelowna", envVar: "SM_API_KEY_KELOWNA", getKey: function() { return SM_API_KEY_KELOWNA; } }
};
// Shops whose booking form is turned OFF: comma-separated slugs in CHECKIN_OFF on
// Railway, e.g. "reddeer". Clear it to turn the form back on. Enforced here, not
// just on the page, because the iPads can run an old cached copy of the form.
// Any shop without its own key files into the Red Deer account, so all of those
// count as "reddeer".
var CHECKIN_OFF = (process.env.CHECKIN_OFF || "").split(",").map(slugify).filter(Boolean);
function shopOf(raw) {
  var slug = slugify(raw);
  return Object.prototype.hasOwnProperty.call(KEYED_LOCATIONS, slug) ? slug : "reddeer";
}
function isOff(raw) { return CHECKIN_OFF.indexOf(shopOf(raw)) !== -1; }
// Closed days (booked closures, stat holidays, days the shop never opens) come
// from the ops dashboard's shop calendar. Each shop's address there is a Railway
// variable, not in this public repo. No address = the form ignores the calendar.
var closedToday = shopDay({
  reddeer: (process.env.SHOP_DAY_URL || "").trim(),
  kelowna: (process.env.SHOP_DAY_URL_KELOWNA || "").trim()
});
// Resolves a location slug to { key, locationId?, name }.
// - no slug / reddeer  -> default key (Red Deer account)
// - keyed location     -> its own API key (400 with a clear message if unconfigured)
// - discovered location-> default key + locationId within this account
function resolveLocation(raw) {
  var slug = slugify(raw);
  if (!slug || slug === "reddeer") return Promise.resolve({ key: SM_API_KEY, name: "Red Deer" });
  if (KEYED_LOCATIONS[slug]) {
    var kl = KEYED_LOCATIONS[slug];
    var k = kl.getKey();
    if (!k) {
      var e = new Error(kl.name + " is not set up yet — the " + kl.envVar + " variable must be added on Railway.");
      e.badRequest = true;
      return Promise.reject(e);
    }
    return Promise.resolve({ key: k, name: kl.name });
  }
  if (LOCATIONS[slug]) return Promise.resolve({ key: SM_API_KEY, locationId: LOCATIONS[slug].id, name: LOCATIONS[slug].name });
  // Unknown: refresh once (covers a location added after boot), then re-check.
  return loadLocations().then(function() {
    if (LOCATIONS[slug]) return { key: SM_API_KEY, locationId: LOCATIONS[slug].id, name: LOCATIONS[slug].name };
    return undefined;
  });
}

// --- Validation (exported for tests) ---------------------------------------
function digitsOf(v) { return String(v || "").replace(/\D/g, ""); }

function validateCheckin(b) {
  var isFleet = b.customerType === "fleet";
  if (isFleet) {
    if (!b.companyName) return "companyName is required for fleet customers";
  } else if (!b.firstName || !b.lastName) {
    return "firstName and lastName are required";
  }
  var yr = Number(b.year);
  if (!b.year || isNaN(yr) || yr < 1900 || yr > 2100) return "A valid vehicle year is required";
  if (!b.make || !b.model) return "Vehicle make and model are required";
  var d = digitsOf(b.phone);
  if (d.length < 10 || d.length > 11) return "A valid 10-digit phone number is required";
  return null;
}

function buildCustomerPayload(b) {
  var isFleet = b.customerType === "fleet";
  var base = {
    address1: b.address,
    city: b.city,
    postalCode: b.postcode,
    referralSource: b.source || "other",
    emails: [{ email: b.email, primary: true }],
    phoneNumbers: [{ number: b.phone, primary: true }]
  };
  if (isFleet) {
    // Fleet customers must NOT include firstName/lastName (Shopmonkey rejects them)
    base.customerType = "Fleet";
    base.companyName = b.companyName;
  } else {
    base.customerType = "Customer";
    base.firstName = b.firstName;
    base.lastName = b.lastName;
  }
  return base;
}

// --- Declaration + signature recording (non-blocking, never fails a check-in)
function attachDeclaration(orderId, customerId, b, isFleet) {
  if (!orderId || !customerId) return Promise.resolve();
  var signedBy = isFleet ? (b.companyName || "") : ((b.firstName || "") + " " + (b.lastName || "")).trim();
  var now = new Date();
  var text =
    "CUSTOMER CHECK-IN DECLARATION — agreed & signed at check-in\n" +
    "Signed by: " + signedBy + "\n" +
    "Date: " + now.toISOString() +
    " (" + now.toLocaleString("en-CA", { timeZone: "America/Edmonton" }) + " MT)\n\n" +
    DECLARATION +
    "\n\nSigned on the check-in screen: " + (b.signature ? "YES" : "NO");
  return smRequest("POST", "/message", {
    customerId: customerId,
    orderId: orderId,
    text: text,
    internal: true,
    sendEmail: false,
    sendSms: false,
    contentType: "PlainText"
  }, b.__locKey);
}

// --- Idempotency: same person+vehicle within 10 min returns the same order --
var recentCheckins = new Map();
var IDEM_TTL_MS = 10 * 60 * 1000;
function idemKey(b) {
  return crypto.createHash("sha256").update([
    b.customerType, b.firstName, b.lastName, b.companyName,
    digitsOf(b.phone), b.year, b.make, b.model, slugify(b.location)
  ].join("|").toLowerCase()).digest("hex");
}
function sweepIdem() {
  var now = Date.now();
  recentCheckins.forEach(function(v, k) {
    if (now - v.at > IDEM_TTL_MS) recentCheckins.delete(k);
  });
}

// --- Rate limit: plenty for a busy shop day, hostile to floods ---------------
// Dependency-free sliding-window limiter (30 requests / hour / IP).
var RL_WINDOW_MS = 60 * 60 * 1000;
var RL_MAX = 30;
var rlHits = new Map();
function checkinLimiter(req, res, next) {
  var ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?")
    .split(",")[0].trim();
  var now = Date.now();
  var hits = (rlHits.get(ip) || []).filter(function(t) { return now - t < RL_WINDOW_MS; });
  if (hits.length >= RL_MAX) {
    return res.status(429).json({ error: "Too many submissions from this connection — please ask a team member for help." });
  }
  hits.push(now);
  rlHits.set(ip, hits);
  if (rlHits.size > 5000) { // safety valve: never grow unbounded
    var cutoff = now - RL_WINDOW_MS;
    rlHits.forEach(function(v, k) { if (!v.length || v[v.length - 1] < cutoff) rlHits.delete(k); });
  }
  next();
}

// Tighter limiter for PIN attempts (brute-force guard): 12 / hour / IP.
var ulHits = new Map();
function unlockLimiter(req, res, next) {
  var ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?").split(",")[0].trim();
  var now = Date.now();
  var hits = (ulHits.get(ip) || []).filter(function(t) { return now - t < RL_WINDOW_MS; });
  if (hits.length >= 12) return res.status(429).json({ error: "Too many attempts \u2014 please try again later." });
  hits.push(now);
  ulHits.set(ip, hits);
  if (ulHits.size > 5000) { var c = now - RL_WINDOW_MS; ulHits.forEach(function(v, k) { if (!v.length || v[v.length - 1] < c) ulHits.delete(k); }); }
  next();
}

// --- Routes -----------------------------------------------------------------
var INDEX_PATH = fs.existsSync(path.join(__dirname, "index.html"))
  ? path.join(__dirname, "index.html")
  : path.join(__dirname, "public", "index.html");

if (fs.existsSync(path.join(__dirname, "public"))) {
  app.use(express.static(path.join(__dirname, "public")));
}

app.get("/", function(req, res) {
  res.sendFile(INDEX_PATH);
});

app.get("/health", function(req, res) {
  if (req.query.deep === "1") {
    // Deep check: verify each configured Shopmonkey key actually works.
    var checks = [smRequest("GET", "/message?limit=1").then(function() { return "ok"; }, function(e) { return "failing: " + String(e.message).slice(0, 120); })];
    checks.push(SM_API_KEY_KELOWNA
      ? smRequest("GET", "/message?limit=1", null, SM_API_KEY_KELOWNA).then(function() { return "ok"; }, function(e) { return "failing: " + String(e.message).slice(0, 120); })
      : Promise.resolve("not configured"));
    Promise.all(checks).then(function(r) {
      var degraded = /failing/.test(r[0]) || /failing/.test(r[1]);
      res.status(degraded ? 502 : 200).json({ status: degraded ? "degraded" : "ok", reddeer: r[0], kelowna: r[1] });
    });
  } else {
    res.json({ status: "ok", smKeyPresent: !!SM_API_KEY });
  }
});

// Ops helper: check a specific order's note count (token-gated, read-only).
app.get("/status/:orderId", function(req, res) {
  if ((req.query.token || "") !== CHECKIN_TOKEN) return res.status(403).json({ error: "forbidden" });
  var kl = KEYED_LOCATIONS[slugify(req.query.loc)];
  var key = (kl && kl.getKey()) || SM_API_KEY;
  var order;
  smRequest("GET", "/order/" + req.params.orderId, null, key).then(function(r) {
    order = r.data || {};
    var vid = order.vehicleId;
    if (!vid) return null;
    return smRequest("GET", "/vehicle/" + vid, null, key).catch(function() { return null; });
  }).then(function(vr) {
    res.json({
      messageCount: order.messageCount,
      name: order.coalescedName,
      locationId: order.locationId,
      licensePlate: (vr && vr.data && vr.data.licensePlate) || null
    });
  }).catch(function() {
    res.status(502).json({ error: "upstream" });
  });
});

// Ops helper: the discovered location slug map (token-gated, read-only).
app.get("/locations", function(req, res) {
  if ((req.query.token || "") !== CHECKIN_TOKEN) return res.status(403).json({ error: "forbidden" });
  loadLocations().then(function(map) {
    var keyed = {};
    Object.keys(KEYED_LOCATIONS).forEach(function(k) {
      keyed[k] = { name: KEYED_LOCATIONS[k].name, configured: !!KEYED_LOCATIONS[k].getKey() };
    });
    res.json({ discovered: map, separateAccounts: keyed });
  });
});

// Public: does this deployment require a device-access PIN (boolean only \u2014 never
// the PIN itself), is this shop's form turned off, and is the shop closed today?
app.get("/config", function(req, res) {
  var loc = req.query.loc;
  var off = isOff(loc);
  (off ? Promise.resolve(false) : closedToday(shopOf(loc))).then(function(shut) {
    res.set("Cache-Control", "no-store");   // the form asks again through the day
    res.json({ pinRequired: !!pinForLoc(loc), closed: off, closedToday: shut });
  });
});

// Verify a device-access PIN server-side. The real PIN lives only in CHECKIN_PIN (env), never in the page.
app.post("/unlock", unlockLimiter, function(req, res) {
  var required = pinForLoc(req.body && req.body.loc);
  if (!required) return res.json({ ok: true });                          // gate disabled for this location
  var pin = ((req.body && req.body.pin) || "").toString().trim();
  if (pin && pin === required) return res.json({ ok: true });
  return res.status(401).json({ error: "Incorrect PIN" });
});

app.post("/checkin", checkinLimiter, function(req, res) {
  if ((req.headers["x-checkin-token"] || "") !== CHECKIN_TOKEN) {
    return res.status(403).json({ error: "Unauthorized" });
  }
  var b = req.body || {};
  if (isOff(b.location)) {
    return res.status(410).json({ error: "Online check-in is closed at this location \u2014 please see the front desk." });
  }
  var isFleet = b.customerType === "fleet";

  var invalid = validateCheckin(b);
  if (invalid) return res.status(400).json({ error: invalid });

  // Idempotency: a retry/double-tap inside 10 min returns the original order.
  sweepIdem();
  var key = idemKey(b);
  var cached = recentCheckins.get(key);
  if (cached) {
    console.log("checkin: duplicate within TTL, returning original order " + cached.result.orderId);
    return res.json(Object.assign({ duplicate: true }, cached.result));
  }

  var customerId, vehicleId, orderId;
  var step = "location";

  resolveLocation(b.location)
  .then(function(loc) {
    if (loc === undefined) {
      var err = new Error("Unknown location: " + b.location);
      err.badRequest = true;
      throw err;
    }
    b.__locKey = loc.key;
    b.__locationId = loc.locationId;
    step = "customer";
    var cp = buildCustomerPayload(b);
    if (b.__locationId) { cp.locationIds = [b.__locationId]; cp.locationId = b.__locationId; }
    return smPost("/customer", cp, b.__locKey);
  })
  .then(function(cd) {
    customerId = cd.data && cd.data.id;
    step = "vehicle";
    var vp = {
      customerId: customerId,
      year: Number(b.year),
      make: b.make,
      model: b.model,
      size: b.vsize || "LightDuty",
      color: b.color || "Other"
    };
    if (b.plate && b.plate.trim()) vp.licensePlate = b.plate.trim().toUpperCase();
    if (b.__locationId) vp.locationId = b.__locationId;
    return smPost("/vehicle", vp, b.__locKey);
  })
  .then(function(vd) {
    vehicleId = vd.data && vd.data.id;
    step = "order";
    var orderName = b.year + " " + b.make + " " + b.model;
    orderName += " - " + (isFleet ? b.companyName : b.firstName + " " + b.lastName);
    var op = {
      customerId: customerId,
      vehicleId: vehicleId,
      name: orderName,
      statusLabel: "Estimate"
    };
    if (b.__locationId) op.locationId = b.__locationId;
    return smPost("/order", op, b.__locKey);
  })
  .then(function(od) {
    orderId = od.data && od.data.id;
    var result = { success: true, customerId: customerId, vehicleId: vehicleId, orderId: orderId };
    recentCheckins.set(key, { at: Date.now(), result: result });
    res.json(result);
    // Record declaration + signature after responding, so a failure here can
    // never block the customer's check-in.
    attachDeclaration(orderId, customerId, b, isFleet)
      .catch(function(e) {
        console.error("declaration/signature recording failed for order " + orderId + ":", e && e.message);
      });
  })
  .catch(function(err) {
    if (err && err.badRequest) {
      return res.status(400).json({ error: err.message });
    }
    console.error("CHECKIN FAILED at step '" + step + "':", err && err.message);
    if (customerId && !orderId) {
      console.error("ORPHAN WARNING: customer " + customerId +
        (vehicleId ? " + vehicle " + vehicleId : "") +
        " created in Shopmonkey without an order — clean up manually.");
    }
    res.status(500).json({ error: "Unable to complete check-in — please ask a team member for help." });
  });
});

// VoIP call-intelligence module (checkin repo only). Opt-in via env.
if (process.env.VOIP_ENABLED === "1" && fs.existsSync(path.join(__dirname, "voip"))) {
  require("./voip").start(app);
}

if (require.main === module) {
  app.listen(PORT, function() {
    console.log("Server running on port " + PORT);
  });
}

module.exports = { app: app, validateCheckin: validateCheckin, buildCustomerPayload: buildCustomerPayload, DECLARATION: DECLARATION };
