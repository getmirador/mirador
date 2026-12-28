import { expect, test, type ElementHandle, type Locator, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { addWorkspace, openSettings, signIn, startConversation } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

// Real valid minimal image/video payloads that both the host's magic-byte detectors and Chromium decode cleanly.
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const WEBP_BYTES = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
// Valid 16x16 1-frame H.264 MP4 with `ftyp` header so <video> and HTTP Range requests both work cleanly.
const MP4_BYTES = Buffer.from(
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMVbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAGQAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAj90cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAGQAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAABkAAAAAAABAAAAAAG3bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAABABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABYm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAASJzdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2V7ARAAAAwAEAAADAFA8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAN9wAAAAAAAAABhzdHRzAAAAAAAAAAEAAAABAAAEAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAUc3RzegAAAAAAAALLAAAAAQAAABRzdGNvAAAAAAAAAAEAAANFAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2Mi4xMi4xMDAAAAAIZnJlZQAAAtNtZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTEwIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAFWWIhAA3//7hA/gU103+Y49D2QFowQ==",
  "base64",
);
const WEBM_BYTES = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]);
const PNG_B64 = PNG_BYTES.toString("base64");

/** Half a second of a 440 Hz tone, with the unknown-length header Radiance streams (both sizes 0xFFFFFFFF). */
function streamedWavTone(): Buffer {
  const sampleRate = 8000;
  const samples = sampleRate / 2;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(0xffffffff, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(0xffffffff, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)), 44 + i * 2);
  return wav;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function sendJson(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function serverOrigin(server: ReturnType<typeof createServer>): string {
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function watchErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  return {
    assertNone() {
      expect(pageErrors, `unexpected page errors:\n${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `unexpected console errors:\n${consoleErrors.join("\n")}`).toEqual([]);
    },
  };
}

/** The stage shows the last result, ready, until the new one starts, so ready counts only on the card of what was asked for. */
async function expectOnStage(studio: Locator, prompt: string, timeout: number) {
  const card = studio.locator(".media-studio-stage-card");
  await expect(card.locator(".media-canvas-prompt")).toHaveText(prompt);
  await expect(card).toHaveAttribute("data-media-state", "ready", { timeout });
}

async function expectImageLoaded(image: Locator) {
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
}

const host = new TestHost();

let radianceHasImage = true;
let radianceHasVideo = false;
let radianceHasMusic = false;
let radianceHasSpeech = false;
let radianceBareSpeechOnly = false;
let radianceHasMiniMaxH3 = false;
let radianceHasUpscale = false;
let radianceHasVideoUpscale = false;
let radianceServeWebm = false;
let radianceHasMask = false;
let radianceHasShape = false;
let radianceShapeCounter = 0;
const radianceShapePolls = new Map<string, number>();
const radianceShapeBodies: Record<string, unknown>[] = [];
// Valid minimal GLB containing one triangle mesh and NO `materials` array so GLTFLoader triggers clay replacement.
const GLB_BYTES = (() => {
  const vertices = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const bin = Buffer.from(vertices.buffer);
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.byteLength, target: 34962 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
    }),
  );
  const jsonPad = (4 - (json.byteLength % 4)) % 4;
  const jsonChunkLen = json.byteLength + jsonPad;
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binChunkLen = bin.byteLength + binPad;
  const total = 12 + 8 + jsonChunkLen + 8 + binChunkLen;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(Buffer.from("glTF"), 0);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  for (let i = 0; i < jsonPad; i++) out[20 + json.byteLength + i] = 0x20;
  const binHeaderOffset = 20 + jsonChunkLen;
  view.setUint32(binHeaderOffset, binChunkLen, true);
  view.setUint32(binHeaderOffset + 4, 0x004e4942, true);
  out.set(bin, binHeaderOffset + 8);
  return out;
})();
const OBJ_BYTES = Buffer.from("# cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
const OBJ_B64 = OBJ_BYTES.toString("base64");
const radianceShapeTypes = new Map<string, string>();
let radianceVideoImageCond = true;
let radianceVoices = ["narrator", "host"];
let radianceVideoKeyframes = true;
let radianceImageMaxRefImages = 1;
let radianceHasMultiRefEditor = false;
let radianceImageFixedSteps = 0;
let radianceImageRebalance: string[] = [];
let radianceVideoSamplers: string[] = [];
let radianceVideoMaxRefImages = 0;
let radianceVideoCounter = 0;
const radianceVideoPolls = new Map<string, number>();
const radianceRequests: { method: string; path: string; body?: unknown }[] = [];
const radianceEditForms: Record<string, string>[] = [];
const radianceMaskForms: Record<string, string>[] = [];
const radianceVideoForms: Record<string, string>[] = [];

const radianceServer = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const method = request.method ?? "GET";

  if (method === "GET" && url.pathname === "/v1/models") {
    radianceRequests.push({ method, path: url.pathname });
    if (radianceBareSpeechOnly) {
      return sendJson(response, { object: "list", data: [{ id: "ming-3.0-tts-bare" }] });
    }
    const data: Record<string, unknown>[] = [];
    if (radianceHasImage) {
      data.push({
        id: "qwen-image-2.1",
        capabilities: {
          image_generation: true,
          image_edit: true,
          image_transparent: true,
          image_default_size: "1024x1024",
          image_default_steps: 20,
          ...(radianceImageMaxRefImages > 1 ? { image_max_ref_images: radianceImageMaxRefImages } : {}),
          ...(radianceImageFixedSteps > 0 ? { image_fixed_steps: radianceImageFixedSteps } : {}),
          ...(radianceImageRebalance.length > 0 ? { image_rebalance: radianceImageRebalance } : {}),
        },
      });
    }
    if (radianceHasMultiRefEditor) {
      data.push({ id: "flux-edit", capabilities: { image_generation: true, image_edit: true, image_max_ref_images: 4 } });
    }
    data.push({
      id: "qwen4-35b",
      capabilities: { chat: true },
    });
    if (radianceHasVideo) {
      data.push({
        id: "ltx-2.5",
        capabilities: {
          video_generation: true,
          video_image_cond: radianceVideoImageCond,
          video_keyframes: radianceVideoKeyframes,
          video_guide_audio: true,
          video_default_size: "1280x704",
        },
      });
    }
    if (radianceHasMiniMaxH3) {
      data.push({
        id: "minimax-h3",
        capabilities: {
          video_generation: true,
          video_image_cond: false,
          video_keyframes: true,
          video_guide_audio: true,
          video_default_size: "1280x720",
          ...(radianceVideoSamplers.length > 0 ? { video_samplers: radianceVideoSamplers } : {}),
          ...(radianceVideoMaxRefImages > 0 ? { video_max_ref_images: radianceVideoMaxRefImages } : {}),
        },
      });
    }
    if (radianceHasMusic && !radianceHasSpeech) {
      data.push({ id: "minimax-music3", capabilities: { audio_generation: true } });
    }
    if (radianceHasSpeech) {
      data.push(
        {
          id: "minimax-music3",
          capabilities: {
            audio_generation: true,
            audio_kind: "music",
            audio_instructions: true,
            audio_instructions_required: true,
            audio_max_seconds: 40,
          },
        },
        {
          id: "ming-3.0-tts",
          capabilities: {
            audio_generation: true,
            audio_kind: "speech",
            audio_instructions: true,
            audio_instructions_required: false,
            audio_voice: true,
            audio_voice_library: true,
            audio_max_references: 2,
          },
        },
        {
          id: "fish-drama-3",
          capabilities: {
            audio_generation: true,
            audio_kind: "speech",
            audio_instructions: false,
            audio_instructions_required: false,
            audio_max_references: 2,
          },
        },
      );
    }
    if (radianceHasUpscale) {
      data.push({
        id: "kandinsky-imagesr",
        capabilities: {
          image_generation: false,
          image_upscale: true,
          upscale_scales: [1, 2, 4],
          upscale_scale: 2,
          upscale_levels: 3,
          upscale_default_level: 1,
        },
      });
      data.push({
        id: "esrgan-x4",
        capabilities: {
          image_generation: false,
          image_upscale: true,
          upscale_scales: [4],
          upscale_levels: 0,
        },
      });
    }
    if (radianceHasVideoUpscale) {
      data.push({
        id: "flashvsr-plus",
        capabilities: {
          image_upscale: true,
          video_upscale: true,
          video_generation: false,
          upscale_max_frames: 64,
          upscale_max_clip_side: 1024,
          upscale_clip_size_multiple: 128,
        },
      });
    }
    if (radianceHasMask) {
      data.push({
        id: "u2netp",
        capabilities: {
          image_generation: false,
          image_mask: true,
        },
      });
    }
    if (radianceHasShape) {
      data.push(
        {
          id: "hunyuan3d-2",
          capabilities: {
            shape_generation: true,
            shape_max_steps: 50,
            shape_resolutions: [128, 512],
            shape_formats: ["glb", "obj", "ply", "stl"],
          },
        },
        {
          id: "hunyuan3d-2-lite",
          capabilities: {
            shape_generation: true,
            shape_max_steps: 20,
            shape_resolutions: [64, 128],
            shape_formats: ["stl"],
          },
        },
      );
    }
    return sendJson(response, { object: "list", data });
  }

  if (method === "GET" && url.pathname === "/v1/audio/voices") {
    radianceRequests.push({ method, path: `${url.pathname}${url.search}` });
    return sendJson(response, { voices: radianceVoices });
  }

  if (method === "POST" && url.pathname === "/v1/audio/speech") {
    const allowedFields = new Set([
      "model",
      "input",
      "instructions",
      "voice",
      "language",
      "response_format",
      "speed",
      "stream",
      "stream_format",
      "seed",
      "max_new_tokens",
      "duration",
      "num_inference_steps",
      "guidance_scale",
      "user",
      "references",
      "split_granularity",
      "timestamp_granularities",
    ]);
    const parsed = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
    for (const key of Object.keys(parsed)) {
      if (!allowedFields.has(key)) {
        return sendJson(response, { error: { message: `Unknown field: ${key}` } }, 400);
      }
    }
    if (parsed.model === "fish-drama-3" && "instructions" in parsed) {
      return sendJson(response, { error: { message: "fish-drama-3 does not accept instructions" } }, 400);
    }
    radianceRequests.push({ method, path: url.pathname, body: parsed });
    response.writeHead(200, { "Content-Type": "audio/wav", "X-Seed": "11" });
    response.end(streamedWavTone());
    return;
  }

  if (method === "POST" && url.pathname === "/v1/images/generations") {
    const raw = await readBody(request);
    const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    radianceRequests.push({ method, path: url.pathname, body: parsed });
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    response.write(
      `event: image_generation.partial_image\ndata: ${JSON.stringify({ b64_json: PNG_B64, partial_image_index: 0 })}\n\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    response.write(
      `event: image_generation.completed\ndata: ${JSON.stringify({
        b64_json: PNG_B64,
        seed: typeof parsed.seed === "number" ? parsed.seed : 42,
      })}\n\n`,
    );
    response.end();
    return;
  }

  if (method === "POST" && url.pathname === "/v1/images/edits") {
    const raw = await readBody(request);
    const contentType = request.headers["content-type"] ?? "";
    const form = await new Response(new Uint8Array(raw), { headers: { "content-type": contentType } }).formData();
    const record: Record<string, string> = {};
    for (const [k, v] of form.entries()) record[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
    radianceEditForms.push(record);
    radianceRequests.push({ method, path: url.pathname, body: [...form.keys()] });
    if (record.model === "kandinsky-imagesr" || record.model === "esrgan-x4") {
      return sendJson(response, {
        created: 1,
        model: record.model,
        data: [{ b64_json: PNG_B64 }],
        output_format: record.output_format ?? "png",
        size: "2048x2048",
        ...(record.scale ? { scale: Number(record.scale) } : {}),
        ...(record.creativity ? { creativity: Number(record.creativity) } : {}),
      });
    }
    return sendJson(response, { data: [{ b64_json: PNG_B64 }] });
  }

  if (method === "POST" && url.pathname === "/v1/images/mask") {
    const raw = await readBody(request);
    const contentType = request.headers["content-type"] ?? "";
    const form = await new Response(new Uint8Array(raw), { headers: { "content-type": contentType } }).formData();
    const record: Record<string, string> = {};
    for (const [k, v] of form.entries()) record[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
    radianceMaskForms.push(record);
    radianceRequests.push({ method, path: url.pathname, body: [...form.keys()] });
    return sendJson(response, {
      created: 1,
      model: record.model ?? "u2netp",
      data: [{ b64_json: PNG_B64 }],
      output_format: record.output_format ?? "png",
      background: record.background ?? "transparent",
      size: "1024x1024",
    });
  }

  if (method === "POST" && (url.pathname === "/send" || url.pathname === "/generate")) {
    const raw = await readBody(request);
    const body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    const allowedFields = new Set([
      "model",
      "image",
      "type",
      "seed",
      "octree_resolution",
      "num_inference_steps",
      "guidance_scale",
      "volume_decoding",
    ]);
    for (const key of Object.keys(body)) {
      if (!allowedFields.has(key)) {
        return sendJson(response, { error: `Unknown field: ${key}` }, 400);
      }
    }
    radianceShapeBodies.push(body);
    radianceRequests.push({ method, path: `${url.pathname}${url.search}`, body });
    if (url.pathname === "/generate") {
      response.writeHead(200, { "Content-Type": "model/gltf-binary" });
      response.end(GLB_BYTES);
      return;
    }
    radianceShapeCounter += 1;
    const uid = `shape_${radianceShapeCounter}`;
    radianceShapePolls.set(uid, 0);
    radianceShapeTypes.set(uid, typeof body.type === "string" ? body.type : "glb");
    return sendJson(response, { uid });
  }

  const shapePollMatch = url.pathname.match(/^\/status\/([^/]+)$/);
  if (method === "GET" && shapePollMatch) {
    const uid = decodeURIComponent(shapePollMatch[1]!);
    const count = (radianceShapePolls.get(uid) ?? 0) + 1;
    radianceShapePolls.set(uid, count);
    radianceRequests.push({ method, path: `${url.pathname}${url.search}` });
    if (count === 1) return sendJson(response, { status: "processing", steps_done: 10, steps: 20 });
    const shapeType = radianceShapeTypes.get(uid) ?? "glb";
    if (shapeType === "obj") {
      return sendJson(response, { status: "completed", type: "obj", model_base64: OBJ_B64 });
    }
    return sendJson(response, { status: "completed", type: "glb", model_base64: Buffer.from(GLB_BYTES).toString("base64") });
  }

  if (method === "POST" && url.pathname === "/v1/videos") {
    const raw = await readBody(request);
    const contentType = request.headers["content-type"] ?? "";
    let body: unknown = raw.length;
    let isUpscale = false;
    if (contentType.includes("multipart/form-data")) {
      const form = await new Response(new Uint8Array(raw), { headers: { "content-type": contentType } }).formData();
      const record: Record<string, string> = {};
      for (const [k, v] of form.entries()) record[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
      radianceVideoForms.push(record);
      body = [...form.keys()];
      isUpscale = record.model === "flashvsr-plus";
    }
    radianceRequests.push({ method, path: url.pathname, body });
    radianceVideoCounter += 1;
    const id = `vid-${radianceVideoCounter}`;
    radianceVideoPolls.set(id, 0);
    return sendJson(response, { id, status: "queued", progress: 0, ...(isUpscale ? { size: "2560x1408" } : {}) });
  }

  const videoPollMatch = url.pathname.match(/^\/v1\/videos\/([^/]+)$/);
  if (method === "GET" && videoPollMatch) {
    const id = videoPollMatch[1]!;
    const count = (radianceVideoPolls.get(id) ?? 0) + 1;
    radianceVideoPolls.set(id, count);
    radianceRequests.push({ method, path: url.pathname });
    if (count === 1) return sendJson(response, { id, status: "in_progress", progress: 50 });
    return sendJson(response, { id, status: "completed", progress: 100 });
  }

  const videoContentMatch = url.pathname.match(/^\/v1\/videos\/([^/]+)\/content$/);
  if (method === "GET" && videoContentMatch) {
    radianceRequests.push({ method, path: `${url.pathname}${url.search}` });
    if (url.searchParams.get("variant") === "thumbnail") {
      response.writeHead(200, { "Content-Type": "image/webp" });
      response.end(WEBP_BYTES);
      return;
    }
    if (radianceServeWebm) {
      response.writeHead(200, { "Content-Type": "video/webm" });
      response.end(WEBM_BYTES);
      return;
    }
    response.writeHead(200, { "Content-Type": "video/mp4" });
    response.end(MP4_BYTES);
    return;
  }

  response.writeHead(404);
  response.end("not found");
});

const geminiSeenKeys: (string | undefined)[] = [];
const geminiRequests: { method: string; path: string }[] = [];
const geminiVideoBodies: string[] = [];
let geminiOpPolls = 0;
let geminiIncludeNativeImage = true;

const geminiServer = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const method = request.method ?? "GET";
  const apiKey = request.headers["x-goog-api-key"] as string | undefined;
  geminiSeenKeys.push(apiKey);
  geminiRequests.push({ method, path: url.pathname });

  if (apiKey !== "test-gemini-key") {
    return sendJson(response, { error: { message: `unexpected api key: ${apiKey ?? "missing"}` } }, 401);
  }

  if (method === "GET" && url.pathname === "/v1beta/models") {
    return sendJson(response, {
      models: [
        ...(geminiIncludeNativeImage
          ? [
              {
                name: "models/gemini-2.5-flash-image",
                displayName: "Gemini 2.5 Flash Image",
                supportedGenerationMethods: ["generateContent"],
              },
            ]
          : []),
        {
          name: "models/veo-3.1-generate-preview",
          displayName: "Veo 3.1 Preview",
          supportedGenerationMethods: ["predictLongRunning"],
        },
        {
          name: "models/imagen-3.0-generate-002",
          displayName: "Imagen 3",
          supportedGenerationMethods: ["predict"],
        },
        {
          name: "models/gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          supportedGenerationMethods: ["generateContent"],
        },
      ],
    });
  }

  if (method === "POST" && url.pathname === "/v1beta/models/gemini-2.5-flash-image:generateContent") {
    await readBody(request);
    return sendJson(response, {
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "image/png", data: PNG_B64 } }],
          },
        },
      ],
    });
  }

  if (method === "POST" && url.pathname === "/v1beta/models/imagen-3.0-generate-002:predict") {
    await readBody(request);
    return sendJson(response, { predictions: [{ bytesBase64Encoded: PNG_B64 }] });
  }

  if (method === "POST" && url.pathname === "/v1beta/models/veo-3.1-generate-preview:predictLongRunning") {
    geminiVideoBodies.push((await readBody(request)).toString("utf8"));
    geminiOpPolls = 0;
    return sendJson(response, { name: "models/veo-3.1-generate-preview/operations/op-1" });
  }

  if (method === "GET" && url.pathname === "/v1beta/models/veo-3.1-generate-preview/operations/op-1") {
    geminiOpPolls += 1;
    if (geminiOpPolls === 1) {
      return sendJson(response, { done: false, metadata: { progressPercent: 40 } });
    }
    return sendJson(response, {
      done: true,
      response: {
        generateVideoResponse: {
          generatedSamples: [
            { video: { uri: `${serverOrigin(geminiServer)}/v1beta/files/veo-1.mp4` } },
          ],
        },
      },
    });
  }

  if (method === "GET" && url.pathname === "/v1beta/files/veo-1.mp4") {
    response.writeHead(200, { "Content-Type": "video/mp4" });
    response.end(MP4_BYTES);
    return;
  }

  response.writeHead(404);
  response.end("not found");
});

