// @ts-ignore Deno resolves remote modules at Edge Function runtime.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
// @ts-ignore Deno resolves remote modules at Edge Function runtime.
import { createRemoteJWKSet, jwtVerify } from "https://esm.sh/jose@5.9.6";

const denoRuntime = (globalThis as unknown as {
  Deno?: {
    env: { get(key: string): string | undefined };
    serve(handler: (req: Request) => Promise<Response>): void;
  };
}).Deno;
const envGet = (key: string) => denoRuntime?.env.get(key) || "";
\nconst GOOGLE_SECURE_TOKEN_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);
const ALLOWED_ORIGIN = "https://livraison.jikjikoox.com";

function cors(req: Request) {
  const origin = req.headers.get("origin") || "";
  return {
    ...(origin === ALLOWED_ORIGIN ? { "Access-Control-Allow-Origin": ALLOWED_ORIGIN } : {}),
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function reply(req: Request, body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function serviceKey(): string {
  const direct = envGet("SUPABASE_SERVICE_ROLE_KEY");
  if (direct) return direct;
  const raw = envGet("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const value = parsed.default;
      if (typeof value === "string") {
        if (value.startsWith("sb_secret_")) return value;
        const resolved = envGet(value);
        if (resolved) return resolved;
      }
    } catch {
      // Fail closed below.
    }
  }
  throw new Error("Supabase service key missing");
}

function normalizePhone(value: unknown): string {
  let digits = typeof value === "string" ? value.replace(/[^0-9]/g, "") : "";
  if (digits.startsWith("00221")) digits = digits.slice(2);
  if (digits.length === 9) digits = "221" + digits;
  return digits;
}

function sha256Hex(value: string): Promise<string> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)).then((buffer) =>
    Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("")
  );
}

const handleRequest = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return reply(req, { error: "Method not allowed" }, 405);

  try {
    const authHeader = req.headers.get("authorization") || "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return reply(req, { error: "Connexion livreur requise" }, 401);

    const projectId = envGet("FIREBASE_PROJECT_ID") || "livraisonjikjikoox";
    const { payload } = await jwtVerify(match[1], GOOGLE_SECURE_TOKEN_JWKS, {
      issuer: "https://securetoken.google.com/" + projectId,
      audience: projectId,
    });
    const firebaseUid = String(payload.sub || "");
    const firebasePhone = normalizePhone(payload.phone_number);
    if (!firebaseUid || !/^221[37][0-9]{8}$/.test(firebasePhone)) {
      return reply(req, { error: "Téléphone Firebase vérifié requis" }, 403);
    }

    const body = await req.json().catch(() => null);
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    const amount = Number(body?.amount);
    const orderReference = typeof body?.order_reference === "string" ? body.order_reference.trim() : "";
    if (token.length < 30 || token.length > 200 || !orderReference || !Number.isFinite(amount) || amount <= 0) {
      return reply(req, { error: "QR ou montant invalide" }, 400);
    }

    const supabaseUrl = envGet("SUPABASE_URL");
    if (!supabaseUrl) throw new Error("Supabase URL missing");
    const admin = createClient(supabaseUrl, serviceKey(), {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: driver, error: driverError } = await admin
      .from("express_drivers")
      .select("id, firebase_uid, phone, role, account_status")
      .eq("firebase_uid", firebaseUid)
      .maybeSingle();
    if (driverError) throw driverError;
    if (!driver || driver.role !== "courier" || driver.account_status !== "active") {
      return reply(req, { error: "Compte livreur non actif ou non autorisé" }, 403);
    }
    if (normalizePhone(driver.phone) !== firebasePhone) {
      return reply(req, { error: "Le téléphone vérifié ne correspond pas au profil livreur" }, 403);
    }

    const tokenHash = await sha256Hex(token);
    const { data: qr, error: qrError } = await admin
      .from("cod_qr_tokens")
      .select("order_id, expires_at, used_at, revoked_at")
      .eq("token_hash", tokenHash)
      .maybeSingle();
    if (qrError) throw qrError;
    if (!qr || qr.used_at || qr.revoked_at || Date.parse(qr.expires_at) <= Date.now()) {
      return reply(req, { error: "QR expiré, révoqué ou déjà utilisé" }, 409);
    }

    const { data: order, error: orderError } = await admin
      .from("orders")
      .select("id, order_number, tracking_code, total_amount, paid_amount, payment_method, payment_status, cod_settlement_status, status")
      .eq("id", qr.order_id)
      .maybeSingle();
    if (orderError) throw orderError;
    if (!order) return reply(req, { error: "Commande introuvable" }, 404);

    const references = [String(order.tracking_code || ""), String(order.order_number || "")].filter(Boolean);
    if (!references.includes(orderReference)) return reply(req, { error: "QR différent de la mission" }, 403);
    if (!["cod", "cash on delivery", "paiement à la livraison", "paiement a la livraison"].includes(String(order.payment_method || "").toLowerCase())) {
      return reply(req, { error: "Commande non COD" }, 422);
    }
    if (["paid", "completed", "succeeded", "refunded"].includes(String(order.payment_status || "").toLowerCase())
      || ["paid_cash", "paid_qr_or_om"].includes(String(order.cod_settlement_status || "").toLowerCase())) {
      return reply(req, { error: "Commande déjà réglée" }, 409);
    }
    if (["cancelled", "canceled", "returned", "refund_pending", "refunded"].includes(String(order.status || "").toLowerCase())) {
      return reply(req, { error: "Commande non payable" }, 409);
    }

    const { data: shipment, error: shipmentError } = await admin
      .from("shipments")
      .select("driver_phone")
      .eq("order_id", order.id)
      .maybeSingle();
    if (shipmentError) throw shipmentError;
    if (!shipment || normalizePhone(shipment.driver_phone) !== firebasePhone) {
      return reply(req, { error: "Commande non affectée à votre compte livreur" }, 403);
    }

    const due = Math.max(0, Number(order.total_amount || 0) - Number(order.paid_amount || 0));
    if (due <= 0 || Math.round(amount * 100) !== Math.round(due * 100)) {
      return reply(req, { ok: false, reason: "amount_mismatch", amount_due: due, message: "Le montant saisi ne correspond pas au montant dû." }, 409);
    }

    const { data, error } = await admin.rpc("record_cod_qr_payment", {
      p_token_hash: tokenHash,
      p_courier_ref: firebaseUid,
      p_amount: amount,
    });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    if (!result?.ok) return reply(req, { ok: false, reason: result?.reason || "rejected", message: "Paiement non validé.", amount_due: result?.amount_due ?? null }, 409);

    return reply(req, {
      ok: true,
      message: "Encaissement confirmé et enregistré.",
      order_reference: result.order_reference,
      amount: result.amount,
      currency: result.currency,
      payment_id: result.payment_id,
      confirmed_at: result.confirmed_at,
    });
  } catch (error) {
    console.error("express-cod-payment-confirm", error);
    return reply(req, { error: "Impossible de vérifier le QR ou confirmer le paiement." }, 500);
  }
};\n\nif (denoRuntime?.serve) {\n  denoRuntime.serve(handleRequest);\n}\n