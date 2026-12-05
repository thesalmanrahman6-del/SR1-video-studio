import fs from "fs";
import path from "path";

const WIZZX_BASE = "https://api.wizzx.ai";
const TMP_DIR = "/tmp/sr1-img-bridge";

// Default Fish Audio reference IDs (configurable via UI Voice Settings or Env Vars)
const DEFAULT_MALE_VOICE_ID = process.env.FISH_MALE_VOICE_ID || "7f92f8afb8ec43bf81429cc1c9199cb1";
const DEFAULT_FEMALE_VOICE_ID = process.env.FISH_FEMALE_VOICE_ID || "54e3a85ac9594ffa83264b8a494b901b";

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

async function uploadBufferToFalCdn(buffer, fileName, mime, falKey) {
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

  if (!initRes.ok) {
    const errText = await initRes.text();
    throw new Error(`CDN init failed (${initRes.status}): ${errText}`);
  }

  const initData = await initRes.json();
  if (!initData.upload_url || !initData.file_url) {
    throw new Error("CDN did not return upload_url");
  }

  const putRes = await fetch(initData.upload_url, {
    method: "PUT",
    headers: { "Content-Type": mime },
    body: buffer
  });

  if (!putRes.ok) {
    throw new Error(`CDN upload failed (${putRes.status})`);
  }

  return initData.file_url;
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

  // 1. PUBLIC HTTPS BRIDGE (/.netlify/functions/studio/img/<id>)
  const reqPath = event.path || "";
  const imgMatch = reqPath.match(/\/img\/([a-zA-Z0-9_.-]+)$/);
  if (event.httpMethod === "GET" && imgMatch) {
    try {
      ensureTmpDir();
      const imgId = imgMatch[1];
      const metaPath = path.join(TMP_DIR, `${imgId}.json`);
      if (!fs.existsSync(metaPath)) {
        return { statusCode: 404, body: "File expired or not found" };
      }
      const record = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      return {
        statusCode: 200,
        headers: {
          "Content-Type": record.mime || "application/octet-stream",
          "Cache-Control": "public, max-age=3600"
        },
        body: record.base64,
        isBase64Encoded: true
      };
    } catch (err) {
      return { statusCode: 500, body: "Bridge error: " + formatError(err) };
    }
  }

  // 2. PIN SECURITY CHECK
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

      if (falKey) {
        try {
          const binaryBuf = Buffer.from(base64, "base64");
          const cdnUrl = await uploadBufferToFalCdn(binaryBuf, fileName, mime, falKey);
          return {
            statusCode: 200,
            headers: jsonHeaders,
            body: JSON.stringify({ public_url: cdnUrl })
          };
        } catch (_) {
          // Fallback to /tmp bridge
        }
      }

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

    // 4. WIZZX.AI VIDEO SUBMIT (Locked 9:16 + Required `type` field)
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

    // 6. AUTO-EXTRACT DIALOGUE & GENDER FROM PROMPT + OPTIONAL IMAGE, THEN GENERATE MULTI-VOICE FISH AUDIO
    if (body.action === "generate_dialogue_audio") {
      const openaiKey = process.env.OPENAI_API_KEY;
      const fishKey = process.env.FISH_API_KEY;
      const falKey = process.env.FAL_KEY;

      if (!openaiKey) {
        return {
          statusCode: 500,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "OPENAI_API_KEY is missing in Netlify Environment Variables." })
        };
      }
      if (!fishKey) {
        return {
          statusCode: 500,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "FISH_API_KEY is missing in Netlify Environment Variables." })
        };
      }
      if (!falKey) {
        return {
          statusCode: 500,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "FAL_KEY is missing in Netlify Environment Variables." })
        };
      }

      const promptText = body.prompt || "";
      const durationSec = Number(body.duration) || 10;
      const refImageUrl = body.image_url || null;

      const malePrimary = (body.male_voice_1 || DEFAULT_MALE_VOICE_ID).trim();
      const maleSecondary = (body.male_voice_2 || malePrimary).trim();
      const femalePrimary = (body.female_voice_1 || DEFAULT_FEMALE_VOICE_ID).trim();
      const femaleSecondary = (body.female_voice_2 || femalePrimary).trim();

      // Step 6A: Use OpenAI GPT-4o-mini (with Vision if reference image exists) to extract/write dialogue & detect speaker gender
      const systemInstruction = `You are a dialogue director for 3D animated short videos (duration: ${durationSec} seconds).
Analyze the user's video prompt (and attached reference image if provided).
1. Identify every speaking character (could be 1, 2, 3, or 4 characters).
2. Extract all spoken dialogue lines in exact chronological order. If the prompt implies a conversation without explicit quotes, write natural, punchy, expressive spoken dialogue lines fitting the scene and ${durationSec}-second pacing (max ${durationSec <= 5 ? "14" : "28"} words total across all lines).
3. Detect each speaker's gender ("male" or "female") using character names, pronouns (he/she), outfit/visual cues in the prompt or reference image (for example: Pigeon Shawty, Pigeon Wife, girl, woman, lady = "female"; Peigengoo, Sanana Bex, Pigeon Police, guy, man, boss = "male").
4. Assign speaker_slot: 1 for the first male/female speaker, 2 for a second speaker of the same gender so distinct voices are used.
Return ONLY valid JSON in this exact format:
{
  "lines": [
    { "character": "Name", "gender": "male", "speaker_slot": 1, "text": "Spoken dialogue line." }
  ]
}`;

      const userContent = [{ type: "text", text: `Video Prompt: ${promptText}` }];
      if (refImageUrl) {
        userContent.push({
          type: "image_url",
          image_url: { url: refImageUrl }
        });
      }

      const llmRes = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${openaiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          response_format: { type: "json_object" },
          temperature: 0.4,
          messages: [
            { role: "system", content: systemInstruction },
            { role: "user", content: userContent }
          ]
        })
      });

      const llmData = await llmRes.json();
      if (!llmRes.ok) {
        return {
          statusCode: llmRes.status,
          headers: jsonHeaders,
          body: JSON.stringify({ error: formatError(llmData, "OpenAI dialogue extraction failed") })
        };
      }

      let parsedScript = { lines: [] };
      try {
        parsedScript = JSON.parse(llmData.choices?.[0]?.message?.content || "{}");
      } catch (_) {
        parsedScript = { lines: [{ character: "Narrator", gender: "male", speaker_slot: 1, text: promptText.slice(0, 120) }] };
      }

      const lines = Array.isArray(parsedScript.lines) && parsedScript.lines.length > 0
        ? parsedScript.lines
        : [{ character: "Speaker", gender: "male", speaker_slot: 1, text: promptText.slice(0, 120) }];

      // Step 6B: Generate each line via Fish Audio TTS & concatenate MP3 buffers sequentially
      const mp3Chunks = [];
      for (const line of lines) {
        const cleanText = String(line.text || "").trim();
        if (!cleanText) continue;

        const isFemale = String(line.gender || "").toLowerCase() === "female";
        const slot = Number(line.speaker_slot) || 1;
        const chosenVoiceId = isFemale
          ? (slot > 1 ? femaleSecondary : femalePrimary)
          : (slot > 1 ? maleSecondary : malePrimary);

        const ttsPayload = {
          text: cleanText,
          format: "mp3",
          mp3_bitrate: 128,
          normalize: true,
          latency: "normal"
        };
        if (chosenVoiceId) {
          ttsPayload.reference_id = chosenVoiceId;
        }

        const fishRes = await fetch("https://api.fish.audio/v1/tts", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${fishKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(ttsPayload)
        });

        if (!fishRes.ok) {
          const fishErr = await fishRes.text();
          return {
            statusCode: fishRes.status,
            headers: jsonHeaders,
            body: JSON.stringify({ error: `Fish Audio TTS error (${fishRes.status}): ${fishErr}` })
          };
        }

        const arrayBuf = await fishRes.arrayBuffer();
        mp3Chunks.push(Buffer.from(arrayBuf));
      }

      if (mp3Chunks.length === 0) {
        return {
          statusCode: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "No dialogue audio was generated." })
        };
      }

      // Concatenate MP3 frames into one seamless dialogue audio file and upload to fal CDN
      const combinedMp3 = Buffer.concat(mp3Chunks);
      const audioUrl = await uploadBufferToFalCdn(
        combinedMp3,
        `sr1_dialogue_${Date.now()}.mp3`,
        "audio/mpeg",
        falKey
      );

      return {
        statusCode: 200,
        headers: jsonHeaders,
        body: JSON.stringify({
          audio_url: audioUrl,
          script: lines
        })
      };
    }

    // 7. MERGE VIDEO + FISH AUDIO DIALOGUE VIA FAL.AI FFMPEG API
    if (body.action === "merge_submit") {
      const falKey = process.env.FAL_KEY;
      if (!falKey) {
        return {
          statusCode: 500,
          headers: jsonHeaders,
          body: JSON.stringify({ error: "FAL_KEY is missing in Netlify Environment Variables." })
        };
      }

      const res = await fetch("https://queue.fal.run/fal-ai/ffmpeg-api/merge-audio-video", {
        method: "POST",
        headers: {
          "Authorization": `Key ${falKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          video_url: body.video_url,
          audio_url: body.audio_url,
          start_offset: 0
        })
      });

      const data = await res.json();
      if (!res.ok) {
        return {
          statusCode: res.status,
          headers: jsonHeaders,
          body: JSON.stringify({ error: formatError(data, `Merge submit failed (${res.status})`) })
        };
      }

      return { statusCode: 200, headers: jsonHeaders, body: JSON.stringify(data) };
    }

    if (body.action === "merge_status") {
      const falKey = process.env.FAL_KEY;
      const requestId = body.request_id;

      const statusRes = await fetch(`https://queue.fal.run/fal-ai/ffmpeg-api/requests/${requestId}/status`, {
        method: "GET",
        headers: { "Authorization": `Key ${falKey}` }
      });
      const statusData = await statusRes.json();

      if (statusData.status === "COMPLETED") {
        const resultRes = await fetch(`https://queue.fal.run/fal-ai/ffmpeg-api/requests/${requestId}`, {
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

    // 8. FAL.AI MMAUDIO V2 (SFX / AMBIENCE MODE)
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
          prompt: body.prompt || "crisp natural foley sound effects, ambient background audio, no speech",
          negative_prompt: "speech, talking, voices, gibberish, distorted noise, static",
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