test.beforeAll(async () => {
  await Promise.all([
    new Promise<void>((resolve) => radianceServer.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => geminiServer.listen(0, "127.0.0.1", resolve)),
  ]);
  await host.start();
});

test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
  radianceServer.close();
  geminiServer.close();
});

const loopPlayback = (player: Locator) =>
  player.evaluate((element) => {
    const audio = element as HTMLAudioElement;
    audio.loop = true;
    return audio.play();
  });

const isPlaying = (player: ElementHandle<HTMLElement | SVGElement>) => player.evaluate((element) => !(element as HTMLAudioElement).paused);

// Loading another src into a playing element pauses it without a pause event, and WebKit's own controls, out of a test's reach,
// then keep their pause button. Only an element of its own starts each sound on the play button.
async function expectSwitchToStartAFreshPlayer(player: Locator, switchSound: () => Promise<void>) {
  await loopPlayback(player);
  const played = (await player.elementHandle())!;
  expect(await isPlaying(played)).toBe(true);
  await switchSound();
  await expect.poll(() => player.evaluate((element, before) => element !== before, played)).toBe(true);
  await expect.poll(() => isPlaying(played)).toBe(false);
  expect(await isPlaying((await player.elementHandle())!)).toBe(false);
}

test.describe.serial("Media generation workflows", () => {
  let conversationUrl = "";

  test("unconfigured defaults keep Canvas, slash menu, and agent context clean", async ({ page }) => {
    const errors = watchErrors(page);
    await signIn(page, host);
    await addWorkspace(page, host.projectDir);
    await startConversation(page);
    conversationUrl = page.url();

    // Canvas must NOT show the Media Studio tab while unconfigured.
    const canvas = page.locator(".canvas-panel:visible");
    await expect(canvas).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Media Studio", exact: true })).toHaveCount(0);

    // Settings > Media shows provider Off and zero-context note.
    const settings = await openSettings(page, "Media");
    const providerGroup = settings.getByRole("radiogroup", { name: "Provider" });
    await expect(providerGroup.getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "true");
    await expect(settings.getByText(/zero agent context/i)).toBeVisible();
    await settings.getByRole("button", { name: "Close" }).click();
    await expect(settings).toBeHidden();

    // Slash menu does NOT list /image or /video while unconfigured.
    const composer = page.locator(".composer:visible textarea");
    await composer.fill("/");
    const menu = page.locator(".slash-command-menu:visible, [role='listbox']:visible");
    await expect(menu.locator(".slash-command-name").getByText("/image", { exact: true })).toHaveCount(0);
    await expect(menu.locator(".slash-command-name").getByText("/video", { exact: true })).toHaveCount(0);

    // Submitting /image while unconfigured shows Settings > Media notice and does NOT send a user chat message.
    await composer.fill("/image hello world");
    await composer.press("Enter");
    await expect(page.locator(".composer-problem:visible")).toContainText("Settings > Media");
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);
    await composer.fill("");

    errors.assertNone();
  });

  test("Radiance setup, model discovery (Qwen -> LTX), Media Studio, attach, save, video, and Range 206", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);
    await expect(page.locator(".composer:visible textarea")).toBeVisible();

    const otherWindow = await page.context().newPage();
    await otherWindow.goto(conversationUrl);
    const settingsElsewhere = await openSettings(otherWindow, "Media");
    await expect(settingsElsewhere.locator("#media-primary-url")).toHaveCount(0);

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    await settings.getByRole("button", { name: "Test & discover models" }).click();

    const modelList = settings.locator(".media-settings-models");
    await expect(modelList).toBeVisible();
    const qwenRow = modelList.locator(".media-settings-model-row", { hasText: "qwen-image-2.1" });
    await expect(qwenRow).toBeVisible();
    await expect(qwenRow.locator(".media-pill")).toContainText(["Image", "Edit", "Transparent"]);
    await expect(modelList.getByText("qwen4-35b")).toHaveCount(0);
    await expect(settings.getByText(/no video model was found yet/i)).toBeVisible();

    const defaultsGrid = settings.locator(".media-settings-defaults-grid");
    for (const label of [
      "Default image model",
      "Default image upscaler",
      "Default subject mask model",
      "Default video model",
      "Default video upscaler",
      "Default sound model",
      "Default speech model",
      "Default 3D model",
    ]) {
      await expect(defaultsGrid.getByText(label, { exact: true })).toBeVisible();
    }

    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByRole("status")).toHaveText("Saved.");
    await settings.getByRole("button", { name: "Close" }).click();
    await expect(settings).toBeHidden();

    // Settings left open untouched in another window take in what this one saved, so their Save can't write it back.
    await expect(settingsElsewhere.locator("#media-primary-url")).toHaveValue(serverOrigin(radianceServer));
    await expect(settingsElsewhere.getByRole("button", { name: "Save" })).toBeDisabled();
    await otherWindow.close();

    // Open Media Studio via the Canvas Media tab.
    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    await expect(mediaTab).toBeVisible();
    await mediaTab.click();

    const studio = canvas.locator(".media-studio");
    await expect(studio).toBeVisible();

    // Generate image "A sunset lighthouse" via SSE streaming mock.
    await studio.locator(".media-studio-prompt").fill("A sunset lighthouse");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();

    const stage = studio.locator(".media-studio-stage-card");
    await expectOnStage(studio, "A sunset lighthouse", 20_000);
    await expectImageLoaded(stage.locator("img.media-canvas-image"));
    await expect(studio.locator(".media-studio-gallery .media-studio-tile")).toHaveCount(1);

    // Verify all Radiance tabs/submodes show before discovery, without gating chaining buttons or slash commands.
    const modalityTabs = studio.getByRole("tablist", { name: "Media type" });
    const submodes = studio.getByRole("tablist", { name: "Generation mode" });
    const studioModelSelect = studio.locator(".media-studio-model-row select").first();
    const hintBox = studio.locator(".media-studio-video-hint");

    for (const name of ["Image", "Video", "Audio", "3D"]) {
      await expect(modalityTabs.getByRole("tab", { name, exact: true })).toBeVisible();
    }
    for (const name of ["Generate", "Edit", "Upscale", "Mask"]) {
      await expect(submodes.getByRole("tab", { name, exact: true })).toBeVisible();
    }

    // Chaining buttons stay hidden while no upscaler/mask/shape model is discovered or configured.
    await expect(stage.getByRole("button", { name: "Upscale", exact: true })).toHaveCount(0);
    await expect(stage.getByRole("button", { name: "Cut out", exact: true })).toHaveCount(0);
    await expect(stage.getByRole("button", { name: "Make 3D", exact: true })).toHaveCount(0);

    // Undiscovered slash commands stay hidden.
    const composer = page.locator(".composer:visible textarea");
    await composer.fill("/");
    const slashMenu = page.locator(".slash-command-menu:visible, [role='listbox']:visible").first();
    await expect(slashMenu.locator(".slash-command-name").getByText("/image", { exact: true })).toBeVisible();
    for (const cmd of ["/upscale", "/mask", "/speech", "/3d"]) {
      await expect(slashMenu.locator(".slash-command-name").getByText(cmd, { exact: true })).toHaveCount(0);
    }
    await composer.fill("");

    // Image -> Upscale and Mask stay selected, show hints, and hide hints on Custom…
    await submodes.getByRole("tab", { name: "Upscale", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(hintBox).toContainText("No image upscaler is discovered yet.");
    await studioModelSelect.selectOption("__custom__");
    await expect(hintBox).toHaveCount(0);

    await submodes.getByRole("tab", { name: "Mask", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Mask", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(hintBox).toContainText("No subject mask model is discovered yet.");
    await studioModelSelect.selectOption("__custom__");
    await expect(hintBox).toHaveCount(0);

    // Video submodes include Text to video, Image to video, and Upscale.
    await modalityTabs.getByRole("tab", { name: "Video", exact: true }).click();
    for (const name of ["Text to video", "Image to video", "Upscale"]) {
      await expect(submodes.getByRole("tab", { name, exact: true })).toBeVisible();
    }
    await submodes.getByRole("tab", { name: "Upscale", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(hintBox).toContainText("No video upscaler is discovered yet.");
    await studioModelSelect.selectOption("__custom__");
    await expect(hintBox).toHaveCount(0);

    // Audio submodes include Speech and Music; undiscovered Speech exposes Voice, Reference voices, and Steps.
    await modalityTabs.getByRole("tab", { name: "Audio", exact: true }).click();
    for (const name of ["Speech", "Music"]) {
      await expect(submodes.getByRole("tab", { name, exact: true })).toBeVisible();
    }
    await submodes.getByRole("tab", { name: "Speech", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Speech", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(hintBox).toContainText("No speech model is discovered yet.");
    await expect(studio.getByLabel("Voice", { exact: true })).toBeVisible();
    await expect(studio.getByRole("button", { name: "Add reference voice", exact: true })).toBeVisible();
    await studio.getByRole("button", { name: /Parameters/ }).click();
    await expect(studio.locator(".media-studio-params").getByLabel("Steps")).toBeVisible();
    await studio.getByRole("button", { name: /Parameters/ }).click();
    await studioModelSelect.selectOption("__custom__");
    await expect(hintBox).toHaveCount(0);

    // 3D tab stays selected, shows hint, hides hint on Custom…, and keeps Cut out subject first hidden.
    await modalityTabs.getByRole("tab", { name: "3D", exact: true }).click();
    await expect(modalityTabs.getByRole("tab", { name: "3D", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(hintBox).toContainText("No 3D shape model is discovered yet.");
    await expect(studio.getByRole("checkbox", { name: "Cut out subject first" })).toHaveCount(0);
    await studioModelSelect.selectOption("__custom__");
    await expect(hintBox).toHaveCount(0);

    // Return to Image -> Generate before attach/save assertions.
    await modalityTabs.getByRole("tab", { name: "Image", exact: true }).click();
    await submodes.getByRole("tab", { name: "Generate", exact: true }).click();

    // Attach generated image to chat -> verify [Image #1] and thumbnail appear, then clear composer.
    await stage.getByRole("button", { name: "Attach to chat" }).click();
    await expect(composer).toHaveValue(/\[Image #1\]/);
    await expectImageLoaded(page.locator(".pasted-images:visible img").first());
    await page.locator(".pasted-images:visible button.icon").first().click();
    await composer.fill("");

    // Save to workspace as assets/lighthouse.png and verify PNG bytes + Replace confirmation.
    await stage.getByRole("button", { name: "Save to workspace" }).click();
    const saveForm = stage.locator(".media-canvas-save-form");
    await saveForm.locator("input").fill("assets/lighthouse.png");
    await saveForm.getByRole("button", { name: "Save", exact: true }).click();
    await expect(stage.getByRole("status")).toContainText("assets/lighthouse.png");

    const savedFilePath = join(host.projectDir, "assets", "lighthouse.png");
    expect(existsSync(savedFilePath)).toBe(true);
    const savedBytes = readFileSync(savedFilePath);
    expect(savedBytes.subarray(0, 8)).toEqual(PNG_BYTES.subarray(0, 8));

    // Saving again to the same path surfaces the Replace confirmation.
    await stage.getByRole("button", { name: "Save to workspace" }).click();
    await stage.locator(".media-canvas-save-form input").fill("assets/lighthouse.png");
    await stage.locator(".media-canvas-save-form button[type='submit']").click();
    await expect(stage.getByRole("button", { name: "Replace", exact: true }).first()).toBeVisible();
    await stage.locator(".media-canvas-save-form").getByRole("button", { name: "Cancel" }).click();

    // Dynamically add ltx-2.5 to mock Radiance server, refresh in Media Studio, and animate lighthouse.
    radianceHasVideo = true;
    await studio.getByRole("button", { name: "Refresh" }).click();
    await expect(studio.getByRole("button", { name: "Refresh" })).toBeEnabled();

    await stage.getByRole("button", { name: "Animate to video" }).click();
    await expect(studio.getByRole("tab", { name: "Image to video" })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-model-row select option", { hasText: "ltx-2.5" })).toHaveCount(1);
    const modelPills = studio.locator(".media-studio-model-row .media-pill");
    await expect(modelPills).toContainText(["I2V", "Keyframes", "Audio"]);
    await expectImageLoaded(studio.locator(".media-studio-dropzone img.media-studio-ref-thumb"));

    // Generate video "Waves crashing gently".
    await studio.locator(".media-studio-prompt").fill("Waves crashing gently");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();

    await expect(stage).toHaveAttribute("data-media-state", "queued")
      .catch(async () => {
        // Fast mocks can advance straight into generating before the first assertion runs.
        await expect(stage).toHaveAttribute("data-media-state", /^(queued|generating|ready)$/);
      });
    await expectOnStage(studio, "Waves crashing gently", 25_000);

    const video = stage.locator("video.media-canvas-video");
    await expect(video).toBeVisible();
    const videoSrc = await video.getAttribute("src");
    const videoPoster = await video.getAttribute("poster");
    expect(videoSrc).toContain("media-library/");
    expect(videoPoster).toContain("media-library/");
    expect(videoPoster).toContain("/thumbnail");

    // HTTP Range request against the video src URL must return 206 Partial Content.
    const rangeResponse = await page.request.get(videoSrc!, { headers: { Range: "bytes=0-15" } });
    expect(rangeResponse.status()).toBe(206);
    expect((await rangeResponse.body()).length).toBe(16);

    // Attach video frame/thumbnail to composer.
    await stage.getByRole("button", { name: "Attach to chat" }).click();
    await expect(composer).toHaveValue(/\[Image #\d+\]/);
    await expectImageLoaded(page.locator(".pasted-images:visible img").first());
    await page.locator(".pasted-images:visible button.icon").first().click();
    await composer.fill("");

    radianceVideoImageCond = false;
    radianceVideoKeyframes = false;
    await studio.getByRole("button", { name: "Refresh" }).click();
    await expect(studio.getByRole("button", { name: "Refresh" })).toBeEnabled();
    await expect(studio.getByRole("tab", { name: "Image to video" })).toBeDisabled();
    await expect(studio.getByRole("tab", { name: "Text to video" })).toHaveAttribute("aria-selected", "true");

    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Reuse settings", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Image to video" })).toBeDisabled();
    await expect(studio.getByRole("tab", { name: "Text to video" })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-model-row select").first()).toHaveValue("");
    await expect(studio.locator(".media-studio-custom-input")).toHaveCount(0);

    await studio.locator(".media-studio-tile[title='A sunset lighthouse']").first().click();
    await expect(stage.getByRole("button", { name: "Animate to video", exact: true })).toHaveCount(0);

    radianceVideoImageCond = true;
    radianceVideoKeyframes = true;
    await studio.getByRole("button", { name: "Refresh" }).click();
    await expect(studio.getByRole("button", { name: "Refresh" })).toBeEnabled();
    await studio.getByRole("tab", { name: "Video", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Image to video" })).toBeEnabled();
    await expect(stage.getByRole("button", { name: "Animate to video", exact: true })).toHaveCount(1);

    errors.assertNone();
  });

  test("slash commands /image and /video work without starting an agent turn", async ({ page }) => {
    test.setTimeout(60_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);

    const composer = page.locator(".composer:visible textarea");
    await expect(composer).toBeVisible();
    await composer.fill("/");
    const menu = page.locator(".slash-command-menu:visible, [role='listbox']:visible").first();
    await expect(menu.locator(".slash-command-name").getByText("/image", { exact: true })).toBeVisible();
    await expect(menu.locator(".slash-command-name").getByText("/video", { exact: true })).toBeVisible();

    // Submit /image neon mountain size=1024x1024 seed=7 -> creates Canvas media item, NO user chat message.
    await composer.fill("/image neon mountain size=1024x1024 seed=7");
    await composer.press("Enter");

    const canvasMedia = page.locator(".canvas-panel:visible .media-canvas-view");
    await expect(canvasMedia).toBeVisible({ timeout: 20_000 });
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(canvasMedia).toContainText("neon mountain");
    await expect(canvasMedia).toContainText("seed 7");
    await expectImageLoaded(canvasMedia.locator("img.media-canvas-image"));
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);

    const splitter = canvasMedia.getByRole("separator", { name: "Resize media and details" });
    await expect(splitter).toBeVisible();
    const stage = canvasMedia.locator(".media-canvas-stage");
    const details = canvasMedia.locator(".media-canvas-details");
    const beforeStage = (await stage.boundingBox())!;
    const beforeDetails = (await details.boundingBox())!;

    // Pressing ArrowDown from the auto layout must never shrink the stage.
    await splitter.focus();
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await stage.boundingBox())!.height).toBeGreaterThanOrEqual(beforeStage.height - 1);
    await splitter.dblclick();

    const splitterBox = (await splitter.boundingBox())!;
    const startX = splitterBox.x + splitterBox.width / 2;
    const startY = splitterBox.y + splitterBox.height / 2;
    const targetY = startY - 180;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, targetY, { steps: 10 });
    await page.mouse.up();

    await expect
      .poll(async () => {
        const box = (await splitter.boundingBox())!;
        return Math.abs(box.y + box.height / 2 - targetY);
      })
      .toBeLessThan(5);
    await expect.poll(async () => (await stage.boundingBox())!.height).toBeLessThan(beforeStage.height - 150);
    await expect.poll(async () => (await details.boundingBox())!.height).toBeGreaterThan(beforeDetails.height + 150);

    const draggedStage = (await stage.boundingBox())!;
    await splitter.focus();
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await stage.boundingBox())!.height).toBeGreaterThan(draggedStage.height + 5);
    const resizedStage = (await stage.boundingBox())!;

    await page.reload();
    await expect(canvasMedia).toBeVisible({ timeout: 20_000 });
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect.poll(async () => Math.abs((await stage.boundingBox())!.height - resizedStage.height)).toBeLessThan(5);

    await splitter.dblclick();
    await expect.poll(async () => (await stage.boundingBox())!.height).toBeGreaterThan(resizedStage.height + 60);
    expect(await page.evaluate(() => localStorage.getItem("mirador-media-stage-share"))).toBeNull();

    // /video with an image attached in chat animates that image.
    const videoFormsBefore = radianceVideoForms.length;
    await canvasMedia.getByRole("button", { name: "Attach to chat", exact: true }).click();
    await expect(composer).toHaveValue(/\[Image #\d+\]/);
    const attachedImage = (await composer.inputValue()).trim();
    await composer.fill(`/video slow pan over the ridge ${attachedImage}`);
    await composer.press("Enter");
    const animated = page.locator(".canvas-panel:visible .media-canvas-view", { hasText: "slow pan over the ridge" });
    await expect(animated).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(animated.locator("video")).toBeVisible();
    expect(radianceVideoForms).toHaveLength(videoFormsBefore + 1);
    expect(Object.values(radianceVideoForms.at(-1)!).some((value) => value.startsWith("[file:"))).toBe(true);
    await expect(composer).toHaveValue("");

    // Submit bare /video -> opens Canvas Media Studio tab in Video mode.
    await composer.fill("/video");
    await composer.press("Enter");
    const studio = page.locator(".canvas-panel:visible .media-studio");
    await expect(studio).toBeVisible();
    await expect(studio.getByRole("tab", { name: "Text to video" })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);

    // The tests after this one count the gallery's items.
    const animatedTile = studio.locator(".media-studio-gallery .media-studio-tile[title^='slow pan over the ridge']");
    await animatedTile.click();
    const stageCard = studio.locator(".media-studio-stage-card");
    await stageCard.getByRole("button", { name: "Delete", exact: true }).click();
    await stageCard.getByRole("button", { name: "Delete?", exact: true }).click();
    await expect(animatedTile).toHaveCount(0);

    errors.assertNone();
  });

  test("a music model on Radiance makes songs from /sound and Media Studio", async ({ page }) => {
    test.setTimeout(90_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);
    const composer = page.locator(".composer:visible textarea");
    await expect(composer).toBeVisible();

    await composer.fill("/");
    const menu = page.locator(".slash-command-menu:visible, [role='listbox']:visible").first();
    await expect(menu.locator(".slash-command-name").getByText("/image", { exact: true })).toBeVisible();
    await expect(menu.locator(".slash-command-name").getByText("/sound", { exact: true })).toHaveCount(0);
    await composer.fill("");

    radianceHasMusic = true;
    const settings = await openSettings(page, "Media");
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    const musicRow = settings.locator(".media-settings-models .media-settings-model-row", { hasText: "minimax-music3" });
    await expect(musicRow.locator(".media-pill")).toContainText(["Sound"]);
    const soundDefault = (dialog: Locator) =>
      dialog.locator(".media-settings-defaults-grid .media-settings-field").filter({ hasText: "Default sound model" }).locator("select");
    await soundDefault(settings).selectOption("minimax-music3");
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings.getByRole("status")).toHaveText("Saved.");
    await settings.getByRole("button", { name: "Close" }).click();
    await expect(settings).toBeHidden();
    const reopened = await openSettings(page, "Media");
    await expect(soundDefault(reopened)).toHaveValue("minimax-music3");
    await reopened.getByRole("button", { name: "Close" }).click();
    await expect(reopened).toBeHidden();

    await composer.fill("/");
    await expect(menu.locator(".slash-command-name").getByText("/sound", { exact: true })).toBeVisible();

    await composer.fill("/sound dreamy synth pop seconds=5\n[verse]\nNeon rain on the window");
    await composer.press("Enter");
    await expect(composer).toHaveValue("");
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);
    await expect
      .poll(() => radianceRequests.filter((r) => r.path === "/v1/audio/speech").map((r) => r.body))
      .toEqual([
        {
          model: "minimax-music3",
          input: "[verse]\nNeon rain on the window",
          instructions: "dreamy synth pop",
          response_format: "wav",
          duration: 5,
          stream_format: "audio",
        },
      ]);

    const song = page.locator(".canvas-panel:visible .media-canvas-view", { hasText: "dreamy synth pop" });
    await expect(song).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(song.locator(".media-canvas-lyrics")).toHaveText("[verse]\nNeon rain on the window");
    const player = song.locator("audio.media-canvas-audio");
    await expect(player).toBeVisible();
    await expect.poll(() => player.evaluate((el) => (el as HTMLAudioElement).duration)).toBeCloseTo(0.5, 1);
    await expect(song.getByRole("button", { name: "Attach to chat" })).toHaveCount(0);
    await expect(song.getByRole("separator")).toHaveCount(0);
    const songBox = (await song.boundingBox())!;
    const songStageBox = (await song.locator(".media-canvas-stage").boundingBox())!;
    expect(songStageBox.height).toBeLessThan(140);
    expect(songStageBox.height / songBox.height).toBeLessThan(0.25);
    expect(await song.locator(".media-canvas-lyrics").evaluate((el) => getComputedStyle(el).maxHeight)).toBe("none");

    await composer.fill("/sound slow harp seconds=5\n[verse]\nMoon over the barn");
    await composer.press("Enter");
    const harp = page.locator(".canvas-panel:visible .media-canvas-view", { hasText: "slow harp" });
    await expect(harp).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expectSwitchToStartAFreshPlayer(page.locator(".canvas-panel:visible .media-canvas-view audio.media-canvas-audio"), async () => {
      await page.locator(".canvas-panel:visible .history-toggle").click();
      await page.locator(".canvas-panel:visible .canvas-history").getByRole("button", { name: "dreamy synth pop" }).click();
      await expect(song).toBeVisible();
    });

    await composer.fill("/sound");
    await composer.press("Enter");
    await expect(page.locator(".composer-problem:visible")).toHaveCount(0);
    const studio = page.locator(".canvas-panel:visible .media-studio");
    await expect(studio).toBeVisible();
    await expect(studio.getByRole("tab", { name: "Music", exact: true })).toHaveAttribute("aria-selected", "true");

    const stage = studio.locator(".media-studio-stage-card");
    await studio.locator("textarea.media-studio-prompt").first().fill("A calm lullaby");
    await studio.getByRole("textbox", { name: "Lyrics" }).fill("Hush now");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expect(studio.locator(".media-studio-gallery .media-studio-tile[title='A calm lullaby']")).toHaveCount(1);
    await expectOnStage(studio, "A calm lullaby", 20_000);
    await expect(stage.locator(".media-canvas-lyrics")).toHaveText("Hush now");
    const studioStageBox = (await stage.locator(".media-canvas-stage").boundingBox())!;
    expect(studioStageBox.height).toBeLessThan(140);

    await stage.getByRole("button", { name: "Save to workspace" }).click();
    await stage.locator(".media-canvas-save-form input").fill("music/lullaby.wav");
    await stage.locator(".media-canvas-save-form").getByRole("button", { name: "Save", exact: true }).click();
    await expect(stage.getByRole("status")).toContainText("music/lullaby.wav");
    const saved = readFileSync(join(host.projectDir, "music", "lullaby.wav"));
    expect(saved.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(saved.readUInt32LE(4)).toBe(saved.length - 8);
    expect(saved.readUInt32LE(40)).toBe(saved.length - 44);

    await studio.getByRole("button", { name: "Sounds", exact: true }).click();
    await expect(studio.locator(".media-studio-gallery .media-studio-tile")).toHaveCount(3);

    const tileOf = (title: string) => studio.locator(`.media-studio-gallery .media-studio-tile[title='${title}']`);
    await expectSwitchToStartAFreshPlayer(stage.locator("audio.media-canvas-audio"), async () => {
      await tileOf("slow harp").click();
      await expect(stage.locator(".media-canvas-lyrics")).toHaveText("[verse]\nMoon over the barn");
    });

    for (const title of ["A calm lullaby", "slow harp", "dreamy synth pop"]) {
      const tile = tileOf(title);
      await tile.click();
      await stage.getByRole("button", { name: "Delete", exact: true }).click();
      await stage.getByRole("button", { name: "Delete?", exact: true }).click();
      await expect(tile).toHaveCount(0);
    }
    await studio.getByRole("button", { name: "All", exact: true }).click();
    await expect(studio.locator(".media-studio-gallery .media-studio-tile")).toHaveCount(3);

    radianceHasMusic = false;
    errors.assertNone();
  });

  test("Google Gemini API setup, image + Veo video generation, delete, and #/media pop-out", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);
    await expect(page.locator(".composer:visible textarea")).toBeVisible();

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radio", { name: /Google Gemini API/ }).click();
    await settings.locator("#media-primary-key").fill("test-gemini-key");
    await settings.locator("#media-primary-base-url").fill(`${serverOrigin(geminiServer)}/v1beta`);
    await settings.getByRole("button", { name: "Test & discover models" }).click();

    const modelList = settings.locator(".media-settings-models");
    await expect(modelList).toBeVisible();
    await expect(modelList.getByText("gemini-2.5-flash-image")).toBeVisible();
    await expect(modelList.getByText("veo-3.1-generate-preview")).toBeVisible();
    await expect(modelList.getByText("gemini-2.5-pro")).toHaveCount(0);

    const defaultsGrid = settings.locator(".media-settings-defaults-grid");
    for (const label of [
      "Default image upscaler",
      "Default subject mask model",
      "Default video upscaler",
      "Default speech model",
      "Default 3D model",
    ]) {
      await expect(defaultsGrid.getByText(label, { exact: true })).toHaveCount(0);
    }

    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByRole("status")).toHaveText("Saved.");
    await settings.getByRole("button", { name: "Close" }).click();
    await expect(settings).toBeHidden();

    // Open Media Studio tab and generate a Gemini image.
    const canvas = page.locator(".canvas-panel:visible");
    await canvas.getByRole("button", { name: "Media Studio", exact: true }).click();
    const studio = canvas.locator(".media-studio");
    await expect(studio).toBeVisible();

    const modalityTabs = studio.getByRole("tablist", { name: "Media type" });
    const submodes = studio.getByRole("tablist", { name: "Generation mode" });
    await expect(modalityTabs.getByRole("tab", { name: "Audio", exact: true })).toHaveCount(0);
    await expect(modalityTabs.getByRole("tab", { name: "3D", exact: true })).toHaveCount(0);
    await modalityTabs.getByRole("tab", { name: "Image", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveCount(0);
    await expect(submodes.getByRole("tab", { name: "Mask", exact: true })).toHaveCount(0);
    await modalityTabs.getByRole("tab", { name: "Video", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveCount(0);

    const galleryTiles = studio.locator(".media-studio-gallery .media-studio-tile");
    await expect(galleryTiles).toHaveCount(3);
    const tilesBefore = 3;

    await studio.getByRole("tab", { name: "Image", exact: true }).click();
    await studio.getByRole("tab", { name: "Generate", exact: true }).click();
    await studio.locator(".media-studio-prompt").fill("Gemini glass prism");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();

    const stage = studio.locator(".media-studio-stage-card");
    await expectOnStage(studio, "Gemini glass prism", 20_000);
    await expectImageLoaded(stage.locator("img.media-canvas-image"));
    expect(geminiSeenKeys.some((key) => key === "test-gemini-key")).toBe(true);
    await expect(studio.locator(".media-studio-gallery .media-studio-tile")).toHaveCount(tilesBefore + 1);

    // Generate a Veo video.
    await studio.getByRole("tab", { name: "Video", exact: true }).click();
    await studio.getByRole("tab", { name: "Text to video" }).click();
    await studio.locator(".media-studio-prompt").fill("Veo clouds drifting");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();

    await expectOnStage(studio, "Veo clouds drifting", 25_000);
    const veoVideo = stage.locator("video.media-canvas-video");
    await expect(veoVideo).toBeVisible();
    expect(await veoVideo.getAttribute("src")).toContain("media-library/");
    await expect(studio.locator(".media-studio-gallery .media-studio-tile")).toHaveCount(tilesBefore + 2);

    // Delete the currently selected gallery item (two-step confirmation).
    await stage.getByRole("button", { name: "Delete", exact: true }).click();
    await stage.getByRole("button", { name: "Delete?", exact: true }).click();
    await expect(studio.locator(".media-studio-gallery .media-studio-tile")).toHaveCount(tilesBefore + 1);

    const remainingCount = await studio.locator(".media-studio-gallery .media-studio-tile").count();

    // Open standalone #/media pop-out window and verify it renders the remaining gallery cleanly.
    const popout = await page.context().newPage();
    const popoutErrors = watchErrors(popout);
    await popout.goto(`${host.origin}/#/media`);
    const popoutStudio = popout.locator(".media-window .media-studio");
    await expect(popoutStudio).toBeVisible();
    await expect(popout.locator(".media-window-title img.plugin-icon")).toBeVisible();
    await expect(popoutStudio.locator(".media-studio-gallery .media-studio-tile")).toHaveCount(remainingCount);
    await popout.close();

    popoutErrors.assertNone();
    errors.assertNone();
  });

  test("separate servers keep image and video models on their own endpoints, including video-only mode", async ({ page }) => {
    test.setTimeout(180_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);
    radianceRequests.length = 0;
    geminiRequests.length = 0;
    radianceHasVideo = true;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    await settings.getByRole("checkbox", { name: /Use a separate server for video/ }).check();
    await settings
      .getByRole("radiogroup", { name: "Separate video server Provider" })
      .getByRole("radio", { name: /Google Gemini API/ })
      .click();
    await settings.locator("#media-video-key").fill("test-gemini-key");
    await settings.locator("#media-video-base-url").fill(`${serverOrigin(geminiServer)}/v1beta`);
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("veo-3.1-generate-preview")).toBeVisible();
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings.getByRole("status")).toHaveText("Saved.");
    await settings.getByRole("button", { name: "Close" }).click();

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    await expect(mediaTab).toBeVisible();
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();

    const imageModelSelect = studio.locator(".media-studio-model-row select").first();
    const imageOptions = await imageModelSelect.locator("option").allTextContents();
    expect(imageOptions.some((text) => text.includes("qwen-image-2.1"))).toBe(true);
    expect(imageOptions.some((text) => text.includes("gemini-2.5-flash-image"))).toBe(false);
    expect(imageOptions.some((text) => text.includes("imagen-3.0-generate-002"))).toBe(false);
    expect(imageOptions.some((text) => text.includes("ltx-2.5"))).toBe(false);

    await studio.locator(".media-studio-prompt").fill("primary image");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expect.poll(() => radianceRequests.filter((request) => request.method === "POST" && request.path === "/v1/images/generations").length).toBe(1);
    await expectOnStage(studio, "primary image", 20_000);

    await studio.getByRole("tab", { name: "Video", exact: true }).click();
    await studio.getByRole("tab", { name: "Text to video", exact: true }).click();
    const videoModelSelect = studio.locator(".media-studio-model-row select").first();
    const videoOptions = await videoModelSelect.locator("option").allTextContents();
    expect(videoOptions.some((text) => text.includes("veo-3.1-generate-preview"))).toBe(true);
    expect(videoOptions.some((text) => text.includes("ltx-2.5"))).toBe(false);
    await studio.locator(".media-studio-prompt").fill("video server video");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expect.poll(() => geminiRequests.filter((request) => request.method === "POST" && request.path.endsWith(":predictLongRunning")).length).toBe(1);
    await expectOnStage(studio, "video server video", 25_000);
    expect(radianceRequests.some((request) => request.method === "POST" && request.path === "/v1/videos")).toBe(false);

    // A size and length only the old video server offers don't follow to Gemini.
    const videoFromPrimary = await openSettings(page, "Media");
    await videoFromPrimary.getByRole("checkbox", { name: /Use a separate server for video/ }).uncheck();
    await videoFromPrimary.getByRole("button", { name: "Save", exact: true }).click();
    await expect(videoFromPrimary.getByRole("status")).toHaveText("Saved.");
    await videoFromPrimary.getByRole("button", { name: "Close" }).click();
    await expect(videoModelSelect.locator("option", { hasText: "ltx-2.5" }).first()).toBeAttached();
    await studio.getByRole("button", { name: /Parameters/ }).click();
    const videoParams = studio.locator(".media-studio-params");
    await videoParams.getByLabel("Size").selectOption("1280x704");
    await videoParams.getByLabel("Duration").selectOption("5");
    const videoFromGemini = await openSettings(page, "Media");
    await videoFromGemini.getByRole("checkbox", { name: /Use a separate server for video/ }).check();
    await videoFromGemini
      .getByRole("radiogroup", { name: "Separate video server Provider" })
      .getByRole("radio", { name: /Google Gemini API/ })
      .click();
    await videoFromGemini.locator("#media-video-key").fill("test-gemini-key");
    await videoFromGemini.locator("#media-video-base-url").fill(`${serverOrigin(geminiServer)}/v1beta`);
    await videoFromGemini.getByRole("button", { name: "Test & discover models" }).click();
    await expect(videoFromGemini.locator(".media-settings-models").getByText("veo-3.1-generate-preview")).toBeVisible();
    await videoFromGemini.getByRole("button", { name: "Save", exact: true }).click();
    await expect(videoFromGemini.getByRole("status")).toHaveText("Saved.");
    await videoFromGemini.getByRole("button", { name: "Close" }).click();
    await expect(videoModelSelect.locator("option", { hasText: "veo-3.1-generate-preview" }).first()).toBeAttached();
    await studio.locator(".media-studio-prompt").fill("no leftovers");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    const veoRequests = () => geminiRequests.filter((request) => request.method === "POST" && request.path.endsWith(":predictLongRunning"));
    await expect.poll(() => veoRequests().length).toBe(2);
    await expect.poll(() => geminiVideoBodies.at(-1)).toContain("no leftovers");
    expect(geminiVideoBodies.at(-1)).not.toMatch(/durationSeconds|aspectRatio|1280x704/);
    const leftoverTile = studio.locator(".media-studio-gallery .media-studio-tile[title='no leftovers']");
    await expectOnStage(studio, "no leftovers", 25_000);
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Delete", exact: true }).click();
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Delete?", exact: true }).click();
    await expect(leftoverTile).toHaveCount(0);

    const videoOnlySettings = await openSettings(page, "Media");
    await videoOnlySettings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: "Off", exact: true }).click();
    await videoOnlySettings.getByRole("button", { name: "Test & discover models" }).click();
    await videoOnlySettings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(videoOnlySettings.getByRole("status")).toHaveText("Saved.");
    await videoOnlySettings.getByRole("button", { name: "Close" }).click();
    await page.goto(conversationUrl);

    const videoOnlyCanvas = page.locator(".canvas-panel:visible");
    const videoOnlyMediaTab = videoOnlyCanvas.getByRole("button", { name: "Media Studio", exact: true });
    await expect(videoOnlyMediaTab).toBeVisible();
    const videoOnlyStudio = videoOnlyCanvas.locator(".media-studio");
    if (!(await videoOnlyStudio.isVisible().catch(() => false))) await videoOnlyMediaTab.click();
    await expect(videoOnlyStudio).toBeVisible();
    await expect(videoOnlyStudio.getByRole("tab", { name: "Image", exact: true })).toHaveCount(0);
    await expect(videoOnlyStudio.getByRole("tab", { name: "Video", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(videoOnlyStudio.getByRole("tab", { name: "Text to video", exact: true })).toHaveAttribute("aria-selected", "true");

    const composer = page.locator(".composer:visible textarea");
    await composer.fill("/");
    const menu = page.locator(".slash-command-menu:visible, [role='listbox']:visible").first();
    await expect(menu.locator(".slash-command-name").getByText("/video", { exact: true })).toBeVisible();
    await expect(menu.locator(".slash-command-name").getByText("/image", { exact: true })).toHaveCount(0);
    await composer.fill("/image foo");
    await composer.press("Enter");
    await expect(page.locator(".composer-problem:visible")).toContainText("Image generation has no primary server yet");
    await composer.fill("");

    await videoOnlyStudio.locator(".media-studio-tile[title='primary image']").first().click();
    await expect(videoOnlyStudio.locator(".media-studio-stage-card").getByRole("button", { name: "Edit image", exact: true })).toHaveCount(0);

    await videoOnlyStudio.locator(".media-studio-stage-card").getByRole("button", { name: "Reuse settings", exact: true }).click();
    await expect(videoOnlyStudio.getByRole("tab", { name: "Text to video", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(videoOnlyStudio.locator(".media-studio-model-row select").first()).toHaveValue("");
    await expect(videoOnlyStudio.locator(".media-studio-custom-input")).toHaveCount(0);
    await expect(videoOnlyStudio.locator(".media-studio-prompt")).toHaveValue("primary image");
    const videoPostsBeforeReuse = geminiRequests.filter((request) => request.method === "POST" && request.path.endsWith(":predictLongRunning")).length;
    await videoOnlyStudio.getByRole("button", { name: "Generate", exact: true }).click();
    await expect
      .poll(() => geminiRequests.filter((request) => request.method === "POST" && request.path.endsWith(":predictLongRunning")).length)
      .toBe(videoPostsBeforeReuse + 1);
    await expect(videoOnlyStudio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-kind", "video");
    await expectOnStage(videoOnlyStudio, "primary image", 25_000);
    errors.assertNone();
  });

  test("Gemini capabilities hide unsupported parameters and filter edit models", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);
    geminiIncludeNativeImage = false;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /Google Gemini API/ }).click();
    await settings.locator("#media-primary-key").fill("test-gemini-key");
    await settings.locator("#media-primary-base-url").fill(`${serverOrigin(geminiServer)}/v1beta`);
    const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
    if (await separateVideo.isChecked()) await separateVideo.uncheck();
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("imagen-3.0-generate-002")).toBeVisible();
    await expect(settings.locator(".media-settings-models").getByText("gemini-2.5-flash-image")).toHaveCount(0);
    await settings
      .locator(".media-settings-defaults-grid .media-settings-field")
      .filter({ hasText: "Default image model" })
      .locator("select")
      .selectOption("imagen-3.0-generate-002");
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings.getByRole("status")).toHaveText("Saved.");
    await settings.getByRole("button", { name: "Close" }).click();

    const composer = page.locator(".composer:visible textarea");
    await composer.fill("/image imagen slash");
    await composer.press("Enter");
    const canvasMedia = page.locator(".canvas-panel:visible .media-canvas-view");
    await expect(canvasMedia).toBeVisible({ timeout: 20_000 });
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(canvasMedia.getByRole("button", { name: "Edit image", exact: true })).toHaveCount(0);
    await expect(canvasMedia.getByRole("button", { name: "Animate to video", exact: true })).toHaveCount(1);

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    await expect(mediaTab).toBeVisible();
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();
    const modelSelect = studio.locator(".media-studio-model-row select").first();
    await modelSelect.selectOption("imagen-3.0-generate-002");
    await expect(studio.getByRole("tab", { name: "Edit", exact: true })).toBeDisabled();
    await expect(studio.getByRole("button", { name: "Add reference image", exact: true })).toHaveCount(0);
    await studio.getByRole("button", { name: /Parameters/ }).click();
    const params = studio.locator(".media-studio-params");
    await expect(params.getByText("Negative prompt", { exact: true })).toBeVisible();
    await expect(params.getByText("Steps", { exact: true })).toHaveCount(0);
    await expect(params.getByText(/Guidance/)).toHaveCount(0);
    await expect(params.getByText("Output format", { exact: true })).toHaveCount(0);

    const stage = studio.locator(".media-studio-stage-card");
    await studio.locator(".media-studio-prompt").fill("imagen only image");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expectOnStage(studio, "imagen only image", 20_000);
    await expect(stage.getByRole("button", { name: "Edit image", exact: true })).toHaveCount(0);

    geminiIncludeNativeImage = true;
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(studio.locator(".media-studio-model-row select option", { hasText: "gemini-2.5-flash-image" })).toHaveCount(1);
    await modelSelect.selectOption("gemini-2.5-flash-image");
    await expect(params.getByText("Seed", { exact: true })).toBeVisible();
    await expect(params.getByText("Steps", { exact: true })).toHaveCount(0);
    await expect(params.getByText(/Guidance/)).toHaveCount(0);
    await expect(params.getByText("Output format", { exact: true })).toHaveCount(0);
    await expect(params.getByText("Negative prompt", { exact: true })).toHaveCount(0);

    await studio.getByRole("button", { name: "Add reference image", exact: true }).click();
    await expect(studio.locator(".media-studio-refs")).toBeVisible();
    await studio.locator(".media-studio-dropzone").first().getByRole("button", { name: "Pick from gallery" }).click();
    await studio.locator(".media-studio-picker-tile[title='imagen only image']").last().click();
    await expect(studio.locator(".media-studio-dropzone img.media-studio-ref-thumb").first()).toBeVisible();
    await modelSelect.selectOption("imagen-3.0-generate-002");
    await expect(studio.locator(".media-studio-refs")).toHaveCount(0);
    await expect(studio.getByRole("button", { name: "Hide reference image", exact: true })).toHaveCount(0);

    await modelSelect.selectOption("");
    await studio.getByRole("tab", { name: "Edit", exact: true }).click();
    await expect(studio.locator(".media-settings-pills").getByText("Edit", { exact: true })).toBeVisible();
    const editOptions = await modelSelect.locator("option").allTextContents();
    expect(editOptions.some((text) => text.includes("gemini-2.5-flash-image"))).toBe(true);
    expect(editOptions.some((text) => text.includes("imagen-3.0-generate-002"))).toBe(false);

    await expect(stage.getByRole("button", { name: "Edit image", exact: true })).toHaveCount(1);
    geminiIncludeNativeImage = false;
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Edit", exact: true })).toBeDisabled();
    await expect(studio.getByRole("tab", { name: "Generate", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(stage.getByRole("button", { name: "Edit image", exact: true })).toHaveCount(0);

    const restoreSettings = await openSettings(page, "Media");
    await restoreSettings
      .locator(".media-settings-defaults-grid .media-settings-field")
      .filter({ hasText: "Default image model" })
      .locator("select")
      .selectOption("");
    await restoreSettings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(restoreSettings.getByRole("status")).toHaveText("Saved.");
    await restoreSettings.getByRole("button", { name: "Close" }).click();
    errors.assertNone();
  });

  test("hidden references are never sent during generation or settings reuse", async ({ page }) => {
    test.setTimeout(180_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);
    radianceRequests.length = 0;
    radianceHasVideo = true;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
    if (await separateVideo.isChecked()) await separateVideo.uncheck();
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("qwen-image-2.1")).toBeVisible();
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings.getByRole("status")).toHaveText("Saved.");
    await settings.getByRole("button", { name: "Close" }).click();

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    await expect(mediaTab).toBeVisible();
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();
    await studio.getByRole("tab", { name: "Generate", exact: true }).click();

    const imageRequests = () =>
      radianceRequests.filter(
        (request) => request.method === "POST" && (request.path === "/v1/images/generations" || request.path === "/v1/images/edits"),
      );
    const generate = async (prompt: string) => {
      const before = imageRequests().length;
      await studio.locator(".media-studio-prompt").fill(prompt);
      await studio.getByRole("button", { name: "Generate", exact: true }).click();
      await expect.poll(() => imageRequests().length).toBe(before + 1);
      await expectOnStage(studio, prompt, 20_000);
      return imageRequests().at(-1)!;
    };
    const expectNoReference = (request: (typeof radianceRequests)[number]) => {
      expect(request.path).toBe("/v1/images/generations");
      expect(request.body).not.toHaveProperty("image");
      expect(request.body).not.toHaveProperty("images");
      expect(request.body).not.toHaveProperty("input_reference");
      expect(request.body).not.toHaveProperty("first_frame");
      expect(request.body).not.toHaveProperty("last_frame");
      expect(request.body).not.toHaveProperty("mask");
    };

    await generate("reference source");
    await studio.getByRole("tab", { name: "Edit", exact: true }).click();
    await studio.locator(".media-studio-dropzone").first().getByRole("button", { name: "Pick from gallery" }).click();
    await studio.locator(".media-studio-picker-tile[title='reference source']").last().click();
    await expect(studio.locator(".media-studio-dropzone img.media-studio-ref-thumb").first()).toBeVisible();
    await studio.getByRole("tab", { name: "Generate", exact: true }).click();
    await expect(studio.locator(".media-studio-refs")).toHaveCount(0);
    expectNoReference(await generate("hidden after mode switch"));

    // Leaving the mode while an image uploads leaves no thumbnail behind that can't be sent.
    let finishUpload!: () => void;
    const uploadHeld = new Promise<void>((resolve) => (finishUpload = resolve));
    await page.route("**/media-library/reference*", async (route) => {
      await uploadHeld;
      await route.continue().catch(() => {});
    });
    await studio.getByRole("tab", { name: "Edit", exact: true }).click();
    const editDropzone = studio.locator(".media-studio-dropzone").first();
    const clearPicked = editDropzone.getByRole("button", { name: "Clear", exact: true });
    if (await clearPicked.isVisible()) await clearPicked.click();
    await editDropzone.locator("input[type='file']").setInputFiles({
      name: "slow.png",
      mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
    });
    await expect(editDropzone.locator("img.media-studio-ref-thumb")).toBeVisible();
    await studio.getByRole("tab", { name: "Generate", exact: true }).click();
    finishUpload();
    await studio.getByRole("tab", { name: "Edit", exact: true }).click();
    await expect(studio.locator(".media-studio-dropzone").first()).toBeVisible();
    await expect(studio.locator(".media-studio-dropzone img.media-studio-ref-thumb")).toHaveCount(0);
    await page.unroute("**/media-library/reference*");
    await studio.getByRole("tab", { name: "Generate", exact: true }).click();

    await studio.getByRole("button", { name: "Add reference image", exact: true }).click();
    await expect(studio.locator(".media-studio-refs")).toBeVisible();
    await studio.getByRole("button", { name: "Hide reference image", exact: true }).click();
    await expect(studio.locator(".media-studio-refs")).toHaveCount(0);
    expectNoReference(await generate("hidden after toggle"));

    await studio.getByRole("button", { name: "Add reference image", exact: true }).click();
    await studio.locator(".media-studio-tile[title='hidden after mode switch']").first().click();
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Reuse settings", exact: true }).click();
    await expect(studio.locator(".media-studio-refs")).toHaveCount(0);
    expectNoReference(await generate("hidden after reuse"));
    errors.assertNone();
  });

  test("Media Studio intents apply once on remount and never leak to another pane", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);
    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    await expect(mediaTab).toBeVisible();

    const composer = page.locator(".composer:visible textarea");
    await composer.fill("/video");
    await composer.press("Enter");
    const studio = canvas.locator(".media-studio");
    await expect(studio).toBeVisible();
    await expect(studio.getByRole("tab", { name: "Text to video", exact: true })).toHaveAttribute("aria-selected", "true");
    await studio.getByRole("tab", { name: "Image", exact: true }).click();
    await studio.getByRole("tab", { name: "Generate", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Generate", exact: true })).toHaveAttribute("aria-selected", "true");

    await mediaTab.click();
    await expect(studio).toHaveCount(0);
    await mediaTab.click();
    await expect(studio).toBeVisible();
    await expect(studio.getByRole("tab", { name: "Image", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.getByRole("tab", { name: "Generate", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.getByRole("tab", { name: "Text to video", exact: true })).toHaveCount(0);

    const freshConversationId = await startConversation(page);
    await page.goto(host.origin);
    await page.reload();
    const mainTool = page.locator('[data-tool-builtin="media-studio"]');
    await expect(mainTool).toBeVisible();
    await expect(mainTool.locator("img.plugin-icon")).toHaveCSS("width", "20px");
    await mainTool.click();
    await expect(page.locator(".media-studio-main-pane .media-studio")).toBeVisible();
    await expect(page.locator(".media-studio-main-pane .tool-pane-heading img.plugin-icon")).toBeVisible();

    const conversationRow = page.locator(`li[data-reorder-id="${freshConversationId}"]:visible`).first();
    await expect(conversationRow).toBeVisible();
    await conversationRow.click();
    await expect(page.locator(".composer:visible textarea")).toBeVisible();
    const selectedCanvas = page.locator(".canvas-panel:visible");
    await expect(selectedCanvas).toBeVisible();
    await expect(selectedCanvas.locator(".media-studio")).toHaveCount(0);
    errors.assertNone();
  });

  test("two-level modality tabs, MiniMax-H3 first_frame I2V, and multi-ref image editing", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);

    radianceRequests.length = 0;
    radianceHasVideo = false;
    radianceHasMiniMaxH3 = true;
    radianceHasMusic = true;
    radianceImageMaxRefImages = 4;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
    if (await separateVideo.isChecked()) await separateVideo.uncheck();
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("minimax-h3")).toBeVisible();
    const saveButton = settings.getByRole("button", { name: "Save", exact: true });
    if (await saveButton.isEnabled()) {
      await saveButton.click();
      await expect(settings.getByRole("status")).toHaveText("Saved.");
    }
    await settings.getByRole("button", { name: "Close" }).click();

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();

    // Two-level modality tabs switch cleanly between Image / Video / Audio.
    const modalityTabs = studio.getByRole("tablist", { name: "Media type" });
    await expect(modalityTabs.getByRole("tab", { name: "Image", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(modalityTabs.getByRole("tab", { name: "Video", exact: true })).toBeVisible();
    await expect(modalityTabs.getByRole("tab", { name: "Audio", exact: true })).toBeVisible();

    await modalityTabs.getByRole("tab", { name: "Audio", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Music", exact: true })).toHaveAttribute("aria-selected", "true");
    await modalityTabs.getByRole("tab", { name: "Video", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Image to video", exact: true })).toBeEnabled();
    await studio.getByRole("tab", { name: "Image to video", exact: true }).click();
    await expect(studio.locator(".media-studio-model-row select option", { hasText: "minimax-h3" })).toHaveCount(1);

    // Remembered sub-mode when switching back to Video.
    await modalityTabs.getByRole("tab", { name: "Image", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Generate", exact: true })).toHaveAttribute("aria-selected", "true");
    await modalityTabs.getByRole("tab", { name: "Video", exact: true }).click();
    await expect(studio.getByRole("tab", { name: "Image to video", exact: true })).toHaveAttribute("aria-selected", "true");

    // MiniMax-H3 (video_image_cond: false, video_keyframes: true) sends first_frame instead of input_reference.
    await studio.locator(".media-studio-dropzone").first().getByRole("button", { name: "Pick from gallery" }).click();
    await studio.locator(".media-studio-picker-tile").first().click();
    await studio.locator(".media-studio-prompt").fill("minimax keyframe pan");
    const videoPostsBefore = radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/videos").length;
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expect
      .poll(() => radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/videos").length)
      .toBe(videoPostsBefore + 1);
    const lastVideoReq = radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/videos").at(-1)!;
    expect(lastVideoReq.body).toContain("first_frame");
    expect(lastVideoReq.body).not.toContain("input_reference");
    await expectOnStage(studio, "minimax keyframe pan", 25_000);

    // Multi-ref image editing in Media Studio sends image[].
    await modalityTabs.getByRole("tab", { name: "Image", exact: true }).click();
    await studio.getByRole("tab", { name: "Edit", exact: true }).click();
    const multiRefs = studio.locator(".media-studio-multi-refs[data-ref-kind='image']");
    await expect(multiRefs).toBeVisible();
    await studio.locator(".media-studio-dropzone").first().getByRole("button", { name: "Pick from gallery" }).click();
    await studio.locator(".media-studio-picker-tile").first().click();
    await multiRefs.getByRole("button", { name: "Pick from gallery" }).click();
    await multiRefs.locator(".media-studio-picker-tile").first().click();
    await expect(multiRefs.locator(".media-studio-ref-chip")).toHaveCount(1);
    await studio.locator(".media-studio-prompt").fill("blend two refs");
    const editPostsBefore = radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/images/edits").length;
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expect
      .poll(() => radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/images/edits").length)
      .toBe(editPostsBefore + 1);
    const lastEditReq = radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/images/edits").at(-1)!;
    expect(lastEditReq.body).toContain("image[]");
    await expectOnStage(studio, "blend two refs", 20_000);

    // Typing a model's name keeps the images added for it, though the first model takes fewer.
    radianceImageMaxRefImages = 2;
    radianceHasMultiRefEditor = true;
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    const editModel = studio.locator(".media-studio-model-row select");
    const refChips = multiRefs.locator(".media-studio-ref-chip");
    await expect(editModel.locator("option", { hasText: "flux-edit" })).toHaveCount(1);
    await editModel.selectOption("flux-edit");
    while ((await refChips.count()) < 3) {
      const chipsBefore = await refChips.count();
      await multiRefs.getByRole("button", { name: "Pick from gallery" }).click();
      await multiRefs.locator(".media-studio-picker-tile:enabled").first().click();
      await expect(refChips).toHaveCount(chipsBefore + 1);
    }
    await editModel.selectOption({ label: "Custom…" });
    await studio.locator(".media-studio-model-row input[type='text']").fill("flux-edit");
    await expect(refChips).toHaveCount(3);
    await editModel.selectOption("");
    await expect(refChips).toHaveCount(1);

    radianceImageMaxRefImages = 1;
    radianceHasMultiRefEditor = false;
    radianceHasMiniMaxH3 = false;
    radianceHasMusic = false;
    errors.assertNone();
  });

  test("fixed steps pill, rebalance, video sampler, guide audio, and Reference media only in T2V", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);

    radianceRequests.length = 0;
    radianceHasVideo = false;
    radianceHasMiniMaxH3 = true;
    radianceImageFixedSteps = 4;
    radianceImageRebalance = ["legacy", "balanced", "detail"];
    radianceVideoSamplers = ["euler", "res_multistep"];
    radianceVideoMaxRefImages = 4;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
    if (await separateVideo.isChecked()) await separateVideo.uncheck();
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("minimax-h3")).toBeVisible();
    await settings.getByRole("button", { name: "Close" }).click();

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();

    // Image mode: fixed-steps pill replaces steps input, and rebalance dropdown sends value.
    await studio.getByRole("tab", { name: "Image", exact: true }).click();
    await studio.getByRole("tab", { name: "Generate", exact: true }).click();
    const paramsBtn = studio.getByRole("button", { name: /Parameters/ });
    if ((await paramsBtn.getAttribute("aria-expanded")) !== "true") await paramsBtn.click();
    const params = studio.locator(".media-studio-params");
    await expect(params.locator(".media-studio-fixed-pill")).toHaveText("4 (fixed)");
    await expect(params.locator(".media-studio-param", { hasText: "Steps" }).locator("input")).toHaveCount(0);
    const rebalanceSelect = params.locator(".media-studio-param", { hasText: "Rebalance" }).locator("select");
    await expect(rebalanceSelect).toBeVisible();
    await rebalanceSelect.selectOption("balanced");
    await studio.locator(".media-studio-prompt").fill("rebalanced image");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expect
      .poll(() => radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/images/generations").at(-1)?.body)
      .toMatchObject({ rebalance: "balanced" });
    await expectOnStage(studio, "rebalanced image", 20_000);

    // Video T2V mode: sampler dropdown, guide audio with negative frame input, and Reference media toggle (plain wording).
    await studio.getByRole("tab", { name: "Video", exact: true }).click();
    await studio.getByRole("tab", { name: "Text to video", exact: true }).click();
    await expect(params.locator(".media-studio-param", { hasText: "Sampler" }).locator("select")).toBeVisible();
    await expect(studio.getByText("Song guide (optional)")).toBeVisible();
    const guideFrameInput = studio.locator(".media-studio-guide-frame input");
    await expect(guideFrameInput).not.toHaveAttribute("min", "0");
    await guideFrameInput.fill("-4");

    const refMediaToggle = studio.getByRole("button", { name: /Reference media/ });
    await expect(refMediaToggle).toBeVisible();
    await expect(refMediaToggle).not.toContainText("ref2va");
    await refMediaToggle.click();
    await expect(studio.locator(".media-studio-multi-refs[data-ref-kind='image']")).toBeVisible();

    // Switching to I2V hides Reference media toggle and clears its panel.
    await studio.getByRole("tab", { name: "Image to video", exact: true }).click();
    await expect(studio.getByRole("button", { name: /Reference media/ })).toHaveCount(0);
    await expect(studio.locator(".media-studio-multi-refs[data-ref-kind='image']")).toHaveCount(0);

    radianceHasMiniMaxH3 = false;
    radianceImageFixedSteps = 0;
    radianceImageRebalance = [];
    radianceVideoSamplers = [];
    radianceVideoMaxRefImages = 0;
    errors.assertNone();
  });

  test("upscalers and subject masks: discovery, Studio tabs, one-click chaining, and /upscale & /mask slash commands", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);

    radianceRequests.length = 0;
    radianceEditForms.length = 0;
    radianceMaskForms.length = 0;
    radianceHasVideo = false;
    radianceHasMiniMaxH3 = false;
    radianceHasMusic = false;
    radianceHasUpscale = true;
    radianceHasMask = true;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
    if (await separateVideo.isChecked()) await separateVideo.uncheck();
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("kandinsky-imagesr")).toBeVisible();
    await expect(settings.locator(".media-settings-models").getByText("u2netp")).toBeVisible();
    await expect(settings.getByText("Default image upscaler")).toBeVisible();
    await expect(settings.getByText("Default subject mask model")).toBeVisible();
    const saveButton = settings.getByRole("button", { name: "Save", exact: true });
    if (await saveButton.isEnabled()) {
      await saveButton.click();
      await expect(settings.getByRole("status")).toHaveText("Saved.");
    }
    await settings.getByRole("button", { name: "Close" }).click();

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();

    // Upscale and Mask sub-mode tabs appear under Image.
    const submodes = studio.getByRole("tablist", { name: "Generation mode" });
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toBeVisible();
    await expect(submodes.getByRole("tab", { name: "Mask", exact: true })).toBeVisible();

    // Generate a base image with explicit 1024x1024 size first so we verify size does NOT leak into Upscale.
    await submodes.getByRole("tab", { name: "Generate", exact: true }).click();
    const paramsBtn = studio.getByRole("button", { name: /Parameters/ });
    if ((await paramsBtn.getAttribute("aria-expanded")) !== "true") await paramsBtn.click();
    await studio.locator(".media-studio-param", { hasText: "Size" }).locator("select").selectOption("1024x1024");
    await studio.locator(".media-studio-prompt").fill("base portrait");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expectOnStage(studio, "base portrait", 20_000);
    expect(radianceRequests.filter((r) => r.method === "POST" && r.path === "/v1/images/generations").at(-1)?.body).toMatchObject({
      size: "1024x1024",
    });

    // One-click Upscale button switches to upscale_image mode without prompt box, clears leaked size, and preloads the image.
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Upscale", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-prompt")).toHaveCount(0);
    await expect(studio.locator(".media-studio-dropzone.has-image")).toBeVisible();
    await expect(studio.locator(".media-studio-param", { hasText: "Target size" }).locator("input")).toHaveValue("");
    await studio.locator(".media-studio-param", { hasText: "Scale" }).locator("select").selectOption("2");
    await studio.locator(".media-studio-param", { hasText: "Creativity" }).locator("select").selectOption("1");
    await studio.locator(".media-studio-submit-row").getByRole("button", { name: "Upscale", exact: true }).click();
    await expect.poll(() => radianceEditForms.length).toBe(1);
    expect(radianceEditForms[0]).toMatchObject({
      model: "kandinsky-imagesr",
      scale: "2",
      creativity: "1",
    });
    expect(radianceEditForms[0]?.size).toBeUndefined();
    expect(radianceEditForms[0]?.prompt).toBeUndefined();
    expect(radianceEditForms[0]?.stream).toBeUndefined();
    expect(radianceEditForms[0]?.n).toBeUndefined();
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(studio.locator(".media-studio-stage-card")).toContainText("Image upscale");
    await expect(studio.locator(".media-studio-stage-card")).toContainText("2×");
    await expect(studio.locator(".media-studio-stage-card")).toContainText("Level 1");
    await expect(studio.locator(".media-studio-stage-card")).toContainText("2048x2048");

    // Switching upscaler model from kandinsky-imagesr ([1,2,4], level 3) to esrgan-x4 ([4], level 0) clears stale scale=2 & creativity=2.
    const modelSelect = studio.locator(".media-studio-model-row select").first();
    await studio.locator(".media-studio-param", { hasText: "Scale" }).locator("select").selectOption("2");
    await studio.locator(".media-studio-param", { hasText: "Creativity" }).locator("select").selectOption("2");
    await modelSelect.selectOption("esrgan-x4");
    await expect(studio.locator(".media-studio-param", { hasText: "Scale" }).locator("select")).toHaveValue("");
    await expect(studio.locator(".media-studio-param", { hasText: "Creativity" })).toHaveCount(0);
    await studio.locator(".media-studio-submit-row").getByRole("button", { name: "Upscale", exact: true }).click();
    await expect.poll(() => radianceEditForms.length).toBe(2);
    expect(radianceEditForms[1]).toMatchObject({ model: "esrgan-x4" });
    expect(radianceEditForms[1]?.scale).toBeUndefined();
    expect(radianceEditForms[1]?.creativity).toBeUndefined();
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await modelSelect.selectOption("kandinsky-imagesr");

    // One-click Cut out button switches to mask mode, sends background=transparent and then background=auto.
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Cut out", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Mask", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-prompt")).toHaveCount(0);
    // JPEG is hidden for transparent cutouts.
    await expect(studio.locator(".media-studio-param", { hasText: "Output format" }).locator("select option[value='jpeg']")).toHaveCount(0);
    await studio.locator(".media-studio-submit-row").getByRole("button", { name: "Cut out subject", exact: true }).click();
    await expect.poll(() => radianceMaskForms.length).toBe(1);
    expect(radianceMaskForms[0]).toMatchObject({
      model: "u2netp",
      background: "transparent",
      response_format: "b64_json",
    });
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(studio.locator(".media-studio-stage-card")).toContainText("Subject cutout");

    // Switch to Subject mask (auto): JPEG becomes available and background=auto is sent.
    await studio.getByRole("radio", { name: "Subject mask", exact: true }).click();
    await expect(studio.locator(".media-studio-param", { hasText: "Output format" }).locator("select option[value='jpeg']")).toHaveCount(1);
    await studio.locator(".media-studio-submit-row").getByRole("button", { name: "Create mask", exact: true }).click();
    await expect.poll(() => radianceMaskForms.length).toBe(2);
    expect(radianceMaskForms[1]).toMatchObject({
      model: "u2netp",
      background: "auto",
      response_format: "b64_json",
    });
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(studio.locator(".media-studio-stage-card")).toContainText("Subject mask");

    // Bare /upscale opens Media Studio in upscale_image mode without starting an agent turn.
    const composer = page.locator(".composer:visible textarea");
    await composer.fill("/upscale");
    await composer.press("Enter");
    await expect(studio).toBeVisible();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);

    // Slash commands without an attached image and with args show a clear inline notice.
    await composer.fill("/upscale scale=4");
    await composer.press("Enter");
    await expect(page.locator(".composer-problem:visible")).toContainText("Attach an image");
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);

    // Attach the image to chat and run /upscale and /mask slash commands.
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Attach to chat", exact: true }).click();
    await expect(composer).toHaveValue(/\[Image #1\]/);
    const token1 = (await composer.inputValue()).trim();
    await composer.fill(`/mask bg=opaque ${token1}`);
    await composer.press("Enter");
    await expect(page.locator(".composer-problem:visible")).toContainText('"transparent" or "auto"');
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);

    await composer.fill(`/upscale scale=4 creativity=2 ${token1}`);
    await composer.press("Enter");
    await expect.poll(() => radianceEditForms.length).toBe(3);
    expect(radianceEditForms[2]).toMatchObject({
      model: "kandinsky-imagesr",
      scale: "4",
      creativity: "2",
    });
    expect(radianceEditForms[2]?.prompt).toBeUndefined();
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);

    // The /upscale result opens on the canvas with one-click chaining buttons too.
    const canvasMedia = canvas.locator(".media-canvas-view");
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(canvasMedia).toContainText("Image upscale");
    await expect(canvasMedia).toContainText("4×");
    await expect(canvasMedia).toContainText("Level 2");
    await expect(canvasMedia.getByRole("button", { name: "Upscale", exact: true })).toBeVisible();
    await expect(canvasMedia.getByRole("button", { name: "Cut out", exact: true })).toBeVisible();

    // Click Upscale directly inside .media-canvas-view -> opens Media Studio in Upscale mode with the image loaded.
    await canvasMedia.getByRole("button", { name: "Upscale", exact: true }).click();
    await expect(studio).toBeVisible();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-dropzone.has-image")).toBeVisible();

    // Toggle the Media Studio tab off to return to .media-canvas-view, then click Cut out directly inside .media-canvas-view.
    await mediaTab.click();
    await expect(canvasMedia).toBeVisible();
    await canvasMedia.getByRole("button", { name: "Cut out", exact: true }).click();
    await expect(studio).toBeVisible();
    await expect(submodes.getByRole("tab", { name: "Mask", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-dropzone.has-image")).toBeVisible();

    // Toggle the Media Studio tab off again, attach from the canvas view, and run /mask bg=auto.
    await mediaTab.click();
    await expect(canvasMedia).toBeVisible();
    await canvasMedia.getByRole("button", { name: "Attach to chat", exact: true }).click();
    await expect(composer).toHaveValue(/\[Image #\d+\]/);
    const token2 = (await composer.inputValue()).trim();
    await composer.fill(`/mask bg=auto ${token2}`);
    await composer.press("Enter");
    await expect.poll(() => radianceMaskForms.length).toBe(3);
    expect(radianceMaskForms[2]).toMatchObject({
      model: "u2netp",
      background: "auto",
      response_format: "b64_json",
    });
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(canvasMedia).toContainText("Subject mask");
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);

    radianceHasUpscale = false;
    radianceHasMask = false;
    errors.assertNone();
  });

  test("video upscalers: discovery, Settings separation, Video -> Upscale tab, and one-click chaining from Studio and Canvas", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);

    radianceRequests.length = 0;
    radianceVideoForms.length = 0;
    radianceHasVideo = true;
    radianceHasMiniMaxH3 = false;
    radianceHasMusic = false;
    radianceHasUpscale = false;
    radianceHasMask = false;
    radianceHasVideoUpscale = true;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
    if (await separateVideo.isChecked()) await separateVideo.uncheck();
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("flashvsr-plus")).toBeVisible();
    await expect(settings.getByText("Default video upscaler")).toBeVisible();
    const defaultVideoSelect = settings.locator(".media-settings-field", { hasText: "Default video model" }).locator("select");
    await expect(defaultVideoSelect.locator("option[value='flashvsr-plus']")).toHaveCount(0);
    await expect(defaultVideoSelect.locator("option[value='ltx-2.5']")).toHaveCount(1);
    const defaultVideoUpscalerSelect = settings.locator(".media-settings-field", { hasText: "Default video upscaler" }).locator("select");
    await expect(defaultVideoUpscalerSelect.locator("option[value='flashvsr-plus']")).toHaveCount(1);
    const saveButton = settings.getByRole("button", { name: "Save", exact: true });
    if (await saveButton.isEnabled()) {
      await saveButton.click();
      await expect(settings.getByRole("status")).toHaveText("Saved.");
    }
    await settings.getByRole("button", { name: "Close" }).click();

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();

    // Dual-capability flashvsr-plus appears in Image -> Upscale and stays out of Image -> Generate and Image -> Edit.
    const submodes = studio.getByRole("tablist", { name: "Generation mode" });
    await studio.getByRole("tablist", { name: "Media type" }).getByRole("tab", { name: "Image", exact: true }).click();
    await submodes.getByRole("tab", { name: "Generate", exact: true }).click();
    const imageModelSelect = studio.locator(".media-studio-model-row select").first();
    await expect(imageModelSelect.locator("option[value='flashvsr-plus']")).toHaveCount(0);
    await submodes.getByRole("tab", { name: "Edit", exact: true }).click();
    await expect(imageModelSelect.locator("option[value='flashvsr-plus']")).toHaveCount(0);
    await submodes.getByRole("tab", { name: "Upscale", exact: true }).click();
    await expect(imageModelSelect.locator("option[value='flashvsr-plus']")).toHaveCount(1);

    // Switch to Video modality and verify Upscale sub-mode tab appears.
    await studio.getByRole("tablist", { name: "Media type" }).getByRole("tab", { name: "Video", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Text to video", exact: true })).toBeVisible();
    await expect(submodes.getByRole("tab", { name: "Image to video", exact: true })).toBeVisible();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toBeVisible();

    // Ensure flashvsr-plus does NOT leak into Text to video model dropdown.
    const modelSelect = studio.locator(".media-studio-model-row select").first();
    await expect(modelSelect.locator("option[value='flashvsr-plus']")).toHaveCount(0);

    // Generate a video first via Text to video.
    await studio.locator(".media-studio-prompt").fill("mountain ridge timelapse");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expectOnStage(studio, "mountain ridge timelapse", 20_000);

    // One-click Upscale button in Studio switches to Video -> Upscale, promptless, preloaded, with capability pills.
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Upscale", exact: true }).click();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-prompt")).toHaveCount(0);
    await expect(studio.locator(".media-studio-dropzone.has-image")).toBeVisible();
    await expect(studio.locator(".media-studio-model-row")).toContainText("Max 64 frames");
    await expect(studio.locator(".media-studio-model-row")).toContainText("Max 1024px");
    await expect(studio.locator(".media-studio-model-row")).toContainText("Multiple of 128");

    // Verify one-click Upscale button also appears on the ready video in Canvas view.
    await mediaTab.click();
    const canvasMedia = canvas.locator(".media-canvas-view");
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await canvasMedia.getByRole("button", { name: "Upscale", exact: true }).click();
    await expect(studio).toBeVisible();
    await expect(submodes.getByRole("tab", { name: "Upscale", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-dropzone.has-image")).toBeVisible();

    // Select scale=2 and submit; verify multipart POST /v1/videos with input_reference + scale=2 and NO prompt.
    await studio.locator(".media-studio-param", { hasText: "Scale" }).locator("select").selectOption("2");
    await studio.locator(".media-studio-submit-row").getByRole("button", { name: "Upscale", exact: true }).click();
    await expect.poll(() => radianceVideoForms.length).toBe(1);
    expect(radianceVideoForms[0]).toMatchObject({
      model: "flashvsr-plus",
      scale: "2",
    });
    expect(radianceVideoForms[0]?.input_reference).toMatch(/^\[file:/);
    expect(radianceVideoForms[0]?.prompt).toBeUndefined();
    expect(radianceVideoForms[0]?.outscale).toBeUndefined();

    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(studio.locator(".media-studio-stage-card")).toContainText("Upscaled video");
    await expect(studio.locator(".media-studio-stage-card")).toContainText("2×");
    await expect(studio.locator(".media-studio-stage-card")).toContainText("2560x1408");
    await expect(studio.locator(".media-studio-stage-card video")).toBeVisible();

    // VideoDropzone rejects WebM files.
    await studio.locator(".media-studio-dropzone input[type='file']").setInputFiles({
      name: "clip.webm",
      mimeType: "video/webm",
      buffer: WEBM_BYTES,
    });
    await expect(studio.locator(".media-canvas-notice.error")).toContainText("MP4 or MOV");

    // Switching t2v -> upscale_video -> t2v clears stale size / scale / seed.
    await submodes.getByRole("tab", { name: "Text to video", exact: true }).click();
    const paramsToggle = studio.getByRole("button", { name: /Parameters/ });
    if ((await paramsToggle.getAttribute("aria-expanded")) !== "true") await paramsToggle.click();
    await studio.locator(".media-studio-param", { hasText: "Size" }).locator("select").selectOption("1280x704");
    await studio.locator(".media-studio-param", { hasText: "Seed" }).locator("input").fill("77");
    await submodes.getByRole("tab", { name: "Upscale", exact: true }).click();
    await expect(studio.locator(".media-studio-param", { hasText: "Target size" }).locator("input")).toHaveValue("");
    await expect(studio.locator(".media-studio-param", { hasText: "Scale" }).locator("select")).toHaveValue("");
    await expect(studio.locator(".media-studio-param", { hasText: "Seed" }).locator("input")).toHaveValue("");
    await studio.locator(".media-studio-param", { hasText: "Target size" }).locator("input").fill("1920x1080");
    await studio.locator(".media-studio-param", { hasText: "Scale" }).locator("select").selectOption("4");
    await studio.locator(".media-studio-param", { hasText: "Seed" }).locator("input").fill("99");
    await submodes.getByRole("tab", { name: "Text to video", exact: true }).click();
    if ((await paramsToggle.getAttribute("aria-expanded")) !== "true") await paramsToggle.click();
    await expect(studio.locator(".media-studio-param", { hasText: "Size" }).locator("select")).toHaveValue("");
    await expect(studio.locator(".media-studio-param", { hasText: "Seed" }).locator("input")).toHaveValue("");

    // A WebM generation shows no Upscale button in Studio or Canvas.
    radianceServeWebm = true;
    await studio.locator(".media-studio-prompt").fill("webm test clip");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expectOnStage(studio, "webm test clip", 20_000);
    await expect(studio.locator(".media-studio-stage-card")).toContainText("webm test clip");
    await expect(studio.locator(".media-studio-stage-card").getByRole("button", { name: "Upscale", exact: true })).toHaveCount(0);
    await mediaTab.click();
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(canvasMedia.getByRole("button", { name: "Upscale", exact: true })).toHaveCount(0);

    radianceServeWebm = false;
    radianceHasVideoUpscale = false;
    radianceHasVideo = false;
    errors.assertNone();
  });

  test("Radiance speech and music support voice library, hidden instructions, zero-shot cloning, and /speech", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);

    radianceRequests.length = 0;
    radianceHasMusic = true;
    radianceHasSpeech = true;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    const mingRow = settings.locator(".media-settings-models .media-settings-model-row", { hasText: "ming-3.0-tts" });
    await expect(mingRow.locator(".media-pill")).toContainText(["Speech", "Voice library", "Voice cloning"]);
    const musicRow = settings.locator(".media-settings-models .media-settings-model-row", { hasText: "minimax-music3" });
    await expect(musicRow.locator(".media-pill")).toContainText(["Music"]);

    const speechDefault = settings
      .locator(".media-settings-defaults-grid .media-settings-field")
      .filter({ hasText: "Default speech model" })
      .locator("select");
    await speechDefault.selectOption("ming-3.0-tts");
    const soundDefault = settings
      .locator(".media-settings-defaults-grid .media-settings-field")
      .filter({ hasText: "Default sound model" })
      .locator("select");
    await soundDefault.selectOption("minimax-music3");
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings.getByRole("status")).toHaveText("Saved.");
    await settings.getByRole("button", { name: "Close" }).click();
    await expect(settings).toBeHidden();

    const composer = page.locator(".composer:visible textarea");
    await expect(composer).toBeVisible();
    await composer.fill("/speech voice=narrator Hello from Mirador");
    await composer.press("Enter");
    await expect(composer).toHaveValue("");
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);
    await expect
      .poll(() => radianceRequests.filter((r) => r.path === "/v1/audio/speech").map((r) => r.body))
      .toEqual([
        {
          model: "ming-3.0-tts",
          input: "Hello from Mirador",
          response_format: "wav",
          voice: "narrator",
          stream_format: "audio",
        },
      ]);

    const canvasMedia = page.locator(".canvas-panel:visible .media-canvas-view");
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(canvasMedia.locator(".media-canvas-copy p")).toHaveText(["Hello from Mirador"]);

    const voiceListRequests = () => radianceRequests.filter((r) => r.path.startsWith("/v1/audio/voices")).length;
    const voiceListsBefore = voiceListRequests();
    await composer.fill("/speech");
    await composer.press("Enter");
    const studio = page.locator(".canvas-panel:visible .media-studio");
    await expect(studio).toBeVisible();

    const submodes = studio.getByRole("tablist", { name: "Generation mode" });
    await expect(submodes.getByRole("tab", { name: "Speech", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(submodes.getByRole("tab", { name: "Music", exact: true })).toBeVisible();

    // Library voices loaded for ming-3.0-tts.
    const voiceSelect = studio.getByLabel("Voice", { exact: true });
    await expect(voiceSelect.locator("option", { hasText: "narrator" })).toHaveCount(1);
    await expect(voiceSelect.locator("option", { hasText: "host" })).toHaveCount(1);

    expect(voiceListRequests() - voiceListsBefore).toBe(1);

    // Refresh lists the voices the server has now.
    radianceVoices = ["narrator", "host", "guest"];
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(voiceSelect.locator("option", { hasText: "guest" })).toHaveCount(1);
    radianceVoices = ["narrator", "host"];

    // Switching to fish-drama-3 hides Voice description.
    const modelSelect = studio.locator(".media-studio-model-row select");
    await modelSelect.selectOption("fish-drama-3");
    await expect(studio.getByRole("textbox", { name: /Voice description/ })).toHaveCount(0);

    // Switch back to ming-3.0-tts: Voice description returns, add zero-shot cloning ref + transcript.
    await modelSelect.selectOption("ming-3.0-tts");
    await expect(studio.getByRole("textbox", { name: /Voice description/ })).toBeVisible();
    await studio.getByRole("textbox", { name: "Text to speak" }).fill("Cloned line");
    await studio.getByRole("textbox", { name: /Voice description/ }).fill("warm storytelling tone");
    await voiceSelect.selectOption("host");

    const refWav = streamedWavTone();
    await studio.getByRole("button", { name: "Add reference voice", exact: true }).click();
    const refCard = studio.locator(".media-studio-voice-ref-card").first();
    await refCard.locator('input[type="file"]').setInputFiles({
      name: "sample.wav",
      mimeType: "audio/wav",
      buffer: refWav,
    });
    await expect(refCard.locator(".media-studio-drop-text")).toHaveText("sample.wav");
    await refCard.getByRole("textbox", { name: "Transcript" }).fill("Exact sample transcript");

    const beforeCount = radianceRequests.filter((r) => r.path === "/v1/audio/speech").length;
    await studio.getByRole("button", { name: "Speak", exact: true }).click();
    await expect
      .poll(() => radianceRequests.filter((r) => r.path === "/v1/audio/speech").length)
      .toBe(beforeCount + 1);
    const body = radianceRequests.filter((r) => r.path === "/v1/audio/speech").at(-1)!.body as Record<string, unknown>;
    expect(body).toEqual({
      model: "ming-3.0-tts",
      input: "Cloned line",
      instructions: "warm storytelling tone",
      response_format: "wav",
      voice: "host",
      references: [{ audio: `data:audio/wav;base64,${refWav.toString("base64")}`, text: "Exact sample transcript" }],
      stream_format: "audio",
    });
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(studio.locator(".media-studio-stage-card .media-canvas-details > p")).toHaveText(["warm storytelling tone", "Cloned line"]);

    await refCard.getByRole("button", { name: "Pick from gallery" }).click();
    const spokenClips = refCard.locator(".media-studio-picker-tile", { hasText: /Hello from Mirador|Cloned line/ });
    await expect(spokenClips).toHaveText(["Cloned line", "Hello from Mirador"]);
    await spokenClips.last().click();
    await expect(refCard.locator(".media-studio-drop-text")).toHaveText("Hello from Mirador");

    // Steps is hidden for discovered speech models.
    await studio.getByRole("button", { name: /Parameters/ }).click();
    await expect(studio.locator(".media-studio-params").getByLabel("Steps")).toHaveCount(0);

    // Switching ming-3.0-tts (with voice instructions, voice, and refs) -> fish-drama-3 clears stale state and succeeds.
    await modelSelect.selectOption("fish-drama-3");
    await expect(studio.getByRole("textbox", { name: /Voice description/ })).toHaveCount(0);
    await expect(studio.getByLabel("Voice", { exact: true })).toHaveCount(0);
    await studio.getByRole("textbox", { name: "Text to speak" }).fill("Drama line");
    const beforeDramaCount = radianceRequests.filter((r) => r.path === "/v1/audio/speech").length;
    await studio.getByRole("button", { name: "Speak", exact: true }).click();
    await expect
      .poll(() => radianceRequests.filter((r) => r.path === "/v1/audio/speech").length)
      .toBe(beforeDramaCount + 1);
    const dramaBody = radianceRequests.filter((r) => r.path === "/v1/audio/speech").at(-1)!.body as Record<string, unknown>;
    expect(dramaBody).toMatchObject({
      model: "fish-drama-3",
      input: "Drama line",
      response_format: "wav",
      stream_format: "audio",
    });
    expect("instructions" in dramaBody).toBe(false);
    expect("voice" in dramaBody).toBe(false);
    expect("num_inference_steps" in dramaBody).toBe(false);
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });

    // Switching Music (with description/lyrics/duration) <-> Speech clears stale inputs.
    await submodes.getByRole("tab", { name: "Music", exact: true }).click();
    const musicDesc = studio.locator(".media-studio-prompt").first();
    const musicLyrics = studio.getByRole("textbox", { name: "Lyrics" });
    await expect(musicDesc).toHaveValue("");
    await expect(musicLyrics).toHaveValue("");
    await musicDesc.fill("ambient electronic pad");
    await musicLyrics.fill("[verse]\nFloating lights");
    const musicDuration = studio.locator(".media-studio-params").getByLabel("Duration");
    await musicDuration.selectOption({ label: "Custom…" });
    const customDuration = studio.locator(".media-studio-param", { hasText: "Duration" }).locator("input[type=number]");
    await customDuration.pressSequentially("120");
    await expect(customDuration).toHaveValue("120");
    await customDuration.press("Backspace");
    await expect(customDuration).toHaveValue("12");
    await musicDuration.selectOption("30");

    await submodes.getByRole("tab", { name: "Speech", exact: true }).click();
    await expect(studio.getByRole("textbox", { name: "Text to speak" })).toHaveValue("");
    await expect(studio.getByRole("textbox", { name: /Voice description/ })).toHaveValue("");
    await expect(studio.locator(".media-studio-params").getByLabel("Duration")).toHaveValue("");

    await studio.getByRole("textbox", { name: "Text to speak" }).fill("Back to speech");
    await submodes.getByRole("tab", { name: "Music", exact: true }).click();
    await expect(studio.locator(".media-studio-prompt").first()).toHaveValue("");
    await expect(studio.getByRole("textbox", { name: "Lyrics" })).toHaveValue("");
    await expect(studio.locator(".media-studio-params").getByLabel("Duration")).toHaveValue("");

    radianceHasSpeech = false;
    radianceHasMusic = false;
    errors.assertNone();
  });

  test("3D shape generation: discovery, Settings default, Studio & Canvas Make 3D chaining, cutout -> /send -> /status polling, and /3d slash command", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    await signIn(page, host);
    await page.goto(conversationUrl);

    radianceRequests.length = 0;
    radianceMaskForms.length = 0;
    radianceShapeBodies.length = 0;
    radianceHasVideo = false;
    radianceHasMiniMaxH3 = false;
    radianceHasMusic = false;
    radianceHasSpeech = false;
    radianceHasUpscale = false;
    radianceHasVideoUpscale = false;
    radianceHasMask = true;
    radianceHasShape = true;

    const settings = await openSettings(page, "Media");
    await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
    await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
    const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
    if (await separateVideo.isChecked()) await separateVideo.uncheck();
    await settings.getByRole("button", { name: "Test & discover models" }).click();
    await expect(settings.locator(".media-settings-models").getByText("hunyuan3d-2", { exact: true })).toBeVisible();
    await expect(settings.locator(".media-settings-models").getByText("hunyuan3d-2-lite", { exact: true })).toBeVisible();
    await expect(settings.getByText("Default 3D model")).toBeVisible();
    const saveButton = settings.getByRole("button", { name: "Save", exact: true });
    if (await saveButton.isEnabled()) {
      await saveButton.click();
      await expect(settings.getByRole("status")).toHaveText("Saved.");
    }
    await settings.getByRole("button", { name: "Close" }).click();

    const canvas = page.locator(".canvas-panel:visible");
    const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
    const studio = canvas.locator(".media-studio");
    if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
    await expect(studio).toBeVisible();
    await studio.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();

    // 3D top-level modality tab appears.
    const modalities = studio.getByRole("tablist", { name: "Media type" });
    await expect(modalities.getByRole("tab", { name: "3D", exact: true })).toBeVisible();

    // Generate a base image first, then click Make 3D in Studio.
    await modalities.getByRole("tab", { name: "Image", exact: true }).click();
    await studio.getByRole("tablist", { name: "Generation mode" }).getByRole("tab", { name: "Generate", exact: true }).click();
    await studio.locator(".media-studio-prompt").fill("ceramic vase");
    await studio.getByRole("button", { name: "Generate", exact: true }).click();
    await expectOnStage(studio, "ceramic vase", 20_000);

    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Make 3D", exact: true }).click();
    await expect(modalities.getByRole("tab", { name: "3D", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-prompt")).toHaveCount(0);
    await expect(studio.locator(".media-studio-dropzone.has-image")).toBeVisible();

    // Verify switching shape models resets incompatible format, resolution, and steps cleanly.
    const modelSelect = studio.locator(".media-studio-model-row select").first();
    const formatSelect = studio.getByLabel("Format");
    const resolutionInput = studio.getByLabel("Resolution");
    const stepsInput = studio.getByLabel("Steps");
    await modelSelect.selectOption("hunyuan3d-2");
    await formatSelect.selectOption("obj");
    await resolutionInput.pressSequentially("256");
    await expect(resolutionInput).toHaveValue("256");
    await stepsInput.pressSequentially("15");
    await expect(stepsInput).toHaveValue("15");
    await stepsInput.fill("30");
    await modelSelect.selectOption("hunyuan3d-2-lite");
    await expect(formatSelect).toHaveValue("stl");
    await expect(formatSelect.locator("option")).toHaveCount(1);
    await expect(resolutionInput).toHaveValue("");
    await expect(stepsInput).toHaveValue("");
    await modelSelect.selectOption("hunyuan3d-2");
    await formatSelect.selectOption("glb");

    // Enable Cut out subject first and submit -> calls /v1/images/mask then root /send and /status/:uid.
    await studio.getByRole("checkbox", { name: "Cut out subject first" }).check();
    await studio.getByRole("button", { name: "Generate 3D", exact: true }).click();
    await expect.poll(() => radianceMaskForms.length).toBe(1);
    await expect.poll(() => radianceShapeBodies.length).toBe(1);
    expect(radianceShapeBodies[0]).toMatchObject({
      model: "hunyuan3d-2",
      type: "glb",
      volume_decoding: "hierarchical",
    });
    expect(radianceRequests.some((r) => r.path === "/send")).toBe(true);
    expect(radianceRequests.some((r) => r.path === "/v1/send")).toBe(false);
    await expect.poll(() => radianceRequests.some((r) => r.path === "/status/shape_1")).toBe(true);
    expect(radianceRequests.some((r) => r.path.includes("?model="))).toBe(false);

    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-kind", "shape");
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(studio.locator(".media-studio-stage-card .media-3d-viewer, .media-studio-stage-card .media-3d-fallback")).toBeVisible();
    // Attach to chat is hidden for 3D shapes; Download and Save remain.
    await expect(studio.locator(".media-studio-stage-card").getByRole("button", { name: "Attach to chat" })).toHaveCount(0);
    await expect(studio.locator(".media-studio-stage-card").getByRole("link", { name: "Download" })).toBeVisible();
    // 3D filter pill shows the shape in the gallery.
    const galleryFilters = studio.locator(".media-studio-filters");
    await galleryFilters.getByRole("button", { name: "3D", exact: true }).click();
    await expect(studio.locator(".media-studio-grid .media-studio-tile")).toHaveCount(1);

    // Run /3d format=obj cutout=true with an attached image without starting an agent turn.
    await galleryFilters.getByRole("button", { name: "Images", exact: true }).click();
    await studio.locator(".media-studio-grid .media-studio-tile").first().click();
    await expect(studio.locator(".media-studio-stage-card")).toHaveAttribute("data-media-kind", "image");
    const composer = page.locator(".composer:visible textarea");
    await studio.locator(".media-studio-stage-card").getByRole("button", { name: "Attach to chat", exact: true }).click();
    await expect(composer).toHaveValue(/\[Image #\d+\]/);
    const token1 = (await composer.inputValue()).trim();
    await composer.fill(`/3d format=obj cutout=true ${token1}`);
    await composer.press("Enter");
    await expect.poll(() => radianceShapeBodies.length).toBe(2);
    expect(radianceShapeBodies[1]).toMatchObject({
      model: "hunyuan3d-2",
      type: "obj",
    });
    expect(radianceMaskForms.length).toBe(2);
    await expect(page.locator(".timeline:visible .message.user")).toHaveCount(0);
    const canvasMedia = canvas.locator(".media-canvas-view");
    await expect(canvasMedia).toHaveAttribute("data-media-kind", "shape");
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await expect(canvasMedia.locator(".media-canvas-prompt")).toHaveText("Uploaded image");
    const hungarianContext = await page.context().browser()!.newContext({ locale: "hu-HU" });
    const hungarianPage = await hungarianContext.newPage();
    await hungarianPage.goto(host.authUrl);
    await hungarianPage.goto(conversationUrl);
    await expect(hungarianPage.locator(".canvas-panel:visible .media-canvas-prompt")).toHaveText("Feltöltött kép");
    await hungarianContext.close();

    // The viewer fills the stage at any split, and gives its WebGL context back while its conversation is hidden.
    const viewer = canvasMedia.locator(".media-3d-viewer");
    await expect(viewer.locator("canvas")).toBeVisible();
    const viewerFillsStage = async () => {
      const [view, stage] = [(await viewer.boundingBox())!, (await canvasMedia.locator(".media-canvas-stage").boundingBox())!];
      return Math.abs(stage.height - 26 - view.height);
    };
    await expect.poll(viewerFillsStage).toBeLessThan(3);
    const shapeSplitter = canvasMedia.getByRole("separator", { name: "Resize media and details" });
    const heightBefore = (await viewer.boundingBox())!.height;
    const splitterAt = (await shapeSplitter.boundingBox())!;
    await page.mouse.move(splitterAt.x + splitterAt.width / 2, splitterAt.y + splitterAt.height / 2);
    await page.mouse.down();
    await page.mouse.move(splitterAt.x + splitterAt.width / 2, splitterAt.y - 200, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await viewer.boundingBox())!.height).toBeLessThan(heightBefore - 150);
    await expect.poll(viewerFillsStage).toBeLessThan(3);
    await shapeSplitter.dblclick();
    await startConversation(page);
    await expect(page.locator(".media-3d-viewer")).not.toHaveCount(0);
    await expect(page.locator(".media-3d-viewer canvas")).toHaveCount(0);
    await page.goto(conversationUrl);
    await expect(viewer.locator("canvas")).toBeVisible();

    // Also verify one-click Make 3D chaining directly from .media-canvas-view on a ready image.
    await composer.fill("/image porcelain teacup");
    await composer.press("Enter");
    await expect(canvasMedia).toHaveAttribute("data-media-kind", "image");
    await expect(canvasMedia).toHaveAttribute("data-media-state", "ready", { timeout: 20_000 });
    await canvasMedia.getByRole("button", { name: "Make 3D", exact: true }).click();
    await expect(studio).toBeVisible();
    await expect(modalities.getByRole("tab", { name: "3D", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(studio.locator(".media-studio-dropzone.has-image")).toBeVisible();

    radianceHasShape = false;
    radianceHasMask = false;
    errors.assertNone();
  });

  test("LTX-only fallback, speech-only Audio tab, bare custom speech model, and Gemini switch hiding saved defaults", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchErrors(page);
    try {
      radianceHasImage = true;
      radianceHasVideo = true;
      radianceHasMiniMaxH3 = false;
      radianceHasMusic = false;
      radianceHasSpeech = false;
      radianceBareSpeechOnly = false;
      radianceHasUpscale = false;
      radianceHasVideoUpscale = false;
      radianceHasMask = false;
      radianceHasShape = false;

      await signIn(page, host);
      await page.goto(conversationUrl);

      // Save Radiance-only defaults on OpenAI, then confirm switching to Google Gemini API hides those pickers.
      const settings = await openSettings(page, "Media");
      await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
      await settings.locator("#media-primary-url").fill(serverOrigin(radianceServer));
      const separateVideo = settings.getByRole("checkbox", { name: /Use a separate server for video/ });
      if (await separateVideo.isChecked()) await separateVideo.uncheck();

      const defaultsGrid = settings.locator(".media-settings-defaults-grid");
      const radianceOnlyDefaults = [
        { label: "Default image upscaler", value: "custom-upscaler" },
        { label: "Default subject mask model", value: "custom-mask" },
        { label: "Default video upscaler", value: "custom-video-upscaler" },
      ];
      for (const item of radianceOnlyDefaults) {
        const field = defaultsGrid.locator(".media-settings-field").filter({ hasText: item.label });
        await field.locator("select").selectOption("__custom__");
        await field.locator("input[type='text']").fill(item.value);
      }
      await settings.getByRole("button", { name: "Save", exact: true }).click();
      await expect(settings.getByRole("status")).toHaveText("Saved.");

      await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /Google Gemini API/ }).click();
      for (const item of radianceOnlyDefaults) {
        await expect(defaultsGrid.getByText(item.label, { exact: true })).toHaveCount(0);
      }

      await settings.getByRole("radiogroup", { name: "Provider", exact: true }).getByRole("radio", { name: /OpenAI-compatible/ }).click();
      for (const item of radianceOnlyDefaults) {
        const field = defaultsGrid.locator(".media-settings-field").filter({ hasText: item.label });
        await expect(field).toBeVisible();
        await field.locator("select").selectOption("");
      }
      // Clear audio defaults saved by earlier serial tests so the speech-only server test starts clean.
      for (const label of ["Default sound model", "Default speech model"]) {
        await defaultsGrid.locator(".media-settings-field").filter({ hasText: label }).locator("select").selectOption("");
      }
      await settings.getByRole("button", { name: "Test & discover models" }).click();
      await expect(settings.locator(".media-settings-models").getByText("ltx-2.5", { exact: true })).toBeVisible();
      await settings.getByRole("button", { name: "Save", exact: true }).click();
      await expect(settings.getByRole("status")).toHaveText("Saved.");
      await settings.getByRole("button", { name: "Close" }).click();

      const canvas = page.locator(".canvas-panel:visible");
      const mediaTab = canvas.getByRole("button", { name: "Media Studio", exact: true });
      const studio = canvas.locator(".media-studio");
      if (!(await studio.isVisible().catch(() => false))) await mediaTab.click();
      await expect(studio).toBeVisible();
      await studio.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();

      const modalities = studio.getByRole("tablist", { name: "Media type" });
      const submodes = studio.getByRole("tablist", { name: "Generation mode" });
      await modalities.getByRole("tab", { name: "Image", exact: true }).click();
      await submodes.getByRole("tab", { name: "Generate", exact: true }).click();
      await studio.locator(".media-studio-prompt").fill("ltx fallback source");
      await studio.getByRole("button", { name: "Generate", exact: true }).click();
      const stage = studio.locator(".media-studio-stage-card");
      await expectOnStage(studio, "ltx fallback source", 20_000);

      // Drop Qwen-Image so server is LTX-only; refreshing while on Generate must redirect to Video -> Text to video.
      radianceHasImage = false;
      await studio.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
      await expect(modalities.getByRole("tab", { name: "Video", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(submodes.getByRole("tab", { name: "Text to video", exact: true })).toHaveAttribute("aria-selected", "true");

      // Reusing settings on an old generated image lands on Video -> Text to video and keeps the prompt.
      await studio.locator(".media-studio-tile[title='ltx fallback source']").first().click();
      await stage.getByRole("button", { name: "Reuse settings", exact: true }).click();
      await expect(modalities.getByRole("tab", { name: "Video", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(submodes.getByRole("tab", { name: "Text to video", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(studio.locator(".media-studio-prompt")).toHaveValue("ltx fallback source");

      // Manually clicking Image -> Generate stays put and shows the undiscovered image model hint.
      await modalities.getByRole("tab", { name: "Image", exact: true }).click();
      await submodes.getByRole("tab", { name: "Generate", exact: true }).click();
      await expect(modalities.getByRole("tab", { name: "Image", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(submodes.getByRole("tab", { name: "Generate", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(studio.locator(".media-studio-video-hint")).toContainText("No image model is discovered yet.");

      // Speech-only OpenAI server listing a bare speech model without capabilities.
      radianceBareSpeechOnly = true;
      await studio.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(studio.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();

      // Clicking Audio lands directly on Speech (not Music).
      await modalities.getByRole("tab", { name: "Audio", exact: true }).click();
      await expect(submodes.getByRole("tab", { name: "Speech", exact: true })).toHaveAttribute("aria-selected", "true");

      // Before Custom…, the listed bare speech model lacks capabilities so Voice/refs/Steps stay hidden.
      await expect(studio.getByLabel("Voice", { exact: true })).toHaveCount(0);
      await expect(studio.getByRole("button", { name: "Add reference voice", exact: true })).toHaveCount(0);
      const paramsToggle = studio.getByRole("button", { name: /Parameters/ });
      if ((await paramsToggle.getAttribute("aria-expanded")) !== "true") await paramsToggle.click();
      await expect(studio.locator(".media-studio-params").getByLabel("Steps")).toHaveCount(0);

      // Picking Custom… and typing the bare listed model ID shows Voice, Add reference voice, and Steps.
      await studio.locator(".media-studio-model-row select").first().selectOption("__custom__");
      await studio.locator(".media-studio-custom-input").fill("ming-3.0-tts-bare");
      await expect(studio.getByLabel("Voice", { exact: true })).toBeVisible();
      await expect(studio.getByRole("button", { name: "Add reference voice", exact: true })).toBeVisible();
      await expect(studio.locator(".media-studio-params").getByLabel("Steps")).toBeVisible();

      errors.assertNone();
    } finally {
      radianceHasImage = true;
      radianceHasVideo = false;
      radianceHasMiniMaxH3 = false;
      radianceHasMusic = false;
      radianceHasSpeech = false;
      radianceBareSpeechOnly = false;
      radianceHasUpscale = false;
      radianceHasVideoUpscale = false;
      radianceHasMask = false;
      radianceHasShape = false;
    }
  });

  test("a default model typed in by its ID shows as itself once discovery lists it, but not while it's being typed", async ({ page }) => {
    const errors = watchErrors(page);
    radianceHasUpscale = false;
    try {
      await signIn(page, host);
      const settings = await openSettings(page, "Media");
      const discover = async (model: string) => {
        await settings.getByRole("button", { name: "Test & discover models" }).click();
        await expect(settings.locator(".media-settings-models").getByText(model, { exact: true })).toBeVisible();
      };
      await discover("qwen-image-2.1");
      const defaultOf = (label: string) => settings.locator(".media-settings-defaults-grid .media-settings-field").filter({ hasText: label });

      const imageDefault = defaultOf("Default image model");
      const savedDefault = await imageDefault.locator("select").inputValue();
      await imageDefault.locator("select").selectOption("qwen-image-2.1");
      await imageDefault.locator("select").selectOption("__custom__");
      await expect(imageDefault.locator("input")).toHaveValue("");
      await imageDefault.locator("input").pressSequentially("qwen-image-2.1-turbo");
      await expect(imageDefault.locator("input")).toHaveValue("qwen-image-2.1-turbo");
      await settings.getByRole("button", { name: "Reset", exact: true }).click();
      await expect(imageDefault.locator("select")).toHaveValue(savedDefault);
      await expect(imageDefault.locator("input")).toHaveCount(0);

      const upscalerDefault = defaultOf("Default image upscaler");
      await upscalerDefault.locator("select").selectOption("__custom__");
      await upscalerDefault.locator("input").fill("kandinsky-imagesr");
      radianceHasUpscale = true;
      await discover("kandinsky-imagesr");
      await expect(upscalerDefault.locator("select")).toHaveValue("kandinsky-imagesr");
      await expect(upscalerDefault.locator("input")).toHaveCount(0);
      errors.assertNone();
    } finally {
      radianceHasUpscale = false;
    }
  });
});
