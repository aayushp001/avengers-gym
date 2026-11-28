// Netlify serverless function: the only place that talks to Salesforce.
// Required env vars: see README.md
const crypto = require("crypto");
const E = process.env;
const SF_URL = "https://" + String(E.SF_INSTANCE_URL || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const V = "v61.0";
const GENDERS = ["Male", "Female", "Other"];
const PAY_MODES = ["Cash", "UPI", "Card"];
const GOALS = ["Weight Loss", "Muscle Gain", "General Fitness", "Endurance", "Flexibility"];
const SECRET = E.APP_SECRET || "change-me";

const json = (code, body) => ({
  statusCode: code,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const digits = (s) => String(s || "").replace(/\D/g, "").slice(-10);
const sign = (o) => {
  const p = Buffer.from(JSON.stringify(o)).toString("base64url");
  return p + "." + crypto.createHmac("sha256", SECRET).update(p).digest("base64url");
};
const verify = (t) => {
  const [p, s] = String(t || "").split(".");
  if (!p || !s) return null;
  const good = crypto.createHmac("sha256", SECRET).update(p).digest("base64url");
  if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
  const o = JSON.parse(Buffer.from(p, "base64url").toString());
  return o.exp > Date.now() ? o : null;
};
const otpHash = (phone, code, exp) =>
  crypto.createHmac("sha256", SECRET).update(`${phone}:${code}:${exp}`).digest("hex");

let tokenCache = { value: null, at: 0 };
async function sfToken() {
  if (tokenCache.value && Date.now() - tokenCache.at < 25 * 60 * 1000) return tokenCache;
  const r = await fetch(`${SF_URL}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: E.SF_CLIENT_ID,
      client_secret: E.SF_CLIENT_SECRET,
    }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error("Salesforce auth failed");
  tokenCache = { value: d.access_token, at: Date.now() };
  return tokenCache;
}
async function sf(path, opts = {}) {
  const t = await sfToken();
  const r = await fetch(`${SF_URL}/services/data/${V}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${t.value}`, "Content-Type": "application/json" },
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(JSON.stringify(d));
  return d;
}
const soql = (q) => sf(`/query?q=${encodeURIComponent(q)}`).then((d) => d.records);

async function whatsapp(phone, template, params) {
  const r = await fetch(`https://graph.facebook.com/v21.0/${E.WA_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${E.WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: "91" + phone,
      type: "template",
      template: {
        name: template,
        language: { code: "en" },
        components: [
          { type: "body", parameters: params.map((p) => ({ type: "text", text: String(p) })) },
          // Authentication templates also need the code in the copy-code button:
          ...(template === (E.WA_OTP_TEMPLATE || "login_otp")
            ? [{ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: String(params[0]) }] }]
            : []),
        ],
      },
    }),
  });
  if (!r.ok) throw new Error("WhatsApp send failed: " + (await r.text()));
}

