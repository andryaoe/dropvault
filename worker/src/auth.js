const encoder = new TextEncoder();

function toBase64Url(bytes) {
  let str = "";
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function signHmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return new Uint8Array(sig);
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyAdminPassword(inputPassword, env) {
  if (!env.ADMIN_PASSWORD || typeof inputPassword !== "string") return false;
  const a = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(inputPassword)));
  const b = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(env.ADMIN_PASSWORD)));
  return constantTimeEqual(a, b);
}

export async function issueAdminToken(env) {
  if (!env.AUTH_SECRET) throw new Error("AUTH_SECRET is not configured on Worker");
  const now = Math.floor(Date.now() / 1000);
  const payload = toBase64Url(encoder.encode(JSON.stringify({
    role: "admin",
    iat: now,
    exp: now + 60 * 60 * 24
  })));
  const sig = toBase64Url(await signHmac(env.AUTH_SECRET, payload));
  return `${payload}.${sig}`;
}

export async function verifyAdminRequest(request, env) {
  if (!env.AUTH_SECRET) return false;
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 2) return false;

  try {
    const [payloadB64, sigB64] = parts;
    const expectedSig = await signHmac(env.AUTH_SECRET, payloadB64);
    const actualSig = fromBase64Url(sigB64);
    if (!constantTimeEqual(expectedSig, actualSig)) return false;

    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
    const now = Math.floor(Date.now() / 1000);
    return payload.role === "admin" && typeof payload.exp === "number" && payload.exp > now;
  } catch {
    return false;
  }
}
