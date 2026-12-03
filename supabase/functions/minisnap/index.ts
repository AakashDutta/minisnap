// MiniSnap Edge Function: secure uploads, guest access and admin session list.
// Deploy as function name "minisnap". Set secrets:
// MINISNAP_ADMIN_KEY, MINISNAP_BOOTH_PIN (8 digits), MINISNAP_BOOTH_TOKEN_SECRET (32+ chars). Supabase injects SUPABASE_URL and SUPABASE_SECRET_KEYS.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-minisnap-admin, x-minisnap-booth",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

const hex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

function base64url(bytes: Uint8Array) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function signBoothPayload(payload: string, secret: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  return base64url(signature);
}

async function validBoothToken(token: string, secret: string) {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const expected = await signBoothPayload(parts[0], secret);
  if (expected.length !== parts[1].length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ parts[1].charCodeAt(i);
  if (mismatch !== 0) return false;
  try {
    const encoded = parts[0].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(encoded + '='.repeat((4 - encoded.length % 4) % 4)));
    return payload.exp > Math.floor(Date.now() / 1000);
  } catch { return false; }
}

async function sha256(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

function adminOk(req: Request) {
  const expected = Deno.env.get("MINISNAP_ADMIN_KEY") ?? "";
  const supplied = req.headers.get("x-minisnap-admin") ?? "";
  return expected.length >= 32 && supplied.length === expected.length && supplied === expected;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const url = new URL(req.url);
  const action = url.searchParams.get("action");
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
  const serviceKey = secretKeys.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const adminKey = Deno.env.get("MINISNAP_ADMIN_KEY") ?? "";
  const boothPin = Deno.env.get("MINISNAP_BOOTH_PIN") ?? "";
  const boothTokenSecret = Deno.env.get("MINISNAP_BOOTH_TOKEN_SECRET") ?? "";
  if (!supabaseUrl || !serviceKey || adminKey.length < 32) {
    return json({ error: "Server is not configured. Check Edge Function secrets." }, 500);
  }

  const db = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    if (action === "booth-auth" && req.method === "POST") {
      if (!/^\d{8}$/.test(boothPin) || boothTokenSecret.length < 32) return json({ error: "Booth PIN is not configured. Set the booth secrets in Supabase." }, 503);
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
      const ipHash = await sha256(ip);
      const { data: allowed, error: limitError } = await db.rpc("minisnap_check_booth_attempt", { p_ip_hash: ipHash });
      if (limitError) return json({ error: "Booth sign-in protection is not configured. Run the MiniSnap PIN SQL setup." }, 503);
      if (!allowed) return json({ error: "Too many PIN attempts. Wait 15 minutes and try again." }, 429);
      const body = await req.json();
      const supplied = String(body.pin ?? "");
      if (supplied.length !== boothPin.length || supplied !== boothPin) return json({ error: "Incorrect booth PIN." }, 401);
      const payload = base64url(new TextEncoder().encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60 })));
      const signature = await signBoothPayload(payload, boothTokenSecret);
      return json({ ok: true, boothToken: payload + "." + signature, expiresIn: 43200 });
    }

    if (action === "reserve" && req.method === "POST") {
      const boothToken = req.headers.get("x-minisnap-booth") ?? "";
      if (boothTokenSecret.length < 32 || !await validBoothToken(boothToken, boothTokenSecret)) {
        return json({ error: "Booth session expired. Enter the booth PIN again." }, 401);
      }

      const token = hex(crypto.getRandomValues(new Uint8Array(32)));
      const tokenHash = await sha256(token);
      const id = crypto.randomUUID();
      const storagePath = `${id}.jpg`;
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const { error: insertError } = await db.from("photo_sessions").insert({
        id, token_hash: tokenHash, storage_path: storagePath, expires_at: expiresAt, status: "uploading",
      });
      if (insertError) return json({ error: insertError.message }, 500);
      return json({ ok: true, token, expiresAt });
    }

    if (action === "create" && req.method === "POST") {
      const boothToken = req.headers.get("x-minisnap-booth") ?? "";
      if (boothTokenSecret.length < 32 || !await validBoothToken(boothToken, boothTokenSecret)) {
        return json({ error: "Booth session expired. Enter the booth PIN again." }, 401);
      }

      const body = await req.json();
      let token = String(body.token ?? "");
      let session: { id: string; storage_path: string; expires_at: string; status: string } | null = null;

      if (token) {
        if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "Invalid upload reservation. Create a new QR code." }, 400);
        const tokenHash = await sha256(token);
        const { data, error: sessionError } = await db.from("photo_sessions")
          .select("id,storage_path,expires_at,status")
          .eq("token_hash", tokenHash).maybeSingle();
        if (sessionError || !data || new Date(data.expires_at).getTime() <= Date.now()) {
          return json({ error: "This upload reservation has expired. Create a new QR code." }, 404);
        }
        session = data;
      } else {
        // Backward compatibility for the existing main-branch frontend, which uploads without a reservation.
        token = hex(crypto.getRandomValues(new Uint8Array(32)));
        const tokenHash = await sha256(token);
        const id = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        const storagePath = `${id}.jpg`;
        const { error: insertError } = await db.from("photo_sessions").insert({
          id, token_hash: tokenHash, storage_path: storagePath, expires_at: expiresAt, status: "uploading",
        });
        if (insertError) return json({ error: insertError.message }, 500);
        session = { id, storage_path: storagePath, expires_at: expiresAt, status: "uploading" };
      }

      if (!session || !["uploading", "failed", "ready"].includes(session.status)) {
        return json({ error: "This photo session cannot be uploaded." }, 409);
      }

      const dataUrl = String(body.image ?? "");
      const match = dataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return json({ error: "A JPEG image is required." }, 400);
      const binary = atob(match[1]);
      if (binary.length > 5 * 1024 * 1024) return json({ error: "Image exceeds 5 MB." }, 413);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      await db.from("photo_sessions").update({ status: "uploading" }).eq("id", session.id);
      const { error: uploadError } = await db.storage.from("photo-strips").upload(session.storage_path, bytes, {
        contentType: "image/jpeg",
        upsert: true,
      });
      if (uploadError) {
        await db.from("photo_sessions").update({ status: "failed" }).eq("id", session.id);
        return json({ error: uploadError.message }, 500);
      }

      const { error: readyError } = await db.from("photo_sessions")
        .update({ status: "ready" }).eq("id", session.id);
      if (readyError) return json({ error: "The photo uploaded, but the session status could not be updated. Tap retry to finish." }, 500);
      return json({ ok: true, token, expiresAt: session.expires_at });
    }

    if (action === "guest" && req.method === "GET") {
      const token = url.searchParams.get("token") ?? "";
      if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "Invalid or expired MiniSnap link." }, 404);
      const tokenHash = await sha256(token);
      const { data: session, error } = await db.from("photo_sessions")
        .select("id,storage_path,expires_at,guest_access_count,status")
        .eq("token_hash", tokenHash).maybeSingle();
      if (error || !session || new Date(session.expires_at).getTime() <= Date.now()) {
        return json({ error: "This MiniSnap link has expired or is unavailable." }, 404);
      }
      if (session.status === "uploading") {
        return json({ ok: false, processing: true, message: "Your photo is still uploading." }, 202);
      }
      if (session.status !== "ready") {
        return json({ error: "The photo upload did not complete. Please ask the booth operator to retry." }, 409);
      }
      const { data: signed, error: signError } = await db.storage.from("photo-strips")
        .createSignedUrl(session.storage_path, 60 * 10);
      const { data: download, error: downloadError } = await db.storage.from("photo-strips")
        .createSignedUrl(session.storage_path, 60 * 10, { download: "MiniSnap-Memory.jpg" });
      if (signError || downloadError || !signed?.signedUrl || !download?.signedUrl) {
        return json({ error: "Could not prepare your photo." }, 500);
      }
      await db.from("photo_sessions").update({
        last_accessed_at: new Date().toISOString(),
        guest_access_count: (session.guest_access_count ?? 0) + 1,
      }).eq("id", session.id);
      return json({ ok: true, imageUrl: signed.signedUrl, downloadUrl: download.signedUrl, expiresAt: session.expires_at });
    }



    if (action === "admin" && req.method === "GET") {
      if (!adminOk(req)) return json({ error: "Admin authorization failed." }, 401);
      const { data, error } = await db.from("photo_sessions")
        .select("id,storage_path,created_at,expires_at,last_accessed_at,guest_access_count,status")
        .order("created_at", { ascending: false }).limit(150);
      if (error) return json({ error: error.message }, 500);

      const sessions = [];
      const rows = data ?? [];
      for (let offset = 0; offset < rows.length; offset += 25) {
        const batch = await Promise.all(rows.slice(offset, offset + 25).map(async (session) => {
          let photoUrl: string | null = null;
          if (session.status === "ready") {
            const { data: signed } = await db.storage.from("photo-strips")
              .createSignedUrl(session.storage_path, 60 * 60);
            photoUrl = signed?.signedUrl ?? null;
          }
          return {
            id: session.id,
            created_at: session.created_at,
            expires_at: session.expires_at,
            last_accessed_at: session.last_accessed_at,
            guest_access_count: session.guest_access_count,
            status: session.status,
            photoUrl,
          };
        }));
        sessions.push(...batch);
      }
      return json({ ok: true, sessions });
    }



    if (action === "delete-expired" && req.method === "POST") {
      if (!adminOk(req)) return json({ error: "Admin authorization failed." }, 401);
      const now = new Date().toISOString();
      const { data: expired, error } = await db.from("photo_sessions")
        .select("id,storage_path").lte("expires_at", now).limit(500);
      if (error) return json({ error: error.message }, 500);
      if (!expired?.length) return json({ ok: true, deleted: 0 });
      const paths = expired.map((s) => s.storage_path);
      const { error: removeError } = await db.storage.from("photo-strips").remove(paths);
      if (removeError) return json({ error: removeError.message }, 500);
      const ids = expired.map((s) => s.id);
      const { error: deleteError } = await db.from("photo_sessions").delete().in("id", ids);
      if (deleteError) return json({ error: deleteError.message }, 500);
      return json({ ok: true, deleted: ids.length });
    }

    return json({ error: "Unknown action." }, 404);
  } catch (err) {
    console.error(err);
    return json({ error: "Unexpected server error." }, 500);
  }
});