const actions = {
  async plans() {
    const rows = await soql(
      "SELECT Id, Name, Membership_Type__c, Plan_Duration__c, Price__c FROM Membership_Plan__c ORDER BY Price__c"
    );
    return rows.map((p) => ({
      id: p.Id, name: p.Name, type: p.Membership_Type__c, duration: p.Plan_Duration__c, price: p.Price__c,
    }));
  },

  async trainers() {
    const rows = await soql("SELECT Id, Name, Photo__c, Speciality__c, Bio__c FROM Gym_Trainer__c ORDER BY Name");
    return rows.map((t) => ({ id: t.Id, name: t.Name, photo: t.Photo__c, speciality: t.Speciality__c, bio: t.Bio__c }));
  },

  async contact(b) {
    if (!b.name || !digits(b.phone)) throw new Error("Name and phone are required");
    await sf("/sobjects/Lead", {
      method: "POST",
      body: JSON.stringify({
        LastName: String(b.name).slice(0, 80), Company: "Website enquiry",
        Phone: digits(b.phone), Description: String(b.message || "").slice(0, 2000), LeadSource: "Web",
      }),
    });
    return { ok: true };
  },

  // Creates the Gym_Member__c record directly. Price, duration and unit come from the
  // plan in Salesforce, never from the browser. Required fields on Gym_Member__c:
  // Name, Gender__c, Phone__c, Registration_Date__c, Subscription_Duration__c,
  // Duration_Unit__c, Total_Amount__c, Amount_Paid__c, Membership_Plan__c.
  async register(b) {
    const phone = digits(b.phone);
    const name = String(b.name || "").trim();
    if (!name || phone.length !== 10 || !b.planId) throw new Error("Name, 10-digit phone and plan are required");
    if (!GENDERS.includes(b.gender)) throw new Error("Please select your gender");
    if (!/^[a-zA-Z0-9]{15,18}$/.test(b.planId)) throw new Error("Invalid plan");
    if (b.paymentMode && !PAY_MODES.includes(b.paymentMode)) throw new Error("Invalid payment mode");
    if (b.goal && !GOALS.includes(b.goal)) throw new Error("Invalid fitness goal");
    const [plan] = await soql(
      `SELECT Id, Price__c, Duration__c, Duration_Unit__c FROM Membership_Plan__c WHERE Id = '${b.planId}' LIMIT 1`
    );
    if (!plan) throw new Error("That plan is no longer available. Please choose another.");
    const dup = await soql(`SELECT Id FROM Gym_Member__c WHERE Phone__c LIKE '%${phone}' LIMIT 1`);
    if (dup.length) throw new Error("This phone number is already registered. Please log in.");
    const num = (v) => (Number(v) > 0 ? Number(v) : null);
    // Today's date in India (the gym's timezone), as YYYY-MM-DD.
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    await sf("/sobjects/Gym_Member__c", {
      method: "POST",
      body: JSON.stringify({
        Name: name.slice(0, 80),
        Phone__c: phone,
        Gender__c: b.gender,
        Email__c: b.email ? String(b.email).slice(0, 80) : null,
        Age__c: num(b.age), Height_cm__c: num(b.height), Weight_in_Kg__c: num(b.weight),
        Fitness_Goal__c: b.goal || null,
        Membership_Plan__c: plan.Id,
        Registration_Date__c: today,
        Subscription_Duration__c: plan.Duration__c || 30,
        Duration_Unit__c: plan.Duration_Unit__c || "Days",
        Total_Amount__c: plan.Price__c || 0,
        Amount_Paid__c: 0, // paid at the gym on the first visit
        Payment_Mode__c: b.paymentMode || null,
      }),
    });
    return { ok: true };
  },

  async otpRequest(b) {
    const phone = digits(b.phone);
    const m = await soql(`SELECT Id FROM Gym_Member__c WHERE Phone__c LIKE '%${phone}' LIMIT 1`);
    // Same answer whether or not the member exists, so numbers can't be probed.
    if (m.length) {
      const code = String(crypto.randomInt(100000, 1000000));
      const exp = Date.now() + 5 * 60 * 1000;
      await whatsapp(phone, E.WA_OTP_TEMPLATE || "login_otp", [code]);
      return { ok: true, challenge: sign({ p: phone, exp, h: otpHash(phone, code, exp) }) };
    }
    const exp = Date.now() + 5 * 60 * 1000;
    return { ok: true, challenge: sign({ p: phone, exp, h: "none" }) };
  },

  async otpVerify(b) {
    const c = verify(b.challenge);
    if (!c || c.h === "none" || otpHash(c.p, String(b.code), c.exp) !== c.h) throw new Error("Wrong or expired code");
    return { ok: true, session: sign({ p: c.p, exp: Date.now() + 2 * 60 * 60 * 1000 }) };
  },

  async me(b) {
    const s = verify(b.session);
    if (!s) throw new Error("Session expired. Please log in again.");
    const [m] = await soql(
      "SELECT Name, Registration_Date__c, Subscription_End_Date__c, Total_Amount__c, Amount_Paid__c, Amount_Remaining__c, Membership_Plan__r.Name " +
      `FROM Gym_Member__c WHERE Phone__c LIKE '%${s.p}' LIMIT 1`
    );
    if (!m) throw new Error("Member not found");
    return {
      name: m.Name, plan: m.Membership_Plan__r && m.Membership_Plan__r.Name,
      start: m.Registration_Date__c, end: m.Subscription_End_Date__c,
      active: new Date(m.Subscription_End_Date__c) >= new Date(new Date().toDateString()),
      total: m.Total_Amount__c, paid: m.Amount_Paid__c, remaining: m.Amount_Remaining__c,
    };
  },
};

exports.handler = async (event) => {
  try {
    const q = event.queryStringParameters || {};
    const b = event.body ? JSON.parse(event.body) : {};
    const name = (q.action || b.action || "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!actions[name]) return json(404, { error: "Unknown action" });
    return json(200, await actions[name](b));
  } catch (e) {
    console.error(e);
    return json(400, { error: /^[[{]/.test(e.message) ? "Something went wrong. Please try again." : e.message });
  }
};
