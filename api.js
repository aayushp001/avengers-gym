// Netlify serverless function: the only place that talks to Salesforce.
// Required env vars: see README.md
const crypto = require("crypto");
const E = process.env;
const V = "v61.0";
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
  const r = await fetch(`${E.SF_INSTANCE_URL}/services/oauth2/token`, {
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
  const r = await fetch(`${E.SF_INSTANCE_URL}/services/data/${V}${path}`, {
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
      "SELECT Id, Name, Membership_Type__c, Plan_Duration__c, Plan_Price__c FROM Membership_Plan__c ORDER BY Plan_Price__c"
    );
    return rows.map((p) => ({
      id: p.Id, name: p.Name, type: p.Membership_Type__c, duration: p.Plan_Duration__c, price: p.Plan_Price__c,
    }));
  },

  async trainers() {
    const rows = await soql("SELECT Id, Name, Photo_URL__c, Speciality__c, Bio__c FROM Trainer__c");
    return rows.map((t) => ({ id: t.Id, name: t.Name, photo: t.Photo_URL__c, speciality: t.Speciality__c, bio: t.Bio__c }));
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

  // Calls your existing autolaunched flow. The flow looks up price from the plan,
  // so the browser never sends an amount.
  async register(b) {
    const phone = digits(b.phone);
    if (!b.name || phone.length !== 10 || !b.planId) throw new Error("Name, 10-digit phone and plan are required");
    if (!/^[a-zA-Z0-9]{15,18}$/.test(b.planId)) throw new Error("Invalid plan");
    const dup = await soql(`SELECT Id FROM Gym_Member__c WHERE Phone__c LIKE '%${phone}' LIMIT 1`);
    if (dup.length) throw new Error("This phone number is already registered. Please log in.");
    await sf(`/actions/custom/flow/${E.SF_REGISTER_FLOW}`, {
      method: "POST",
      body: JSON.stringify({
        inputs: [{
          memberName: b.name, phone, email: b.email || "", gender: b.gender || "",
          age: Number(b.age) || null, height: Number(b.height) || null, weight: Number(b.weight) || null,
          planId: b.planId, subscriptionDuration: Number(b.duration) || 1,
          paymentMode: "Pay at gym", amountPaid: 0, whatsappOptIn: !!b.optIn,
        }],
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
      "SELECT Name, Registration_Date__c, Registration_End_Date__c, Total_Amount__c, Amount_Paid__c, Amount_Remaining__c, Membership_Plan__r.Name " +
      `FROM Gym_Member__c WHERE Phone__c LIKE '%${s.p}' LIMIT 1`
    );
    if (!m) throw new Error("Member not found");
    return {
      name: m.Name, plan: m.Membership_Plan__r && m.Membership_Plan__r.Name,
      start: m.Registration_Date__c, end: m.Registration_End_Date__c,
      active: new Date(m.Registration_End_Date__c) >= new Date(new Date().toDateString()),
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
    return json(400, { error: e.message.startsWith("{") ? "Something went wrong. Please try again." : e.message });
  }
};
