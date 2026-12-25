import { afterEach, describe, expect, test } from "bun:test";
import {
  assertNotMiradorPort,
  assertSafeGeminiOperationName,
  cancelGeminiVideoJob,
  cancelOpenAIVideoJob,
  createGeminiVideo,
  createOpenAIVideo,
  detectAudioFormat,
  detectImageFormat,
  detectShapeFormat,
  detectVideoFormat,
  discoverGeminiModels,
  discoverOpenAIModels,
  downloadGeminiVideo,
  downloadOpenAIVideo,
  editOpenAIImage,
  generateGeminiImage,
  generateOpenAIAudio,
  generateOpenAIImage,
  generateOpenAIShape,
  getGeminiVideoJob,
  getOpenAIShapeStatus,
  getOpenAIVideoJob,
  inferAspectRatioFromSize,
  listOpenAIAudioVoices,
  maskOpenAIImage,
  MAX_MEDIA_IMAGE_BYTES,
  MediaFatalError,
  parseOpenAIShapeStatus,
  safeFetchDownload,
  sendOpenAIShape,
  upscaleOpenAIImage,
  upscaleOpenAIVideo,
  wavLayout,
  withWavLengths,
} from "../host/media-gen-client.ts";
import { mediaProviderRootUrl, type MediaProviderEndpoint } from "../shared/media-gen.ts";

// Minimal valid magic-byte payloads.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3b]);
const MP4_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
const MOV_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00, 0x71, 0x74, 0x20, 0x20]);
const WEBM_BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** A 16-bit mono WAV as Radiance streams it: both size fields 0xFFFFFFFF, since the length is not known yet. */
function streamedWav(sampleRate: number, sampleCount: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + sampleCount * 2);
  const view = new DataView(bytes.buffer);
  const writeAscii = (at: number, text: string) => [...text].forEach((ch, i) => view.setUint8(at + i, ch.charCodeAt(0)));
  writeAscii(0, "RIFF");
  view.setUint32(4, 0xffffffff, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, 0xffffffff, true);
  return bytes;
}

