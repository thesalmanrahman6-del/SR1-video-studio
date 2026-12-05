import { getStore } from "@netlify/blobs";

const WIZZX_BASE = "https://api.wizzx.ai";

export async function handler(event, context) {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-studio-pin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }

  // 1. PUBLIC HTTPS IMAGE BRIDGE (/.netlify/functions/studio/img/<id>)
  const path = event.path || "";
  const imgMatch = path.match(/\/img\/([a-zA-Z0-9_-]+)$/);
  if (event.httpMethod === "GET" && imgMatch) {
    try {
      const imgId = imgMatch[1];
      const store = getStore("sr1-ref-bridge");
      const record = await store.get(imgId, { type: "json" });

      if (!record || !record.base64) {
        return { statusCode: 404, body: "Image not found or expired" };
      }

      return {
        statusCode: 200,
        headers: {
          "Content-Type": record.mime || "image/png",
          "Cache-Control": "public, max-age=3600"
        },
        body: record.base64,
        isBase64Encoded: true
      };
    } catch (err) {
      return { statusCode: 500, body: "Bridge error: " + err.message };
    }
  }

  // 2. PIN SECURITY CHECK FOR ALL POST ACTIONS
  const jsonHeaders = { ...headers, "Content-Type": "application/json" };

  try {
    const clientPin = event.headers["x-studio-pin"] || "";
    const serverPin = process.env.STUDIO_PIN || "";

    if (serverPin && clientPin !== serverPin) {
      return {
        statusCode: 401,
        headers: jsonHeaders,
        body: JSON.stringify({ error: "Invalid Studio PIN" })
      };
    }

    const body = JSON.parse(event.body || "{}");

    if (body.action === "verify_pin") {
      return { statusCode: 200, headers: jsonHeaders, body: JSON.stringify({ ok: true }) };
    }

    // 3. UPLOAD SINGLE REFERENCE IMAGE TO NETLIFY BLOBS BRIDGE
    if (body.action === "upload_ref") {
      const dataUrl = body.data_url || "";
      const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (!match) {
        return {
          statusCode: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "Invalid image format" })
        };
      }

      const mime = match[1];
      const base64 = match[2];
      const imgId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const store = getStore("sr1-ref-bridge");
      await store.setJSON(imgId, { mime, base64, createdAt: Date.now() });

      const host = event.headers["x-forwarded-host"] || event.headers.host;
      const proto = event.headers["x-forwarded-proto"] || "https";
      const publicUrl = `${proto}://${host}/.netlify/functions/studio/img/${imgId}`;

      return {
        statusCode: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ public_url: publicUrl })
      };
    }

    // 4. WIZZX.AI VIDEO SUBMIT (Seedance Pro Fast / 2.0 Mini)
    if (body.action === "video_submit") {
      const wizzxKey = process.env.WIZZX_API_KEY;
      if (!wizzxKey) {
        return {
          statusCode: 500,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "WIZZX_API_KEY is missing in Netlify Environment Variables." })
        };
      }

      const model = body.model || "seedance-pro-fast";
      const payload = {
        prompt: body.prompt,
        duration: Number(body.duration) || 10,
        aspect_ratio: body.aspect_ratio || "9:16"
      };

      if (body.image_url) {
        payload.image_urls = [body.image_url];
      }

      const res = await fetch(`${WIZZX_BASE}/api/v1/task/submit/${model}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${wizzxKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      const data = await res.json();
      if (!res.ok) {
        return {
          statusCode: res.status,
          headers: jsonHeaders,
          body: JSON.stringify({ error: data.message || data.error || "Wizzx submit failed", raw: data })
        };
      }

      return { statusCode: 200, headers: jsonHeaders, body: JSON.stringify(data) };
    }

    // 5. WIZZX.AI VIDEO STATUS POLLING
    if (body.action === "video_status") {
      const wizzxKey = process.env.WIZZX_API_KEY;
      const res = await fetch(`${WIZZX_BASE}/api/v1/task/status`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${wizzxKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ task_id: body.task_id })
      });

      const data = await res.json();
      if (!res.ok) {
        return {
          statusCode: res.status,
          headers: jsonHeaders,
          body: JSON.stringify({ error: data.message || "Status check failed", raw: data })
        };
      }

      return { statusCode: 200, headers: jsonHeaders, body: JSON.stringify(data) };
    }

    // 6. FAL.AI MMAUDIO V2 SUBMIT & POLLING
    if (body.action === "audio_submit") {
      const falKey = process.env.FAL_KEY;
      if (!falKey) {
        return {
          statusCode: 500,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "FAL_KEY is missing in Netlify Environment Variables." })
        };
      }

      const res = await fetch("https://queue.fal.run/fal-ai/mmaudio-v2", {
        method: "POST",
        headers: {
          "Authorization": `Key ${falKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          video_url: body.video_url,
          prompt: body.prompt || "crisp natural foley sound effects, ambient audio",
          negative_prompt: "speech, distorted noise, static",
          duration: Number(body.duration) || 10,
          cfg_strength: 4.5,
          num_steps: 25
        })
      });

      const data = await res.json();
      if (!res.ok) {
        return {
          statusCode: res.status,
          headers: jsonHeaders,
          body: JSON.stringify({ error: data.detail || data.message || "MMAudio submit failed", raw: data })
        };
      }

      return { statusCode: 200, headers: jsonHeaders, body: JSON.stringify(data) };
    }

    if (body.action === "audio_status") {
      const falKey = process.env.FAL_KEY;
      const requestId = body.request_id;

      const statusRes = await fetch(`https://queue.fal.run/fal-ai/mmaudio-v2/requests/${requestId}/status`, {
        method: "GET",
        headers: { "Authorization": `Key ${falKey}` }
      });
      const statusData = await statusRes.json();

      if (statusData.status === "COMPLETED") {
        const resultRes = await fetch(`https://queue.fal.run/fal-ai/mmaudio-v2/requests/${requestId}`, {
          method: "GET",
          headers: { "Authorization": `Key ${falKey}` }
        });
        const resultData = await resultRes.json();
        return {
          statusCode: 200,
          headers: jsonHeaders,
          body: JSON.stringify({ status: "COMPLETED", result: resultData })
        };
      }

      return { statusCode: 200, headers: jsonHeaders, body: JSON.stringify(statusData) };
    }

    return { statusCode: 400, headers: jsonHeaders, body: JSON.stringify({ error: "Unknown action" }) };
  } catch (err) {
    return {
      statusCode: 500,
      headers: jsonHeaders,
      body: JSON.stringify({ error: err.message || "Server error" })
    };
  }
}
