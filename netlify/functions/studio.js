import fs from "fs";
import path from "path";

const WIZZX_BASE = "https://api.wizzx.ai";
const TMP_DIR = "/tmp/sr1-img-bridge";

function ensureTmpDir() {
  if (!fs.existsSync(TMP_DIR)) {
    fs.mkdirSync(TMP_DIR, { recursive: true });
  }
}

function formatError(val, fallback = "Unknown API error") {
  if (!val) return fallback;
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    if (typeof val.message === "string" && val.message && val.message !== "error") return val.message;
    if (typeof val.error === "string" && val.error) return val.error;
    if (val.error && typeof val.error === "object") return formatError(val.error, fallback);
    if (typeof val.detail === "string") return val.detail;
    if (Array.isArray(val.detail)) {
      return val.detail.map((d) => (d.loc ? `${d.loc.join(".")}: ${d.msg}` : d.msg || JSON.stringify(d))).join("; ");
    }
    if (typeof val.msg === "string") return val.msg;
    try {
      return JSON.stringify(val);
    } catch (_) {
      return fallback;
    }
  }
  return String(val);
}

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
  const reqPath = event.path || "";
  const imgMatch = reqPath.match(/\/img\/([a-zA-Z0-9_.-]+)$/);
  if (event.httpMethod === "GET" && imgMatch) {
    try {
      ensureTmpDir();
      const imgId = imgMatch[1];
      const metaPath = path.join(TMP_DIR, `${imgId}.json`);
      if (!fs.existsSync(metaPath)) {
        return { statusCode: 404, body: "Image expired or not found" };
      }
      const record = JSON.parse(fs.readFileSync(metaPath, "utf8"));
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
      return { statusCode: 500, body: "Bridge error: " + formatError(err) };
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

    // 3. UPLOAD SINGLE REFERENCE IMAGE -> PUBLIC HTTPS URL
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
      const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
      const fileName = `sr1_ref_${Date.now()}.${ext}`;
      const falKey = process.env.FAL_KEY;

      // Primary: Upload to fal.ai CDN storage using existing FAL_KEY
      if (falKey) {
        try {
          const initRes = await fetch("https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", {
            method: "POST",
            headers: {
              "Authorization": `Key ${falKey}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              file_name: fileName,
              content_type: mime
            })
          });

          if (initRes.ok) {
            const initData = await initRes.json();
            if (initData.upload_url && initData.file_url) {
              const binaryBuf = Buffer.from(base64, "base64");
              const putRes = await fetch(initData.upload_url, {
                method: "PUT",
                headers: { "Content-Type": mime },
                body: binaryBuf
              });
              if (putRes.ok) {
                return {
                  statusCode: 200,
                  headers: jsonHeaders,
                  body: JSON.stringify({ public_url: initData.file_url })
                };
              }
            }
          }
        } catch (_) {
          // Fallback to /tmp bridge
        }
      }

      // Fallback: Local /tmp HTTPS bridge
      ensureTmpDir();
      const imgId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      fs.writeFileSync(path.join(TMP_DIR, `${imgId}.json`), JSON.stringify({ mime, base64 }));

      const host = event.headers["x-forwarded-host"] || event.headers.host;
      const proto = event.headers["x-forwarded-proto"] || "https";
      const publicUrl = `${proto}://${host}/.netlify/functions/studio/img/${imgId}`;

      return {
        statusCode: 200,
        headers: jsonHeaders,
        body: JSON.stringify({ public_url: publicUrl })
      };
    }

    // 4. WIZZX.AI VIDEO SUBMIT (Seedance Pro Fast / 2.0 Mini, Locked 9:16 + Required `type` field)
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
      const hasImage = Boolean(body.image_url);

      const payload = {
        prompt: body.prompt,
        type: hasImage ? "image-to-video" : "text-to-video",
        duration: Number(body.duration) || 5,
        aspect_ratio: "9:16"
      };

      if (hasImage) {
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

      const rawText = await res.text();
      let data = {};
      try {
        data = JSON.parse(rawText);
      } catch (_) {
        data = { message: rawText };
      }

      if (!res.ok) {
        return {
          statusCode: res.status,
          headers: jsonHeaders,
          body: JSON.stringify({
            error: formatError(data, `Wizzx HTTP ${res.status}`),
            raw: data
          })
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

      const rawText = await res.text();
      let data = {};
      try {
        data = JSON.parse(rawText);
      } catch (_) {
        data = { message: rawText };
      }

      if (!res.ok) {
        return {
          statusCode: res.status,
          headers: jsonHeaders,
          body: JSON.stringify({
            error: formatError(data, `Status HTTP ${res.status}`),
            raw: data
          })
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
          body: JSON.stringify({
            error: formatError(data, `MMAudio HTTP ${res.status}`),
            raw: data
          })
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
      body: JSON.stringify({ error: formatError(err, "Server error") })
    };
  }
}