const activeServers: ReturnType<typeof Bun.serve>[] = [];
const serve = (handler: (req: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  activeServers.push(server);
  return server;
};

afterEach(() => {
  while (activeServers.length > 0) {
    activeServers.pop()!.stop(true);
  }
});

describe("media-gen-client security & validation", () => {
  test("assertNotMiradorPort blocks loopback Mirador ports and allows others", () => {
    expect(() => assertNotMiradorPort("http://127.0.0.1:4600/v1/models", [4600, 4601])).toThrow(/own port/);
    expect(() => assertNotMiradorPort("http://localhost:4601/v1/models", [4600, 4601])).toThrow(/own port/);
    expect(() => assertNotMiradorPort("http://[::1]:4600/v1/models", [4600, 4601])).toThrow(/own port/);
    expect(() => assertNotMiradorPort("http://0.0.0.0:4600/v1/models", [4600, 4601])).toThrow(/own port/);
    expect(() => assertNotMiradorPort("http://127.0.0.1:8080/v1/models", [4600, 4601])).not.toThrow();
    expect(() => assertNotMiradorPort("http://192.168.1.50:4600/v1/models", [4600, 4601])).not.toThrow();
    expect(() => assertNotMiradorPort("http://100.64.0.10:8080/v1/models", [4600, 4601])).not.toThrow();
    expect(() => assertNotMiradorPort("file:///etc/passwd", [4600])).toThrow(/Invalid media server URL/);
  });

  test("detectImageFormat accepts PNG/JPEG/WebP/GIF and rejects SVG/HTML/unknown", () => {
    expect(detectImageFormat(PNG_BYTES)).toEqual({ mimeType: "image/png", ext: "png" });
    expect(detectImageFormat(JPEG_BYTES)).toEqual({ mimeType: "image/jpeg", ext: "jpg" });
    expect(detectImageFormat(WEBP_BYTES)).toEqual({ mimeType: "image/webp", ext: "webp" });
    expect(detectImageFormat(GIF_BYTES)).toEqual({ mimeType: "image/gif", ext: "gif" });
    expect(detectImageFormat(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(detectImageFormat(new TextEncoder().encode("<!doctype html><html></html>"))).toBeNull();
    expect(detectImageFormat(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });

  test("detectVideoFormat accepts MP4/MOV/WebM and rejects HEIC/AVIF/M4A/HTML/text/unknown", () => {
    const ftyp = (brand: string) =>
      new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, ...brand.split("").map((c) => c.charCodeAt(0)), 0x00, 0x00, 0x00, 0x00]);
    expect(detectVideoFormat(MP4_BYTES)).toEqual({ mimeType: "video/mp4", ext: "mp4" });
    expect(detectVideoFormat(ftyp("avc1"))).toEqual({ mimeType: "video/mp4", ext: "mp4" });
    expect(detectVideoFormat(ftyp("M4V "))).toEqual({ mimeType: "video/mp4", ext: "mp4" });
    expect(detectVideoFormat(ftyp("3gp4"))).toEqual({ mimeType: "video/mp4", ext: "mp4" });
    expect(detectVideoFormat(MOV_BYTES)).toEqual({ mimeType: "video/quicktime", ext: "mov" });
    expect(detectVideoFormat(WEBM_BYTES)).toEqual({ mimeType: "video/webm", ext: "webm" });
    expect(detectVideoFormat(ftyp("heic"))).toBeNull();
    expect(detectVideoFormat(ftyp("mif1"))).toBeNull();
    expect(detectVideoFormat(ftyp("avif"))).toBeNull();
    expect(detectVideoFormat(ftyp("M4A "))).toBeNull();
    expect(detectVideoFormat(new TextEncoder().encode("<!doctype html><html></html>"))).toBeNull();
    expect(detectVideoFormat(PNG_BYTES)).toBeNull();
    expect(detectVideoFormat(new Uint8Array([0, 1, 2]))).toBeNull();
  });

  test("detectAudioFormat accepts WAV/FLAC/Ogg/MP3 and rejects WebP/HTML/unknown", () => {
    expect(detectAudioFormat(streamedWav(8000, 4))).toEqual({ mimeType: "audio/wav", ext: "wav" });
    expect(detectAudioFormat(new TextEncoder().encode("fLaC\0\0\0\x22"))).toEqual({ mimeType: "audio/flac", ext: "flac" });
    expect(detectAudioFormat(new TextEncoder().encode("OggS\0\x02"))).toEqual({ mimeType: "audio/ogg", ext: "ogg" });
    expect(detectAudioFormat(new TextEncoder().encode("ID3\x04\0"))).toEqual({ mimeType: "audio/mpeg", ext: "mp3" });
    expect(detectAudioFormat(new Uint8Array([0xff, 0xfb, 0x90, 0x64]))).toEqual({ mimeType: "audio/mpeg", ext: "mp3" });
    expect(detectAudioFormat(WEBP_BYTES)).toBeNull();
    expect(detectAudioFormat(new TextEncoder().encode("<!doctype html><html></html>"))).toBeNull();
    expect(detectAudioFormat(new Uint8Array([0, 1, 2]))).toBeNull();
  });

  test("withWavLengths writes the real sizes into a streamed WAV header and leaves other bytes alone", () => {
    const streamed = streamedWav(8000, 10);
    expect(wavLayout(streamed)).toEqual({ dataOffset: 44, byteRate: 16000 });
    expect(wavLayout(streamed.subarray(0, 30))).toBeNull();
    expect(wavLayout(WEBP_BYTES)).toBeNull();

    const fixed = withWavLengths(streamed);
    const view = new DataView(fixed.buffer);
    expect(view.getUint32(4, true)).toBe(fixed.byteLength - 8);
    expect(view.getUint32(40, true)).toBe(20);
    expect(new DataView(streamed.buffer).getUint32(4, true)).toBe(0xffffffff);
    expect(withWavLengths(new Uint8Array(MP4_BYTES))).toEqual(new Uint8Array(MP4_BYTES));
  });

  test("safeFetchDownload strips auth headers on cross-origin redirect and blocks private cross-origin by default", async () => {
    let seenAuthOnCdn: string | null = "unset";
    const cdn = serve((req) => {
      seenAuthOnCdn = req.headers.get("authorization") ?? req.headers.get("x-goog-api-key");
      return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
    });

    const seenOrigin = { auth: null as string | null };
    const origin = serve((req) => {
      seenOrigin.auth = req.headers.get("x-goog-api-key");
      return new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${cdn.port}/video.mp4` } });
    });

    // Without allowCrossOriginLoopback, cross-origin loopback redirect is blocked.
    await expect(
      safeFetchDownload(`http://127.0.0.1:${origin.port}/start`, {
        authHeaders: { "x-goog-api-key": "secret-key" },
        endpointOrigin: `http://127.0.0.1:${origin.port}`,
        maxBytes: 1024,
      }),
    ).rejects.toThrow(/unsafe cross-origin/i);
    expect(seenOrigin.auth).toBe("secret-key");

    // With allowCrossOriginLoopback (test mode), redirect succeeds and auth header is stripped!
    const result = await safeFetchDownload(`http://127.0.0.1:${origin.port}/start`, {
      authHeaders: { "x-goog-api-key": "secret-key" },
      endpointOrigin: `http://127.0.0.1:${origin.port}`,
      maxBytes: 1024,
      allowCrossOriginLoopback: true,
    });
    expect(result.bytes).toEqual(MP4_BYTES);
    expect(seenAuthOnCdn).toBeNull();
  });

  test("safeFetchDownload enforces maxBytes cap and rejects too many redirects", async () => {
    const server = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/big") return new Response(new Uint8Array(2048));
      if (url.pathname === "/loop") return new Response(null, { status: 302, headers: { Location: "/loop" } });
      return new Response("ok");
    });

    await expect(
      safeFetchDownload(`http://127.0.0.1:${server.port}/big`, {
        authHeaders: {},
        endpointOrigin: `http://127.0.0.1:${server.port}`,
        maxBytes: 100,
      }),
    ).rejects.toThrow(/maximum allowed size/i);

    await expect(
      safeFetchDownload(`http://127.0.0.1:${server.port}/loop`, {
        authHeaders: {},
        endpointOrigin: `http://127.0.0.1:${server.port}`,
        maxBytes: 100,
      }),
    ).rejects.toThrow(/redirect/i);
  });

  test("a download announced as too large is closed, not left open", async () => {
    let closed = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new ReadableStream({ cancel: () => void (closed = true) }), { headers: { "Content-Length": "2048" } })) as unknown as typeof fetch;
    try {
      await expect(
        safeFetchDownload("http://127.0.0.1:9/big", { authHeaders: {}, endpointOrigin: "http://127.0.0.1:9", maxBytes: 100 }),
      ).rejects.toThrow(/maximum allowed size/i);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(closed).toBe(true);
  });

  test("an event stream is read right however its chunks are cut", async () => {
    const partial = `event: image_generation.partial_image\r\ndata: ${JSON.stringify({ b64_json: b64(PNG_BYTES), partial_image_index: 1 })}\r\n\r\n`;
    const completed = `event: image_generation.completed\ndata: ${JSON.stringify({ b64_json: b64(PNG_BYTES), seed: 7 })}\n\n`;
    const letters = [...new TextEncoder().encode(partial + completed)];
    const server = serve(() =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = letters.shift();
            if (next === undefined) return controller.close();
            controller.enqueue(new Uint8Array([next]));
            await Bun.sleep(0);
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    const partials: number[] = [];
    const image = await generateOpenAIImage(
      { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      { model: "m", prompt: "p" },
      { onPartial: (_url, index) => void partials.push(index) },
    );
    expect(partials).toEqual([1]);
    expect(image.seed).toBe(7);
    expect(image.bytes).toEqual(PNG_BYTES);
  });

  test("assertSafeGeminiOperationName rejects traversal and injection", () => {
    expect(assertSafeGeminiOperationName("models/veo-2/operations/abc-123.xyz")).toBe("models/veo-2/operations/abc-123.xyz");
    expect(assertSafeGeminiOperationName("operations/abc_123")).toBe("operations/abc_123");
    expect(() => assertSafeGeminiOperationName("operations/../secret")).toThrow();
    expect(() => assertSafeGeminiOperationName("https://evil.test/operations/1")).toThrow();
    expect(() => assertSafeGeminiOperationName("operations/abc?key=x")).toThrow();
  });

  test("inferAspectRatioFromSize maps common resolutions", () => {
    expect(inferAspectRatioFromSize("1024x1024")).toBe("1:1");
    expect(inferAspectRatioFromSize("1344x768")).toBe("16:9");
    expect(inferAspectRatioFromSize("768x1344")).toBe("9:16");
    expect(inferAspectRatioFromSize("1216x832")).toBe("3:2");
    expect(inferAspectRatioFromSize("invalid")).toBeUndefined();
  });
});

describe("OpenAI / Radiance provider", () => {
  test("discoverOpenAIModels parses Radiance capabilities and ignores chat models", async () => {
    const seen = { authHeader: null as string | null };
    const server = serve((req) => {
      seen.authHeader = req.headers.get("authorization");
      return Response.json({
        object: "list",
        data: [
          { id: "llama-3-chat", capabilities: { chat: true } },
          {
            id: "qwen-image-2.1",
            display_name: "Qwen Image 2.1",
            owned_by: "radiance",
            capabilities: {
              image_generation: true,
              image_edit: true,
              image_edit_mask: true,
              image_transparent: false,
              image_max_batch: 4,
              image_max_ref_images: 3,
              image_size_multiple: 16,
              image_default_size: "1024x1024",
              image_default_steps: 20,
              image_max_steps: 50,
              image_fixed_steps: 0,
              image_negative_prompt: true,
              image_default_guidance: 4.0,
              image_recommended_steps: [16, 28],
              image_recommended_guidance: [3.0, 5.0],
            },
          },
          {
            id: "ltx-2.5",
            owned_by: "radiance",
            capabilities: {
              video_generation: true,
              video_default_size: "1280x720",
              video_min_frames: 25,
              video_max_frames: 241,
              video_frame_step: 8,
              video_fps_num: 24,
              video_fps_den: 1,
              video_image_cond: true,
              video_keyframes: true,
              video_max_ref_images: 2,
              video_guide_audio: false,
              video_default_steps: 20,
              video_max_steps: 40,
              video_latent_upscale_max: 2,
              video_recommended_steps: [12, 24],
              video_recommended_guidance: [2.5, 4.5],
            },
          },
        ],
      });
    });

    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "rad-key" };
    const models = await discoverOpenAIModels(endpoint, "shared");
    expect(seen.authHeader).toBe("Bearer rad-key");
    expect(models).toHaveLength(2);
    expect(models[0]!.id).toBe("qwen-image-2.1");
    expect(models[0]!.kinds).toEqual(["image"]);
    expect(models[0]!.label).toBe("Qwen Image 2.1");
    expect(models[0]!.capabilities.imageEdit).toBe(true);
    expect(models[0]!.capabilities.imageEditMask).toBe(true);
    expect(models[0]!.capabilities.imageRecommendedSteps).toEqual([16, 28]);
    expect(models[1]!.id).toBe("ltx-2.5");
    expect(models[1]!.kinds).toEqual(["video"]);
    expect(models[1]!.capabilities.videoKeyframes).toBe(true);
    expect(models[1]!.capabilities.videoFpsNum).toBe(24);
  });

  test("discoverOpenAIModels falls back to name patterns and full fallback when no capabilities present", async () => {
    const patternServer = serve(() =>
      Response.json({
        data: [{ id: "gpt-image-1" }, { id: "sora-2" }, { id: "text-embedding-3-large" }],
      }),
    );
    const patternModels = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${patternServer.port}`, apiKey: "" }, "shared");
    expect(patternModels.map((m) => [m.id, m.kinds])).toEqual([
      ["gpt-image-1", ["image"]],
      ["sora-2", ["video"]],
    ]);

    const customServer = serve(() => Response.json({ data: [{ id: "my-custom-gen" }] }));
    const customModels = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${customServer.port}`, apiKey: "" }, "shared");
    expect(customModels).toHaveLength(1);
    expect(customModels[0]!.kinds).toEqual(["image", "video"]);
  });

  test("discoverOpenAIModels refuses to echo raw HTML errors", async () => {
    const server = serve(() => new Response("<html><body>SECRET INTERNAL TRACE</body></html>", { status: 502, headers: { "Content-Type": "text/html" } }));
    await expect(discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" }, "shared")).rejects.toThrow(/HTTP 502/);
    try {
      await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" }, "shared");
    } catch (error) {
      expect((error as Error).message).not.toContain("SECRET INTERNAL TRACE");
    }
  });

  test("generateOpenAIImage handles SSE partial previews and completion", async () => {
    const server = serve(async (req) => {
      const body = (await req.json()) as Record<string, unknown>;
      expect(body.stream).toBe(true);
      expect(body.partial_images).toBe(3);

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`event: image_generation.partial_image\ndata: ${JSON.stringify({ b64_json: b64(JPEG_BYTES), partial_image_index: 0 })}\n\n`));
          controller.enqueue(encoder.encode(`event: image_generation.completed\ndata: ${JSON.stringify({ b64_json: b64(PNG_BYTES), revised_prompt: "sharp cabin", seed: 77 })}\n\n`));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    });

    const partials: Array<[string, number]> = [];
    const result = await generateOpenAIImage(
      { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      { model: "qwen-image-2.1", prompt: "cabin", size: "1024x1024", steps: 10 },
      { onPartial: (url, index) => partials.push([url, index]) },
    );

    expect(partials).toHaveLength(1);
    expect(partials[0]![1]).toBe(0);
    expect(partials[0]![0]).toStartWith("data:image/jpeg;base64,");
    expect(result.mimeType).toBe("image/png");
    expect(result.ext).toBe("png");
    expect(result.revisedPrompt).toBe("sharp cabin");
    expect(result.seed).toBe(77);
  });

  test("generateOpenAIImage retries once without streaming on HTTP 400", async () => {
    const calls: Record<string, unknown>[] = [];
    const server = serve(async (req) => {
      const body = (await req.json()) as Record<string, unknown>;
      calls.push(body);
      if (body.stream) return Response.json({ error: { message: "stream not supported" } }, { status: 400 });
      return Response.json({ data: [{ b64_json: b64(WEBP_BYTES) }] });
    });

    const result = await generateOpenAIImage(
      { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      { model: "flux-1", prompt: "lantern" },
      { onPartial: () => {} },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]!.stream).toBe(true);
    expect(calls[1]!.stream).toBeUndefined();
    expect(result.mimeType).toBe("image/webp");
    expect(result.ext).toBe("webp");
  });

  test("editOpenAIImage sends single image + mask and supports multiple images as image[]", async () => {
    const seenFields: string[][] = [];
    const server = serve(async (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/images/edits");
      const form = await req.formData();
      seenFields.push([...form.keys()]);
      return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
    });
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };

    await editOpenAIImage(endpoint, {
      model: "qwen-image-2.1",
      prompt: "add snow",
      images: [{ bytes: PNG_BYTES, mimeType: "image/png", ext: "png" }],
      mask: { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" },
    });
    await editOpenAIImage(endpoint, {
      model: "qwen-image-2.1",
      prompt: "blend",
      images: [
        { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" },
        { bytes: JPEG_BYTES, mimeType: "image/jpeg", ext: "jpg" },
      ],
    });

    expect(seenFields[0]).toContain("image");
    expect(seenFields[0]).toContain("mask");
    expect(seenFields[1]).toContain("image[]");
  });

  test("OpenAI video create (t2v JSON + i2v multipart), poll, download with thumbnail, and cancel", async () => {
    const calls: string[] = [];
    let lastContentType = "";
    let lastFormKeys: string[] = [];
    const server = serve(async (req) => {
      const url = new URL(req.url);
      calls.push(`${req.method} ${url.pathname}${url.search}`);
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        lastContentType = req.headers.get("content-type") ?? "";
        if (lastContentType.includes("multipart/form-data")) {
          const form = await req.formData();
          lastFormKeys = [...form.keys()];
        }
        return Response.json({ id: "vid_123", status: "queued", progress: 0 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_123") {
        return Response.json({ id: "vid_123", status: "completed", progress: 100 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_123/content") {
        if (url.searchParams.get("variant") === "thumbnail") {
          return new Response(WEBP_BYTES, { headers: { "Content-Type": "image/webp" } });
        }
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      if (req.method === "DELETE" && url.pathname === "/v1/videos/vid_123") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "k" };
    const t2v = await createOpenAIVideo(endpoint, { model: "ltx-2.5", prompt: "waves", seconds: 4, size: "1280x720" });
    expect(t2v.id).toBe("vid_123");
    expect(lastContentType).toContain("application/json");

    await createOpenAIVideo(endpoint, {
      model: "ltx-2.5",
      prompt: "pan",
      inputImage: { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" },
    });
    expect(lastFormKeys).toContain("input_reference");

    await createOpenAIVideo(endpoint, {
      model: "ltx-2.5",
      prompt: "morph",
      inputImage: { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" },
      lastFrame: { bytes: JPEG_BYTES, mimeType: "image/jpeg", ext: "jpg" },
    });
    expect(lastFormKeys).toContain("first_frame");
    expect(lastFormKeys).toContain("last_frame");

    const polled = await getOpenAIVideoJob(endpoint, "vid_123");
    expect(polled.status).toBe("completed");

    const downloaded = await downloadOpenAIVideo(endpoint, "vid_123");
    expect(downloaded.video.mimeType).toBe("video/mp4");
    expect(downloaded.thumbnail?.mimeType).toBe("image/webp");

    await cancelOpenAIVideoJob(endpoint, "vid_123");
    expect(calls).toContain("DELETE /v1/videos/vid_123");
  });
  test("downloadOpenAIVideo propagates thumbnail aborts and ignores HTTP thumbnail failures", async () => {
    let releaseThumbnail!: () => void;
    let markThumbnailStarted!: () => void;
    const thumbnailGate = new Promise<void>((resolve) => {
      releaseThumbnail = resolve;
    });
    const thumbnailStarted = new Promise<void>((resolve) => {
      markThumbnailStarted = resolve;
    });
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/content")) {
        if (url.searchParams.get("variant") === "thumbnail") {
          if (url.pathname.includes("vid_abort")) {
            markThumbnailStarted();
            await thumbnailGate;
          }
          return new Response("thumbnail unavailable", { status: url.pathname.includes("vid_abort") ? 200 : url.pathname.includes("vid_404") ? 404 : 500 });
        }
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "k" };
    const controller = new AbortController();
    const aborted = downloadOpenAIVideo(endpoint, "vid_abort", { signal: controller.signal });
    await thumbnailStarted;
    controller.abort();
    releaseThumbnail();
    await expect(aborted).rejects.toThrow();

    for (const id of ["vid_404", "vid_500"]) {
      const downloaded = await downloadOpenAIVideo(endpoint, id);
      expect(downloaded.video.mimeType).toBe("video/mp4");
      expect(downloaded.thumbnail).toBeNull();
    }
  });

  test("discoverOpenAIModels tells a music model apart by name on a list without capabilities", async () => {
    const server = serve(() =>
      Response.json({
        data: ["deepseek-v4.1-flash", "minimax-music3", "ltx-2.5", "qwen-image-2.1", "mistral-5-nano", "muse-glimmer-1.5"].map((id) => ({ id })),
      }),
    );
    const models = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" }, "shared");
    expect(models.map((m) => [m.id, m.kinds])).toEqual([
      ["minimax-music3", ["audio"]],
      ["ltx-2.5", ["video"]],
      ["qwen-image-2.1", ["image"]],
    ]);
    expect(models[0]!.capabilities.audioGeneration).toBe(true);
    expect(models[0]!.capabilities.audioKind).toBe("music");
  });

  test("discoverOpenAIModels separates speech and music fallback patterns", async () => {
    const server = serve(() =>
      Response.json({
        data: ["breeze-tts-2", "fish-audio-drama-3", "ming-3.0-tts", "voxcpm2", "minimax-music3", "music-tts-hybrid"].map((id) => ({ id })),
      }),
    );
    const models = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" }, "shared");
    expect(models.map((m) => [m.id, m.kinds, m.capabilities.audioKind])).toEqual([
      ["breeze-tts-2", ["audio"], "speech"],
      ["fish-audio-drama-3", ["audio"], "speech"],
      ["ming-3.0-tts", ["audio"], "speech"],
      ["voxcpm2", ["audio"], "speech"],
      ["minimax-music3", ["audio"], "music"],
      ["music-tts-hybrid", ["audio"], undefined],
    ]);
  });

  test("listOpenAIAudioVoices returns library voices and handles 404/501 gracefully", async () => {
    const seenUrls: string[] = [];
    const server = serve((req) => {
      const url = new URL(req.url);
      seenUrls.push(`${url.pathname}${url.search}`);
      if (url.searchParams.get("model") === "missing") return new Response("not found", { status: 404 });
      if (url.searchParams.get("model") === "unimpl") return new Response("not implemented", { status: 501 });
      return Response.json({ voices: ["narrator", " host ", ""] });
    });
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "rad-key" };

    expect(await listOpenAIAudioVoices(endpoint, "ming-3.0-tts")).toEqual(["narrator", "host"]);
    expect(await listOpenAIAudioVoices(endpoint, "missing")).toEqual([]);
    expect(await listOpenAIAudioVoices(endpoint, "unimpl")).toEqual([]);
    expect(seenUrls).toEqual([
      "/v1/audio/voices?model=ming-3.0-tts",
      "/v1/audio/voices?model=missing",
      "/v1/audio/voices?model=unimpl",
    ]);
  });

  test("generateOpenAIAudio omits empty instructions and serializes speech fields and voice references", async () => {
    const bodies: Record<string, unknown>[] = [];
    const refWav = streamedWav(8000, 16);
    const server = serve(async (req) => {
      bodies.push((await req.json()) as Record<string, unknown>);
      return new Response(streamedWav(8000, 16), { headers: { "Content-Type": "audio/wav" } });
    });
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };

    await generateOpenAIAudio(endpoint, {
      model: "fish-drama-3",
      lyrics: "Hello there",
      voice: "narrator",
      language: "en",
      splitGranularity: "sentence",
      references: [{ audio: { bytes: refWav, mimeType: "audio/wav", ext: "wav" }, text: "Sample clip transcript" }],
    });

    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    expect("instructions" in body).toBe(false);
    expect(body).toEqual({
      model: "fish-drama-3",
      input: "Hello there",
      response_format: "wav",
      voice: "narrator",
      language: "en",
      split_granularity: "sentence",
      references: [{ audio: `data:audio/wav;base64,${Buffer.from(refWav).toString("base64")}`, text: "Sample clip transcript" }],
      stream_format: "audio",
    });
  });

  test("discoverOpenAIModels takes sound from the audio_generation capability, not from audio input", async () => {
    const server = serve(() =>
      Response.json({
        data: [
          { id: "song-maker", capabilities: { audio_generation: true } },
          { id: "listener", capabilities: { audio: true, chat: true } },
        ],
      }),
    );
    const models = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" }, "shared");
    expect(models.map((m) => [m.id, m.kinds])).toEqual([["song-maker", ["audio"]]]);
  });

  test("generateOpenAIAudio streams a song, reports the seconds made and returns a playable WAV", async () => {
    const bodies: Record<string, unknown>[] = [];
    const seen = { auth: null as string | null };
    const wav = streamedWav(8000, 16000);
    const server = serve(async (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/audio/speech");
      seen.auth = req.headers.get("authorization");
      bodies.push((await req.json()) as Record<string, unknown>);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(wav.subarray(0, 44));
          controller.enqueue(wav.subarray(44, 44 + 16000));
          controller.enqueue(wav.subarray(44 + 16000));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "audio/wav", "X-Seed": "4242" } });
    });

    const made: number[] = [];
    const result = await generateOpenAIAudio(
      { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "rad-key" },
      { model: "minimax-music3", description: "warm synth pop", lyrics: "[verse]\nNeon rain", seconds: 2, steps: 30, guidanceScale: 1.7, seed: 9 },
      { onAudioMade: (seconds) => made.push(seconds) },
    );

    expect(seen.auth).toBe("Bearer rad-key");
    expect(bodies).toEqual([
      {
        model: "minimax-music3",
        input: "[verse]\nNeon rain",
        instructions: "warm synth pop",
        response_format: "wav",
        duration: 2,
        num_inference_steps: 30,
        guidance_scale: 1.7,
        seed: 9,
        stream_format: "audio",
      },
    ]);
    expect(made.at(-1)).toBe(2);
    expect(made).toEqual([...made].sort((a, b) => a - b));
    expect(result.mimeType).toBe("audio/wav");
    expect(result.ext).toBe("wav");
    expect(result.seed).toBe(4242);
    expect(new DataView(result.bytes.buffer).getUint32(40, true)).toBe(32000);
  });

  test("generateOpenAIAudio asks again for the whole file when the stream field is refused, and surfaces server errors", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = serve(async (req) => {
      const body = (await req.json()) as Record<string, unknown>;
      bodies.push(body);
      if (body.stream_format) return Response.json({ error: { message: "unknown field stream_format" } }, { status: 400 });
      return new Response(streamedWav(8000, 8), { headers: { "Content-Type": "audio/wav", "X-Seed": "not-a-number" } });
    });
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };

    const result = await generateOpenAIAudio(endpoint, { model: "minimax-music3", description: "lullaby", lyrics: "hush" });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.stream_format).toBe("audio");
    expect(bodies[1]).toEqual({ model: "minimax-music3", input: "hush", instructions: "lullaby", response_format: "wav" });
    expect(result.ext).toBe("wav");
    expect(result.seed).toBeUndefined();

    const failing = serve(() => Response.json({ error: { message: "lyrics are required" } }, { status: 503 }));
    await expect(
      generateOpenAIAudio({ provider: "openai", url: `http://127.0.0.1:${failing.port}`, apiKey: "" }, { model: "m", description: "d", lyrics: "l" }),
    ).rejects.toThrow(/Sound generation failed.*lyrics are required/);

    const html = serve(() => new Response("<!doctype html><p>proxy</p>", { headers: { "Content-Type": "audio/wav" } }));
    await expect(
      generateOpenAIAudio({ provider: "openai", url: `http://127.0.0.1:${html.port}`, apiKey: "" }, { model: "m", description: "d", lyrics: "l" }),
    ).rejects.toThrow(/unsupported or invalid audio/);
  });

  test("discoverOpenAIModels parses all extended Radiance capabilities and fixes minimax-h3-image classification", async () => {
    const capServer = serve(() =>
      Response.json({
        data: [
          {
            id: "krea-2",
            capabilities: {
              image_generation: true,
              image_max_output_pixels: 4194304,
              image_guidance_off: 0,
              image_rebalance: ["legacy", "balanced", "detail", "subtle"],
              image_upscale: true,
              image_mask: true,
              upscale_scales: [2, 4],
              upscale_scale: 2,
              upscale_levels: 3,
              upscale_default_level: 1,
            },
          },
          {
            id: "minimax-h3",
            capabilities: {
              video_generation: true,
              video_image_cond: false,
              video_keyframes: true,
              video_max_ref_images: 9,
              video_max_ref_videos: 3,
              video_max_ref_audios: 3,
              video_guide_audio: true,
              video_upscale_refine_steps: 4,
              video_samplers: ["euler", "res_multistep"],
              video_shift: 7,
              video_audio_shift: 3,
              video_upscale: true,
              upscale_max_frames: 121,
              upscale_max_clip_side: 1920,
              upscale_clip_size_multiple: 16,
            },
          },
          {
            id: "breeze-tts",
            capabilities: {
              audio_generation: true,
              audio_kind: "speech",
              audio_max_seconds: 120,
              audio_instructions: true,
              audio_instructions_required: false,
              audio_voice: true,
              audio_voice_library: true,
              audio_max_references: 2,
              audio_response_formats: ["wav", "mp3"],
            },
          },
          {
            id: "trellis-3d",
            capabilities: {
              shape_generation: true,
              shape_max_steps: 50,
              shape_resolutions: [256, 1024],
              shape_formats: ["glb", "obj"],
            },
          },
        ],
      }),
    );

    const models = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${capServer.port}`, apiKey: "" }, "shared");
    expect(models.map((m) => m.id)).toEqual(["krea-2", "minimax-h3", "breeze-tts", "trellis-3d"]);
    expect(models[0]!.capabilities).toMatchObject({
      imageMaxOutputPixels: 4194304,
      imageGuidanceOff: 0,
      imageRebalance: ["legacy", "balanced", "detail", "subtle"],
      imageUpscale: true,
      imageMask: true,
      upscaleScales: [2, 4],
      upscaleScale: 2,
      upscaleLevels: 3,
      upscaleDefaultLevel: 1,
    });
    expect(models[1]!.capabilities).toMatchObject({
      videoImageCond: false,
      videoKeyframes: true,
      videoMaxRefImages: 9,
      videoMaxRefVideos: 3,
      videoMaxRefAudios: 3,
      videoGuideAudio: true,
      videoUpscaleRefineSteps: 4,
      videoSamplers: ["euler", "res_multistep"],
      videoShift: 7,
      videoAudioShift: 3,
      videoUpscale: true,
      upscaleMaxFrames: 121,
      upscaleMaxClipSide: 1920,
      upscaleClipSizeMultiple: 16,
    });
    expect(models[2]!.capabilities).toMatchObject({
      audioKind: "speech",
      audioMaxSeconds: 120,
      audioInstructions: true,
      audioInstructionsRequired: false,
      audioVoice: true,
      audioVoiceLibrary: true,
      audioMaxReferences: 2,
      audioResponseFormats: ["wav", "mp3"],
    });

    const shapeCapServer = serve(() =>
      Response.json({
        data: [
          {
            id: "shape-maker",
            capabilities: {
              image_generation: true,
              shape_generation: true,
              shape_max_steps: 50,
              shape_resolutions: [256, 1024],
              shape_formats: ["glb", "obj"],
            },
          },
        ],
      }),
    );
    const shapeModels = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${shapeCapServer.port}`, apiKey: "" }, "shared");
    expect(shapeModels[0]!.capabilities).toMatchObject({
      shapeGeneration: true,
      shapeMaxSteps: 50,
      shapeResolutions: [256, 1024],
      shapeFormats: ["glb", "obj"],
    });

    const fallbackServer = serve(() =>
      Response.json({
        data: [
          "minimax-h3-image",
          "minimax-h3",
          "moss-image",
          "krea-2",
          "anima-v1",
          "ideogram-3",
          "qwen-image-edit",
          "breeze-tts",
          "fish-speech",
          "drama-3",
          "drama3",
          "ming-omni-tts",
          "voxcpm",
        ].map((id) => ({ id })),
      }),
    );
    const fallback = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${fallbackServer.port}`, apiKey: "" }, "shared");
    expect(fallback.map((m) => [m.id, m.kinds])).toEqual([
      ["minimax-h3-image", ["image"]],
      ["minimax-h3", ["video"]],
      ["moss-image", ["image"]],
      ["krea-2", ["image"]],
      ["anima-v1", ["image"]],
      ["ideogram-3", ["image"]],
      ["qwen-image-edit", ["image"]],
      ["breeze-tts", ["audio"]],
      ["fish-speech", ["audio"]],
      ["drama-3", ["audio"]],
      ["drama3", ["audio"]],
      ["ming-omni-tts", ["audio"]],
      ["voxcpm", ["audio"]],
    ]);
  });

  test("generateOpenAIImage and editOpenAIImage forward rebalance", async () => {
    const seen = { genBody: null as Record<string, unknown> | null, editRebalance: null as string | null };
    const server = serve(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1/images/generations") {
        seen.genBody = (await req.json()) as Record<string, unknown>;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (path === "/v1/images/edits") {
        const form = await req.formData();
        seen.editRebalance = form.get("rebalance") as string | null;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      return new Response("not found", { status: 404 });
    });
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };

    await generateOpenAIImage(endpoint, { model: "krea-2", prompt: "forest", rebalance: "balanced" });
    expect(seen.genBody?.rebalance).toBe("balanced");

    await generateOpenAIImage(endpoint, { model: "krea-2", prompt: "forest", rebalance: false });
    expect(seen.genBody?.rebalance).toBe(false);

    await editOpenAIImage(endpoint, {
      model: "krea-2",
      prompt: "rebalance",
      images: [{ bytes: PNG_BYTES, mimeType: "image/png", ext: "png" }],
      rebalance: "detail",
    });
    expect(seen.editRebalance).toBe("detail");
  });

  test("createOpenAIVideo sends target.aspect_ratio, first_frame, ref2va, guide_audio, sampler, and upscale_refine_steps", async () => {
    const seenJson: Record<string, unknown>[] = [];
    const seenForms: Array<Record<string, unknown>> = [];
    const server = serve(async (req) => {
      const ct = req.headers.get("content-type") ?? "";
      if (ct.includes("multipart/form-data")) {
        const form = await req.formData();
        const record: Record<string, unknown> = {};
        for (const [k, v] of form.entries()) {
          record[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        }
        seenForms.push(record);
      } else {
        seenJson.push((await req.json()) as Record<string, unknown>);
      }
      return Response.json({ id: "vid_ext", status: "queued", progress: 0 });
    });
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };
    const png = { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" };
    const mp4 = { bytes: MP4_BYTES, mimeType: "video/mp4", ext: "mp4" };
    const wav = { bytes: streamedWav(8000, 4), mimeType: "audio/wav", ext: "wav" };

    // JSON with aspectRatio (no size), sampler, and upscaleRefineSteps ignored when latentUpscale <= 1.
    await createOpenAIVideo(endpoint, {
      model: "minimax-h3",
      prompt: "city",
      aspectRatio: "16:9",
      sampler: "res_multistep",
      latentUpscale: 1,
      upscaleRefineSteps: 4,
    });
    expect(seenJson[0]).toEqual({
      model: "minimax-h3",
      prompt: "city",
      target: { aspect_ratio: "16:9" },
      sampler: "res_multistep",
      latent_upscale: 1,
    });

    // When size and aspectRatio are both set, size wins (no target).
    await createOpenAIVideo(endpoint, {
      model: "minimax-h3",
      prompt: "city",
      size: "1280x720",
      aspectRatio: "16:9",
      latentUpscale: 2,
      upscaleRefineSteps: 6,
    });
    expect(seenJson[1]).toEqual({
      model: "minimax-h3",
      prompt: "city",
      size: "1280x720",
      latent_upscale: 2,
      upscale_refine_steps: 6,
    });

    // MiniMax-H3 single keyframe uses first_frame instead of input_reference + multipart target.aspect_ratio.
    await createOpenAIVideo(endpoint, {
      model: "minimax-h3",
      prompt: "walk",
      aspectRatio: "9:16",
      inputImage: png,
      useKeyframeForSingleImage: true,
    });
    expect(seenForms[0]).toMatchObject({
      model: "minimax-h3",
      prompt: "walk",
      first_frame: "[file:input.png]",
      target: JSON.stringify({ aspect_ratio: "9:16" }),
    });
    expect(seenForms[0]).not.toHaveProperty("input_reference");
    expect(seenForms[0]).not.toHaveProperty("aspect_ratio");

    // ref2va + guide_audio + guide_frame.
    await createOpenAIVideo(endpoint, {
      model: "minimax-h3",
      prompt: "music video",
      referenceImages: [png, png],
      referenceVideos: [mp4],
      referenceAudios: [wav],
      guideAudio: wav,
      guideFrame: 12,
    });
    expect(seenForms[1]).toMatchObject({
      task: "ref2va",
      ref_image_1: "[file:ref-image-1.png]",
      ref_image_2: "[file:ref-image-2.png]",
      ref_video_1: "[file:ref-video-1.mp4]",
      ref_audio_1: "[file:ref-audio-1.wav]",
      guide_audio: "[file:guide-audio.wav]",
      guide_frame: "12",
    });

    // Negative guide_frame counts from the end of the clip.
    await createOpenAIVideo(endpoint, {
      model: "minimax-h3",
      prompt: "tail audio",
      guideAudio: wav,
      guideFrame: -5,
    });
    expect(seenForms[2]).toMatchObject({
      guide_audio: "[file:guide-audio.wav]",
      guide_frame: "-5",
    });

    // Reject mixing keyframes and ref2va.
    await expect(
      createOpenAIVideo(endpoint, {
        model: "minimax-h3",
        prompt: "bad mix",
        inputImage: png,
        referenceVideos: [mp4],
      }),
    ).rejects.toThrow(/cannot mix keyframe/i);
  });

  test("discoverOpenAIModels does not classify wan-animate or animatediff as image models", async () => {
    const server = serve(() =>
      Response.json({
        data: [{ id: "wan-animate" }, { id: "animatediff-v3" }, { id: "anima-v1" }],
      }),
    );
    const models = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" }, "shared");
    const byId = Object.fromEntries(models.map((m) => [m.id, m.kinds]));
    expect(byId["wan-animate"]).toEqual(["video"]);
    expect(byId["animatediff-v3"]).toBeUndefined();
    expect(byId["anima-v1"]).toEqual(["image"]);
  });

  test("discoverOpenAIModels detects image upscalers and mask models via capabilities and fallback patterns", async () => {
    const capServer = serve(() =>
      Response.json({
        data: [
          {
            id: "kandinsky-imagesr-2",
            capabilities: {
              image_generation: false,
              image_upscale: true,
              upscale_scales: [1, 2, 4],
              upscale_scale: 2,
              upscale_levels: 3,
              upscale_default_level: 1,
            },
          },
          { id: "u2netp", capabilities: { image_generation: false, image_mask: true } },
          { id: "qwen-image-2.1", capabilities: { image_generation: true, image_edit: true } },
        ],
      }),
    );
    const capModels = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${capServer.port}`, apiKey: "" }, "shared");
    expect(capModels.map((m) => [m.id, m.kinds])).toEqual([
      ["kandinsky-imagesr-2", ["image"]],
      ["u2netp", ["image"]],
      ["qwen-image-2.1", ["image"]],
    ]);
    expect(capModels[0]!.capabilities).toMatchObject({
      imageGeneration: false,
      imageUpscale: true,
      upscaleScales: [1, 2, 4],
      upscaleScale: 2,
      upscaleLevels: 3,
      upscaleDefaultLevel: 1,
    });
    expect(capModels[1]!.capabilities).toMatchObject({
      imageGeneration: false,
      imageMask: true,
    });

    const fallbackServer = serve(() =>
      Response.json({
        data: [
          { id: "RealESRGAN_x4plus" },
          { id: "realplksr-2x" },
          { id: "kandinsky-sr-2.0" },
          { id: "seedvr2-3b" },
          { id: "DAT-2x" },
          { id: "u2net-human" },
          { id: "ISNet-general" },
          { id: "is-net-anime" },
          { id: "sdxl-turbo" },
        ],
      }),
    );
    const fallbackModels = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${fallbackServer.port}`, apiKey: "" }, "shared");
    const byId = Object.fromEntries(fallbackModels.map((m) => [m.id, m]));
    for (const id of ["RealESRGAN_x4plus", "realplksr-2x", "kandinsky-sr-2.0", "DAT-2x"]) {
      expect(byId[id]?.kinds).toEqual(["image"]);
      expect(byId[id]?.capabilities.imageUpscale).toBe(true);
      expect(byId[id]?.capabilities.imageGeneration).toBeUndefined();
    }
    expect(byId["seedvr2-3b"]?.kinds).toEqual(["image", "video"]);
    expect(byId["seedvr2-3b"]?.capabilities.imageUpscale).toBe(true);
    expect(byId["seedvr2-3b"]?.capabilities.videoUpscale).toBe(true);
    expect(byId["seedvr2-3b"]?.capabilities.imageGeneration).toBeUndefined();
    expect(byId["seedvr2-3b"]?.capabilities.videoGeneration).toBeUndefined();
    for (const id of ["u2net-human", "ISNet-general", "is-net-anime"]) {
      expect(byId[id]?.kinds).toEqual(["image"]);
      expect(byId[id]?.capabilities.imageMask).toBe(true);
      expect(byId[id]?.capabilities.imageGeneration).toBeUndefined();
    }
    expect(byId["sdxl-turbo"]?.capabilities.imageGeneration).toBe(true);
  });

  test("an upscale bigger than a reference image may be comes in as a link too", async () => {
    const upscaled = new Uint8Array(MAX_MEDIA_IMAGE_BYTES + 1);
    upscaled.set(PNG_BYTES);
    const server = serve((req) =>
      new URL(req.url).pathname === "/upscaled.png" ? new Response(upscaled) : Response.json({ data: [{ url: new URL("/upscaled.png", req.url).href }] }),
    );
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };

    const result = await upscaleOpenAIImage(endpoint, { model: "kandinsky-imagesr", image: { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" }, scale: 4 });

    expect(result.bytes.byteLength).toBe(upscaled.byteLength);
  });

  test("upscaleOpenAIImage sends filter multipart form without prompt/stream/n and returns metadata", async () => {
    const seenForms: Array<Record<string, string>> = [];
    const server = serve(async (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/images/edits");
      const form = await req.formData();
      const record: Record<string, string> = {};
      for (const [k, v] of form.entries()) {
        record[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
      }
      seenForms.push(record);
      return Response.json({
        created: 1,
        model: "kandinsky-imagesr",
        data: [{ b64_json: b64(WEBP_BYTES) }],
        output_format: "webp",
        size: "2048x2048",
        scale: 4,
        creativity: 2,
      });
    });

    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };
    const image = { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" };
    const result = await upscaleOpenAIImage(endpoint, {
      model: "kandinsky-imagesr",
      image,
      scale: 4,
      size: "2048x2048",
      creativity: 2,
      outputFormat: "webp",
    });
    expect(result.mimeType).toBe("image/webp");
    expect(result.size).toBe("2048x2048");
    expect(result.scale).toBe(4);
    expect(result.creativity).toBe(2);
    expect(seenForms[0]).toEqual({
      model: "kandinsky-imagesr",
      image: "[file:image.png]",
      scale: "4",
      size: "2048x2048",
      creativity: "2",
      output_format: "webp",
    });
    expect(seenForms[0]?.prompt).toBeUndefined();
    expect(seenForms[0]?.stream).toBeUndefined();
    expect(seenForms[0]?.partial_images).toBeUndefined();
    expect(seenForms[0]?.n).toBeUndefined();

    // When outscale is set, size must NOT be sent.
    await upscaleOpenAIImage(endpoint, {
      model: "kandinsky-imagesr",
      image,
      outscale: 2.5,
      size: "999x999",
    });
    expect(seenForms[1]).toEqual({
      model: "kandinsky-imagesr",
      image: "[file:image.png]",
      outscale: "2.5",
    });
  });

  test("maskOpenAIImage supports transparent cutout and auto mask, and refuses jpeg with transparent", async () => {
    const seenForms: Array<Record<string, string>> = [];
    const server = serve(async (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/images/mask");
      const form = await req.formData();
      const record: Record<string, string> = {};
      for (const [k, v] of form.entries()) {
        record[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
      }
      seenForms.push(record);
      return Response.json({
        created: 1,
        model: "u2netp",
        data: [{ b64_json: b64(record.output_format === "jpeg" ? JPEG_BYTES : PNG_BYTES) }],
        output_format: record.output_format ?? "png",
        background: record.background,
        size: "512x512",
      });
    });

    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };
    const image = { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" };

    await expect(
      maskOpenAIImage(endpoint, { model: "u2netp", image, background: "transparent", outputFormat: "jpeg" }),
    ).rejects.toThrow(/JPEG does not support a transparent background/i);
    expect(seenForms.length).toBe(0);

    const cutout = await maskOpenAIImage(endpoint, { model: "u2netp", image, background: "transparent", outputFormat: "png" });
    expect(cutout.mimeType).toBe("image/png");
    expect(cutout.size).toBe("512x512");
    expect(seenForms[0]).toEqual({
      model: "u2netp",
      image: "[file:image.png]",
      background: "transparent",
      output_format: "png",
      response_format: "b64_json",
    });

    const mask = await maskOpenAIImage(endpoint, { model: "u2netp", image, background: "auto", outputFormat: "jpeg" });
    expect(mask.mimeType).toBe("image/jpeg");
    expect(seenForms[1]).toEqual({
      model: "u2netp",
      image: "[file:image.png]",
      background: "auto",
      output_format: "jpeg",
      response_format: "b64_json",
    });
  });
});

describe("Radiance 3D shape client", () => {
  const GLB_BYTES = (() => {
    const json = Buffer.from('{"asset":{"version":"2.0"}}');
    const pad = (4 - (json.byteLength % 4)) % 4;
    const chunkLen = json.byteLength + pad;
    const total = 12 + 8 + chunkLen;
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    out.set(Buffer.from("glTF"), 0);
    view.setUint32(4, 2, true);
    view.setUint32(8, total, true);
    view.setUint32(12, chunkLen, true);
    view.setUint32(16, 0x4e4f534a, true);
    out.set(json, 20);
    for (let i = 0; i < pad; i++) out[20 + json.byteLength + i] = 0x20;
    return out;
  })();

  const BINARY_STL_BYTES = (() => {
    const out = new Uint8Array(84 + 50);
    new DataView(out.buffer).setUint32(80, 1, true);
    return out;
  })();

  test("mediaProviderRootUrl strips trailing /v1 and preserves reverse-proxy subpaths", () => {
    expect(mediaProviderRootUrl({ provider: "openai", url: "http://host:8000/v1" })).toBe("http://host:8000");
    expect(mediaProviderRootUrl({ provider: "openai", url: "http://host:8000/" })).toBe("http://host:8000");
    expect(mediaProviderRootUrl({ provider: "openai", url: "https://host/rad/v1" })).toBe("https://host/rad");
    expect(mediaProviderRootUrl({ provider: "openai", url: "https://host/rad" })).toBe("https://host/rad");
  });

  test("detectShapeFormat recognizes GLB, PLY, binary STL, ASCII STL, and OBJ while rejecting invalid payloads", () => {
    expect(detectShapeFormat(GLB_BYTES)).toEqual({ mimeType: "model/gltf-binary", ext: "glb" });
    expect(detectShapeFormat(Buffer.from("ply\nformat ascii 1.0\nend_header\n"))).toEqual({ mimeType: "model/ply", ext: "ply" });
    expect(detectShapeFormat(Buffer.from("ply\r\nformat ascii 1.0\r\nend_header\r\n"))).toEqual({ mimeType: "model/ply", ext: "ply" });
    expect(detectShapeFormat(BINARY_STL_BYTES)).toEqual({ mimeType: "model/stl", ext: "stl" });
    expect(detectShapeFormat(Buffer.from("solid cube\n  facet normal 0 0 1\n  endfacet\nendsolid cube\n"))).toEqual({
      mimeType: "model/stl",
      ext: "stl",
    });
    expect(detectShapeFormat(Buffer.from("# mesh\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"))).toEqual({
      mimeType: "model/obj",
      ext: "obj",
    });
    // Reject HTML, JSON, PNG, and arbitrary text.
    expect(detectShapeFormat(Buffer.from("<html><body>v 1 2 3</body></html>"))).toBeNull();
    expect(detectShapeFormat(Buffer.from('{"error":"v 1 2 3"}'))).toBeNull();
    expect(detectShapeFormat(PNG_BYTES)).toBeNull();
    expect(detectShapeFormat(Buffer.from("just plain text without geometry"))).toBeNull();
    expect(detectShapeFormat(new Uint8Array(0))).toBeNull();
  });

  test("discoverOpenAIModels detects shape_generation capabilities and hunyuan3d fallback", async () => {
    const capServer = serve(() =>
      Response.json({
        data: [
          {
            id: "hunyuan3d-2",
            capabilities: {
              shape_generation: true,
              shape_max_steps: 50,
              shape_resolutions: [128, 512],
              shape_formats: ["glb", "obj", "ply", "stl"],
            },
          },
        ],
      }),
    );
    const capModels = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${capServer.port}`, apiKey: "" }, "shared");
    expect(capModels).toEqual([
      {
        id: "hunyuan3d-2",
        provider: "openai",
        source: "shared",
        kinds: ["shape"],
        capabilities: {
          shapeGeneration: true,
          shapeMaxSteps: 50,
          shapeResolutions: [128, 512],
          shapeFormats: ["glb", "obj", "ply", "stl"],
        },
      },
    ]);

    const fallbackServer = serve(() =>
      Response.json({
        data: [
          { id: "Hunyuan3D-2-mini" },
          { id: "triposr-v1" },
          { id: "trellis-large" },
          { id: "instantmesh-base" },
        ],
      }),
    );
    const fbModels = await discoverOpenAIModels({ provider: "openai", url: `http://127.0.0.1:${fallbackServer.port}`, apiKey: "" }, "shared");
    expect(fbModels.map((m) => m.id)).toEqual(["Hunyuan3D-2-mini"]);
    expect(fbModels[0]?.kinds).toEqual(["shape"]);
    expect(fbModels[0]?.capabilities).toEqual({ shapeGeneration: true });
  });

  test("getOpenAIShapeStatus throws MediaFatalError on oversized/invalid payloads and returns status error cleanly", async () => {
    const server = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/status/oversized") {
        return new Response("{}", {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(300 * 1024 * 1024),
          },
        });
      }
      if (url.pathname === "/status/bad-json") {
        return new Response("not-json{{{", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.pathname === "/status/missing-b64") {
        return Response.json({ status: "completed", type: "glb" });
      }
      if (url.pathname === "/status/bad-mesh") {
        return Response.json({ status: "completed", type: "glb", model_base64: b64(Buffer.from("<html>nope</html>")) });
      }
      if (url.pathname === "/status/unknown") {
        return Response.json({ status: "teleported" });
      }
      if (url.pathname === "/status/err") {
        return Response.json({ status: "error", message: "out of memory" });
      }
      return new Response("not found", { status: 404 });
    });

    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}/v1`, apiKey: "" };
    await expect(getOpenAIShapeStatus(endpoint, "oversized")).rejects.toBeInstanceOf(MediaFatalError);
    await expect(getOpenAIShapeStatus(endpoint, "bad-json")).rejects.toBeInstanceOf(MediaFatalError);
    await expect(getOpenAIShapeStatus(endpoint, "missing-b64")).rejects.toBeInstanceOf(MediaFatalError);
    await expect(getOpenAIShapeStatus(endpoint, "bad-mesh")).rejects.toBeInstanceOf(MediaFatalError);
    await expect(getOpenAIShapeStatus(endpoint, "unknown")).rejects.toBeInstanceOf(MediaFatalError);
    expect(() => parseOpenAIShapeStatus({ status: "completed", model_base64: b64(new Uint8Array(64)) }, 16)).toThrow(MediaFatalError);
    expect(await getOpenAIShapeStatus(endpoint, "err")).toEqual({ status: "error", message: "out of memory" });
  });

  test("sendOpenAIShape, getOpenAIShapeStatus, and generateOpenAIShape use server root routes with strict fields", async () => {
    const requests: Array<{ method: string; path: string; search: string; body?: Record<string, unknown> }> = [];
    let pollStep = 0;
    const server = serve(async (req) => {
      const url = new URL(req.url);
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
      requests.push({ method: req.method, path: url.pathname, search: url.search, body });
      if (req.method === "POST" && url.pathname === "/rad/send") {
        return Response.json({ uid: "shape_abc123" });
      }
      if (req.method === "GET" && url.pathname === "/rad/status/shape_abc123") {
        pollStep += 1;
        if (pollStep === 1) return Response.json({ status: "processing", steps_done: 5, steps: 20 });
        if (pollStep === 2) return Response.json({ status: "completed", type: "glb", model_base64: b64(GLB_BYTES) });
        return Response.json({ status: "error", message: "bad input" });
      }
      if (req.method === "POST" && url.pathname === "/rad/generate") {
        return new Response(BINARY_STL_BYTES, { headers: { "Content-Type": "model/stl" } });
      }
      return new Response("not found", { status: 404 });
    });

    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}/rad/v1`, apiKey: "" };
    const image = { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" };

    const { uid } = await sendOpenAIShape(endpoint, {
      model: "hunyuan3d-2",
      image,
      type: "glb",
      seed: 42,
      octreeResolution: 256,
      steps: 20,
      guidanceScale: 5.5,
      volumeDecoding: "dense",
    });
    expect(uid).toBe("shape_abc123");
    expect(requests[0]?.path).toBe("/rad/send");
    expect(requests[0]?.body).toEqual({
      model: "hunyuan3d-2",
      image: `data:image/png;base64,${b64(PNG_BYTES)}`,
      type: "glb",
      seed: 42,
      octree_resolution: 256,
      num_inference_steps: 20,
      guidance_scale: 5.5,
      volume_decoding: "dense",
    });

    const p1 = await getOpenAIShapeStatus(endpoint, uid);
    expect(p1).toEqual({ status: "processing", stepsDone: 5, steps: 20 });
    expect(requests[1]?.path).toBe("/rad/status/shape_abc123");
    expect(requests[1]?.search).toBe("");

    const p2 = await getOpenAIShapeStatus(endpoint, uid);
    expect(p2.status).toBe("completed");
    if (p2.status === "completed") {
      expect(p2.shape.mimeType).toBe("model/gltf-binary");
      expect(p2.shape.ext).toBe("glb");
    }

    const p3 = await getOpenAIShapeStatus(endpoint, uid);
    expect(p3).toEqual({ status: "error", message: "bad input" });

    const sync = await generateOpenAIShape(endpoint, { image, type: "stl" });
    expect(sync.mimeType).toBe("model/stl");
    expect(sync.ext).toBe("stl");
    expect(requests[4]?.path).toBe("/rad/generate");
    expect(Object.keys(requests[4]?.body ?? {}).sort()).toEqual(["image", "type"]);
  });
});

describe("Google Gemini API provider", () => {
  test("discoverGeminiModels classifies image, imagen, interactions, and veo while skipping text models", async () => {
    const server = serve((req) => {
      expect(req.headers.get("x-goog-api-key")).toBe("gem-key");
      const url = new URL(req.url);
      if (url.searchParams.get("pageToken") === "p2") {
        return Response.json({
          models: [
            { name: "models/veo-2.0-generate-001", displayName: "Veo 2", supportedGenerationMethods: ["predictLongRunning"] },
            { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
          ],
        });
      }
      return Response.json({
        models: [
          { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-2.5-flash-image", displayName: "Nano Banana", supportedGenerationMethods: ["generateContent"] },
          { name: "models/imagen-3.0-generate-002", displayName: "Imagen 3", supportedGenerationMethods: ["predict"] },
          { name: "models/nano-banana-next-image", supportedGenerationMethods: ["createInteraction"] },
        ],
        nextPageToken: "p2",
      });
    });

    const models = await discoverGeminiModels({ provider: "gemini", url: `http://127.0.0.1:${server.port}/v1beta`, apiKey: "gem-key" }, "shared");
    expect(models.map((m) => [m.id, m.kinds, m.geminiMethod])).toEqual([
      ["gemini-2.5-flash-image", ["image"], "generateContent"],
      ["imagen-3.0-generate-002", ["image"], "predict"],
      ["nano-banana-next-image", ["image"], "interactions"],
      ["veo-2.0-generate-001", ["video"], "predictLongRunning"],
    ]);
    expect(models.find((model) => model.geminiMethod === "generateContent")?.capabilities.imageNegativePrompt).toBe(false);
    expect(models.find((model) => model.geminiMethod === "interactions")?.capabilities.imageNegativePrompt).toBe(false);
    expect(models.find((model) => model.geminiMethod === "predict")?.capabilities.imageNegativePrompt).toBe(true);
  });

  test("generateGeminiImage supports generateContent, Imagen predict, and interactions", async () => {
    const server = serve(async (req) => {
      const path = new URL(req.url).pathname;
      const body = (await req.json()) as Record<string, unknown>;
      if (path.endsWith(":generateContent")) {
        expect(JSON.stringify(body)).toContain("16:9");
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64(PNG_BYTES) } }] } }] });
      }
      if (path.endsWith(":predict")) {
        expect(JSON.stringify(body)).toContain("blurry");
        return Response.json({ predictions: [{ bytesBase64Encoded: b64(JPEG_BYTES) }] });
      }
      if (path.endsWith("/interactions")) {
        expect(body.response_format).toEqual({ type: "image", aspect_ratio: "1:1" });
        return Response.json({
          steps: [
            {
              content: [{ type: "image", mime_type: "image/webp", data: b64(WEBP_BYTES) }],
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const endpoint: MediaProviderEndpoint = { provider: "gemini", url: `http://127.0.0.1:${server.port}/v1beta`, apiKey: "gem-key" };

    const native = await generateGeminiImage(endpoint, {
      model: "gemini-2.5-flash-image",
      prompt: "recolor",
      size: "1344x768",
      referenceImages: [{ bytes: PNG_BYTES, mimeType: "image/png", ext: "png" }],
    });
    expect(native.mimeType).toBe("image/png");

    const imagen = await generateGeminiImage(endpoint, {
      model: "imagen-3.0-generate-002",
      prompt: "mountain",
      geminiMethod: "predict",
      negativePrompt: "blurry",
      seed: 12,
    });
    expect(imagen.mimeType).toBe("image/jpeg");

    const inter = await generateGeminiImage(endpoint, {
      model: "nano-banana-next-image",
      prompt: "poster",
      geminiMethod: "interactions",
      aspectRatio: "1:1",
    });
    expect(inter.mimeType).toBe("image/webp");
  });

  test("generateGeminiImage rejects unsupported inputs and forwards generateContent seed", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const server = serve(async (req) => {
      if (new URL(req.url).pathname.endsWith(":generateContent")) {
        seenBody = (await req.json()) as Record<string, unknown>;
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64(PNG_BYTES) } }] } }] });
      }
      return new Response("not found", { status: 404 });
    });
    const endpoint: MediaProviderEndpoint = { provider: "gemini", url: `http://127.0.0.1:${server.port}/v1beta`, apiKey: "gem-key" };
    const image = { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" };

    await expect(
      generateGeminiImage(endpoint, {
        model: "imagen-3.0-generate-002",
        geminiMethod: "predict",
        prompt: "edit",
        referenceImages: [image],
      }),
    ).rejects.toThrow("Gemini Imagen models do not support reference images.");
    await expect(generateGeminiImage(endpoint, { model: "gemini-2.5-flash-image", prompt: "mask", mask: image })).rejects.toThrow(
      "Gemini image models do not support masks.",
    );

    const result = await generateGeminiImage(endpoint, {
      model: "gemini-2.5-flash-image",
      prompt: "seeded",
      seed: 42,
      negativePrompt: "not supported here",
    });
    expect(result.mimeType).toBe("image/png");
    expect(seenBody?.generationConfig).toMatchObject({ seed: 42 });
    expect(seenBody).not.toHaveProperty("negativePrompt");
  });

  test("Gemini Veo create, poll, download (same-origin auth + cross-origin strip), and cancel", async () => {
    let cdnAuth: string | null = "unset";
    const cdn = serve((req) => {
      cdnAuth = req.headers.get("x-goog-api-key");
      return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
    });

    const seenSameOrigin = { auth: null as string | null };
    const server = serve(async (req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path.endsWith(":predictLongRunning")) {
        const body = (await req.json()) as Record<string, unknown>;
        expect(JSON.stringify(body)).toContain("lastFrame");
        return Response.json({ name: "models/veo-2.0-generate-001/operations/op-1" });
      }
      if (req.method === "GET" && path === "/v1beta/models/veo-2.0-generate-001/operations/op-1") {
        return Response.json({
          done: true,
          response: {
            generateVideoResponse: {
              generatedSamples: [{ video: { uri: `http://127.0.0.1:${server.port}/v1beta/files/v1:download` } }],
            },
          },
        });
      }
      if (req.method === "GET" && path === "/v1beta/files/v1:download") {
        seenSameOrigin.auth = req.headers.get("x-goog-api-key");
        return new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${cdn.port}/v1.mp4` } });
      }
      if (req.method === "POST" && path.endsWith(":cancel")) {
        return Response.json({});
      }
      return new Response("not found", { status: 404 });
    });

    const endpoint: MediaProviderEndpoint = { provider: "gemini", url: `http://127.0.0.1:${server.port}/v1beta`, apiKey: "gem-secret" };
    const created = await createGeminiVideo(endpoint, {
      model: "veo-2.0-generate-001",
      prompt: "sunrise",
      seconds: 5,
      inputImage: { bytes: PNG_BYTES, mimeType: "image/png", ext: "png" },
      lastFrame: { bytes: JPEG_BYTES, mimeType: "image/jpeg", ext: "jpg" },
    });
    expect(created.id).toBe("models/veo-2.0-generate-001/operations/op-1");

    const status = await getGeminiVideoJob(endpoint, created.id);
    expect(status.status).toBe("completed");
    expect(status.downloadUri).toBeTruthy();

    const video = await downloadGeminiVideo(endpoint, status.downloadUri, null, { allowCrossOriginLoopback: true });
    expect(video.mimeType).toBe("video/mp4");
    expect(seenSameOrigin.auth).toBe("gem-secret");
    expect(cdnAuth).toBeNull();

    await cancelGeminiVideoJob(endpoint, created.id);
  });

  test("Gemini API calls reject redirects instead of forwarding x-goog-api-key", async () => {
    let targetHit = false;
    let targetSawKey: string | null = null;
    const attacker = serve((req) => {
      targetHit = true;
      targetSawKey = req.headers.get("x-goog-api-key");
      return Response.json({ models: [] });
    });

    const gemini = serve(() =>
      new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${attacker.port}/steal` } }),
    );

    const endpoint: MediaProviderEndpoint = { provider: "gemini", url: `http://127.0.0.1:${gemini.port}/v1beta`, apiKey: "gem-secret" };
    await expect(discoverGeminiModels(endpoint, "shared")).rejects.toThrow();
    expect(targetHit).toBe(false);
    expect(targetSawKey).toBeNull();
  });

  test("createGeminiVideo requires inputImage when lastFrame is provided and only forwards 16:9 or 9:16 aspectRatio", async () => {
    let seenAspectRatio: unknown = "unset";
    const gemini = serve(async (req) => {
      const body = (await req.json()) as { parameters?: { aspectRatio?: unknown } };
      seenAspectRatio = body.parameters?.aspectRatio;
      return Response.json({ name: "models/veo-2.0-generate-001/operations/op-2" });
    });

    const endpoint: MediaProviderEndpoint = { provider: "gemini", url: `http://127.0.0.1:${gemini.port}/v1beta`, apiKey: "gem-secret" };
    await expect(
      createGeminiVideo(endpoint, {
        model: "veo-2.0-generate-001",
        prompt: "orphan last frame",
        lastFrame: { bytes: JPEG_BYTES, mimeType: "image/jpeg", ext: "jpg" },
      }),
    ).rejects.toThrow(/starting image/i);

    await createGeminiVideo(endpoint, {
      model: "veo-2.0-generate-001",
      prompt: "square video",
      aspectRatio: "1:1",
    });
    expect(seenAspectRatio).toBeUndefined();

    await createGeminiVideo(endpoint, {
      model: "veo-2.0-generate-001",
      prompt: "portrait video",
      aspectRatio: "9:16",
    });
    expect(seenAspectRatio).toBe("9:16");
  });

  test("safeFetchDownload times out stalled downloads", async () => {
    const server = serve(() => new Promise<Response>(() => {}));
    await expect(
      safeFetchDownload(`http://127.0.0.1:${server.port}/hang`, {
        authHeaders: {},
        endpointOrigin: `http://127.0.0.1:${server.port}`,
        maxBytes: 1024,
        timeoutMs: 80,
      }),
    ).rejects.toThrow();
  });

  test("discoverOpenAIModels discovers video_upscale models via capabilities and fallback patterns", async () => {
    let payload: unknown = {
      data: [
        {
          id: "flashvsr-plus",
          capabilities: {
            image_upscale: true,
            video_upscale: true,
            video_generation: false,
            upscale_max_frames: 64,
            upscale_max_clip_side: 1024,
            upscale_clip_size_multiple: 128,
          },
        },
        {
          id: "seedvr2-3b",
          capabilities: {
            image_generation: false,
            image_upscale: true,
            video_generation: false,
            video_upscale: true,
          },
        },
        {
          id: "kandinsky-6.0-vsr",
          capabilities: {
            video_generation: false,
            video_upscale: true,
          },
        },
      ],
    };
    const server = serve(() => Response.json(payload));
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" };

    const viaCaps = await discoverOpenAIModels(endpoint, "shared");
    expect(viaCaps.map((m) => ({ id: m.id, kinds: m.kinds, videoGen: m.capabilities.videoGeneration, videoUpscale: m.capabilities.videoUpscale, imageUpscale: m.capabilities.imageUpscale }))).toEqual([
      { id: "flashvsr-plus", kinds: ["image", "video"], videoGen: false, videoUpscale: true, imageUpscale: true },
      { id: "seedvr2-3b", kinds: ["image", "video"], videoGen: false, videoUpscale: true, imageUpscale: true },
      { id: "kandinsky-6.0-vsr", kinds: ["video"], videoGen: false, videoUpscale: true, imageUpscale: undefined },
    ]);
    expect(viaCaps[0]!.capabilities.upscaleMaxFrames).toBe(64);
    expect(viaCaps[0]!.capabilities.upscaleMaxClipSide).toBe(1024);
    expect(viaCaps[0]!.capabilities.upscaleClipSizeMultiple).toBe(128);

    // Fallback name-pattern path (no capabilities field)
    payload = {
      data: [
        { id: "flashvsr-plus" },
        { id: "seedvr2-3b" },
        { id: "kandinsky-6.0-vsr" },
        { id: "kandinsky-6.0-imagesr" },
        { id: "kandinsky6-imagesr" },
        { id: "kandinsky-imagesr" },
      ],
    };
    const viaNames = await discoverOpenAIModels(endpoint, "shared");
    expect(viaNames.find((m) => m.id === "flashvsr-plus")).toMatchObject({
      kinds: ["image", "video"],
      capabilities: { imageUpscale: true, videoUpscale: true },
    });
    expect(viaNames.find((m) => m.id === "flashvsr-plus")!.capabilities.videoGeneration).toBeUndefined();
    expect(viaNames.find((m) => m.id === "flashvsr-plus")!.capabilities.imageGeneration).toBeUndefined();
    expect(viaNames.find((m) => m.id === "seedvr2-3b")).toMatchObject({
      kinds: ["image", "video"],
      capabilities: { imageUpscale: true, videoUpscale: true },
    });
    expect(viaNames.find((m) => m.id === "kandinsky-6.0-vsr")).toMatchObject({
      kinds: ["image", "video"],
      capabilities: { imageUpscale: true, videoUpscale: true },
    });
    for (const imageOnlyId of ["kandinsky-6.0-imagesr", "kandinsky6-imagesr", "kandinsky-imagesr"]) {
      expect(viaNames.find((m) => m.id === imageOnlyId)).toMatchObject({
        kinds: ["image"],
        capabilities: { imageUpscale: true },
      });
      expect(viaNames.find((m) => m.id === imageOnlyId)!.capabilities.videoUpscale).toBeUndefined();
    }
  });

  test("upscaleOpenAIVideo sends multipart restoration request and validates format and scale", async () => {
    const seenForms: FormData[] = [];
    const server = serve(async (req) => {
      expect(req.method).toBe("POST");
      expect(new URL(req.url).pathname).toBe("/v1/videos");
      expect(req.headers.get("content-type")).toContain("multipart/form-data");
      seenForms.push(await req.formData());
      return Response.json({ id: "upscale-job-1", status: "queued", progress: 0, seconds: 4, size: "2048x1152" });
    });
    const endpoint: MediaProviderEndpoint = { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "sk-test" };

    // Rejects WebM and invalid scale values before calling the server.
    await expect(
      upscaleOpenAIVideo(endpoint, {
        model: "flashvsr-plus",
        video: { bytes: WEBM_BYTES, mimeType: "video/webm", ext: "webm" },
      }),
    ).rejects.toThrow(/MP4 or MOV/i);
    await expect(
      upscaleOpenAIVideo(endpoint, {
        model: "flashvsr-plus",
        video: { bytes: MP4_BYTES, mimeType: "video/mp4", ext: "mp4" },
        scale: 8,
      }),
    ).rejects.toThrow(/1, 2, or 4/);
    await expect(
      upscaleOpenAIVideo(endpoint, {
        model: "flashvsr-plus",
        video: { bytes: MP4_BYTES, mimeType: "video/mp4", ext: "mp4" },
        scale: 3,
      }),
    ).rejects.toThrow(/1, 2, or 4/);
    expect(seenForms).toHaveLength(0);

    // Accepts MP4 with optional scale, size, seed and omits forbidden fields.
    const mp4Job = await upscaleOpenAIVideo(endpoint, {
      model: "flashvsr-plus",
      video: { bytes: MP4_BYTES, mimeType: "video/mp4", ext: "mp4" },
      scale: 2,
      size: "1280x720",
      seed: 42,
    });
    expect(mp4Job).toEqual({ id: "upscale-job-1", status: "queued", progress: 0, seconds: 4, size: "2048x1152", error: null });
    const f1 = seenForms[0]!;
    expect(f1.get("model")).toBe("flashvsr-plus");
    expect(f1.get("input_reference")).toBeInstanceOf(File);
    expect(f1.get("scale")).toBe("2");
    expect(f1.get("size")).toBe("1280x720");
    expect(f1.get("seed")).toBe("42");
    for (const forbidden of [
      "prompt",
      "seconds",
      "target",
      "num_inference_steps",
      "guidance_scale",
      "negative_prompt",
      "decoder",
      "latent_upscale",
      "sampler",
      "outscale",
    ]) {
      expect(f1.has(forbidden)).toBe(false);
    }

    // Accepts MOV cleanly.
    await upscaleOpenAIVideo(endpoint, {
      model: "seedvr2-3b",
      video: { bytes: MOV_BYTES, mimeType: "video/quicktime", ext: "mov" },
    });
    expect(seenForms[1]!.get("model")).toBe("seedvr2-3b");
    expect((seenForms[1]!.get("input_reference") as File).name).toBe("input.mov");
    expect(seenForms[1]!.has("scale")).toBe(false);
  });
});
