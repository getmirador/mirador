import { useContext, useEffect, useRef, useState } from "react";
import type { MediaShapeFormat } from "../shared/media-gen.ts";
import { CanvasShown } from "./Canvas.tsx";
import { t } from "./i18n/index.ts";

export interface Media3DViewerProps {
  url: string;
  format: MediaShapeFormat;
  label: string;
  byteSize?: number | null;
}

interface MeshStats {
  triangles: number;
  vertices: number;
}

const MATERIAL_TEXTURE_KEYS = ["map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap"] as const;

const formatBytes = (bytes: number | null | undefined): string | null => {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const isDarkTheme = (): boolean => {
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  if (scheme === "dark") return true;
  if (scheme === "light") return false;
  return document.documentElement.dataset.theme === "dark" || window.matchMedia?.("(prefers-color-scheme: dark)").matches === true;
};

const themeBackgroundHex = (): number => (isDarkTheme() ? 0x16181c : 0xf4f5f7);

function disposeMaterialWithTextures(mat: import("three").Material, disposedTextures: Set<import("three").Texture>): void {
  for (const key of MATERIAL_TEXTURE_KEYS) {
    const texture = mat[key];
    if (texture && !disposedTextures.has(texture)) {
      disposedTextures.add(texture);
      texture.dispose();
    }
  }
  mat.dispose();
}

/** Interactive Three.js 3D mesh viewer with dynamic addon loading, on-demand rendering, theme awareness, and graceful fallback. */
export function Media3DViewer(props: Media3DViewerProps) {
  const shown = useContext(CanvasShown);
  // Browsers keep only 8 to 16 WebGL contexts per page, so a hidden canvas gives its own back.
  if (!shown) return <div className="media-3d-viewer" data-shape-format={props.format} />;
  return <MeshViewer key={`${props.format}:${props.url}`} {...props} />;
}

function MeshViewer({ url, format, label, byteSize }: Media3DViewerProps) {
  const words = t.media.viewer;
  const hostRef = useRef<HTMLDivElement>(null);
  const resetViewRef = useRef<(() => void) | null>(null);
  const setWireframeRef = useRef<((enabled: boolean) => void) | null>(null);
  const setAutoRotateRef = useRef<((enabled: boolean) => void) | null>(null);

  const [wireframe, setWireframe] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const wireframeRef = useRef(wireframe);
  const autoRotateRef = useRef(autoRotate);
  wireframeRef.current = wireframe;
  autoRotateRef.current = autoRotate;

  const [loading, setLoading] = useState(true);
  const [fallbackError, setFallbackError] = useState<string | null>(null);
  const [stats, setStats] = useState<MeshStats | null>(null);

  useEffect(() => {
    setWireframeRef.current?.(wireframe);
  }, [wireframe]);

  useEffect(() => {
    setAutoRotateRef.current?.(autoRotate);
  }, [autoRotate]);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let cancelled = false;
    let contextLost = false;
    let rafId = 0;
    let isIntersecting = true;
    let interacting = false;
    let resizeObserver: ResizeObserver | null = null;
    let intersectionObserver: IntersectionObserver | null = null;
    let themeObserver: MutationObserver | null = null;
    let mediaQuery: MediaQueryList | null = null;
    let onMediaChange: (() => void) | null = null;
    let onVisibilityChange: (() => void) | null = null;
    let onContextLost: ((event: Event) => void) | null = null;
    let onControlsChange: (() => void) | null = null;
    let onControlsStart: (() => void) | null = null;
    let onControlsEnd: (() => void) | null = null;

    let canvasEl: HTMLCanvasElement | null = null;
    let renderer: import("three").WebGLRenderer | null = null;
    let controls: import("three/examples/jsm/controls/OrbitControls.js").OrbitControls | null = null;
    let scene: import("three").Scene | null = null;
    const ownedGeometries: import("three").BufferGeometry[] = [];
    const ownedMaterials: import("three").Material[] = [];
    const disposedTextures = new Set<import("three").Texture>();

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    setLoading(true);
    setFallbackError(null);
    setStats(null);

    const mount = async () => {
      try {
        // Probe WebGL2 on a throwaway canvas so Three's renderer always receives a clean canvas.
        const probeCanvas = document.createElement("canvas");
        const probe = probeCanvas.getContext("webgl2");
        if (!probe) {
          throw new Error(words.webglUnavailable);
        }
        probe.getExtension("WEBGL_lose_context")?.loseContext();

        const [THREE, { OrbitControls }] = await Promise.all([
          import("three"),
          import("three/examples/jsm/controls/OrbitControls.js"),
        ]);
        if (cancelled) return;

        const canvas = document.createElement("canvas");
        canvasEl = canvas;

        scene = new THREE.Scene();
        scene.background = new THREE.Color(themeBackgroundHex());

        const width = Math.max(container.clientWidth, 1);
        const height = Math.max(container.clientHeight, 1);
        const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 1000);
        camera.position.set(2.2, 1.6, 2.2);

        renderer = new THREE.WebGLRenderer({ canvas, alpha: false, antialias: true, powerPreference: "default" });
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(width, height, false);
        canvas.className = "media-3d-canvas";

        onContextLost = (event: Event) => {
          event.preventDefault();
          contextLost = true;
          stopLoop();
          if (!cancelled) {
            setLoading(false);
            setFallbackError(words.webglUnavailable);
          }
        };
        canvas.addEventListener("webglcontextlost", onContextLost, false);

        container.replaceChildren(canvas);

        controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        controls.autoRotate = autoRotateRef.current;
        controls.autoRotateSpeed = 1.6;

        const hemi = new THREE.HemisphereLight(0xffffff, 0x6b7280, 1.15);
        const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
        keyLight.position.set(4, 6, 4);
        const rimLight = new THREE.DirectionalLight(0xdbeafe, 0.65);
        rimLight.position.set(-4, 3, -5);
        scene.add(hemi, keyLight, rimLight);

        const isVisible = () =>
          !cancelled &&
          !contextLost &&
          isIntersecting &&
          !document.hidden &&
          container.clientWidth > 0 &&
          container.clientHeight > 0;

        const renderNow = () => {
          if (!isVisible() || !renderer || !scene) return;
          renderer.render(scene, camera);
        };

        const tick = () => {
          rafId = 0;
          if (!isVisible() || !controls || !renderer || !scene) return;
          const changed = controls.update();
          if (changed || autoRotateRef.current) {
            renderer.render(scene, camera);
          }
          if (autoRotateRef.current || interacting || changed) {
            rafId = requestAnimationFrame(tick);
          }
        };

        const ensureLoop = () => {
          if (rafId || !isVisible() || !controls) return;
          if (autoRotateRef.current || interacting) {
            rafId = requestAnimationFrame(tick);
          }
        };

        const updateTheme = () => {
          if (!scene) return;
          scene.background = new THREE.Color(themeBackgroundHex());
          renderNow();
        };
        themeObserver = new MutationObserver(updateTheme);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
        if (typeof window.matchMedia === "function") {
          mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
          onMediaChange = updateTheme;
          mediaQuery.addEventListener("change", onMediaChange);
        }

        const makeClayMaterial = (hasVertexColors: boolean) => {
          const mat = new THREE.MeshStandardMaterial({
            color: hasVertexColors ? 0xffffff : 0xcbd5e1,
            roughness: 0.62,
            metalness: 0.08,
            vertexColors: hasVertexColors,
            wireframe: wireframeRef.current,
          });
          ownedMaterials.push(mat);
          return mat;
        };

        let root: import("three").Object3D;
        if (format === "glb") {
          const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
          if (cancelled) return;
          const gltf = await new GLTFLoader().loadAsync(url);
          if (cancelled) return;
          const gltfMaterials = gltf.parser?.json?.materials;
          const glbHasMaterials = Array.isArray(gltfMaterials) && gltfMaterials.length > 0;
          root = gltf.scene;
          root.traverse((obj) => {
            if (!("isMesh" in obj)) return;
            const mesh = obj as import("three").Mesh;
            ownedGeometries.push(mesh.geometry);
            if (!mesh.geometry.attributes.normal) mesh.geometry.computeVertexNormals();
            const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
            const hasVertexColors = Boolean(mesh.geometry.attributes.color);
            const shouldReplace = (mat: import("three").Material) =>
              !glbHasMaterials || (!mat.map && typeof mat.metalness === "number" && mat.metalness >= 0.9 && !mat.envMap);
            if (mats.length === 0) {
              mesh.material = makeClayMaterial(hasVertexColors);
            } else {
              const nextMats = mats.map((mat) => {
                if (shouldReplace(mat)) {
                  disposeMaterialWithTextures(mat, disposedTextures);
                  return makeClayMaterial(hasVertexColors);
                }
                ownedMaterials.push(mat);
                if ("wireframe" in mat) mat.wireframe = wireframeRef.current;
                return mat;
              });
              mesh.material = Array.isArray(mesh.material) ? nextMats : nextMats[0]!;
            }
          });
        } else if (format === "obj") {
          const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
          if (cancelled) return;
          root = await new OBJLoader().loadAsync(url);
          if (cancelled) return;
          root.traverse((obj) => {
            if (!("isMesh" in obj)) return;
            const mesh = obj as import("three").Mesh;
            ownedGeometries.push(mesh.geometry);
            if (!mesh.geometry.attributes.normal) mesh.geometry.computeVertexNormals();
            mesh.material = makeClayMaterial(Boolean(mesh.geometry.attributes.color));
          });
        } else if (format === "ply") {
          const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
          if (cancelled) return;
          const geometry = await new PLYLoader().loadAsync(url);
          if (cancelled) return;
          ownedGeometries.push(geometry);
          if (!geometry.attributes.normal) geometry.computeVertexNormals();
          root = new THREE.Mesh(geometry, makeClayMaterial(Boolean(geometry.attributes.color)));
        } else {
          const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
          if (cancelled) return;
          const geometry = await new STLLoader().loadAsync(url);
          if (cancelled) return;
          ownedGeometries.push(geometry);
          if (!geometry.attributes.normal) geometry.computeVertexNormals();
          root = new THREE.Mesh(geometry, makeClayMaterial(Boolean(geometry.attributes.color)));
        }

        if (cancelled) return;

        // Re-apply latest toggle refs in case the user clicked them while the mesh was loading.
        for (const mat of ownedMaterials) {
          if ("wireframe" in mat) mat.wireframe = wireframeRef.current;
        }
        controls.autoRotate = autoRotateRef.current;

        let triangles = 0;
        let vertices = 0;
        root.traverse((obj) => {
          if (!("isMesh" in obj)) return;
          const mesh = obj as import("three").Mesh;
          const posCount = mesh.geometry.attributes.position?.count ?? 0;
          vertices += posCount;
          if (mesh.geometry.index) {
            triangles += Math.floor(mesh.geometry.index.count / 3);
          } else {
            triangles += Math.floor(posCount / 3);
          }
        });
        setStats({ triangles, vertices });

        scene.add(root);

        // Center and fit the mesh into view.
        const box = new THREE.Box3().setFromObject(root);
        let defaultDistance = 3;
        if (!box.isEmpty()) {
          const center = box.getCenter(new THREE.Vector3());
          const size = box.getSize(new THREE.Vector3());
          root.position.sub(center);
          const maxDim = Math.max(size.x, size.y, size.z, 0.001);
          const fovRad = (camera.fov * Math.PI) / 180;
          defaultDistance = Math.max((maxDim / (2 * Math.tan(fovRad / 2))) * 1.65, 0.1);
          camera.near = Math.max(defaultDistance / 200, 0.001);
          camera.far = Math.max(defaultDistance * 40, 100);
          camera.updateProjectionMatrix();
          controls.minDistance = Math.max(maxDim * 0.25, 0.02);
          controls.maxDistance = Math.max(maxDim * 12, 20);
        }

        onControlsChange = () => {
          renderNow();
        };
        onControlsStart = () => {
          interacting = true;
          ensureLoop();
        };
        onControlsEnd = () => {
          interacting = false;
          if (!rafId && isVisible() && controls) {
            rafId = requestAnimationFrame(tick);
          }
        };
        controls.addEventListener("change", onControlsChange);
        controls.addEventListener("start", onControlsStart);
        controls.addEventListener("end", onControlsEnd);

        const resetView = () => {
          if (!controls) return;
          controls.target.set(0, 0, 0);
          const d = defaultDistance * 0.65;
          camera.position.set(d, d * 0.72, d);
          camera.lookAt(0, 0, 0);
          controls.update();
          renderNow();
        };
        resetView();
        resetViewRef.current = resetView;

        setWireframeRef.current = (enabled: boolean) => {
          for (const mat of ownedMaterials) {
            if ("wireframe" in mat) mat.wireframe = enabled;
          }
          renderNow();
        };
        setAutoRotateRef.current = (enabled: boolean) => {
          if (!controls) return;
          controls.autoRotate = enabled;
          if (enabled) {
            ensureLoop();
          } else if (!interacting) {
            stopLoop();
            renderNow();
          }
        };

        const handleResize = () => {
          if (!renderer || !container) return;
          const nextW = Math.max(container.clientWidth, 1);
          const nextH = Math.max(container.clientHeight, 1);
          camera.aspect = nextW / nextH;
          camera.updateProjectionMatrix();
          renderer.setSize(nextW, nextH, false);
          renderNow();
        };
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(handleResize);
          resizeObserver.observe(container);
        }

        if (typeof IntersectionObserver !== "undefined") {
          intersectionObserver = new IntersectionObserver((entries) => {
            isIntersecting = entries.some((entry) => entry.isIntersecting);
            if (isIntersecting && !document.hidden) {
              renderNow();
              ensureLoop();
            } else {
              stopLoop();
            }
          });
          intersectionObserver.observe(container);
        }

        onVisibilityChange = () => {
          if (!document.hidden && isIntersecting) {
            renderNow();
            ensureLoop();
          } else {
            stopLoop();
          }
        };
        document.addEventListener("visibilitychange", onVisibilityChange);

        setLoading(false);
        renderNow();
        ensureLoop();
      } catch (error) {
        if (cancelled) return;
        setLoading(false);
        setFallbackError(error instanceof Error ? error.message : String(error));
      }
    };

    void mount();

    return () => {
      cancelled = true;
      resetViewRef.current = null;
      setWireframeRef.current = null;
      setAutoRotateRef.current = null;
      stopLoop();
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      themeObserver?.disconnect();
      if (mediaQuery && onMediaChange) mediaQuery.removeEventListener("change", onMediaChange);
      if (onVisibilityChange) document.removeEventListener("visibilitychange", onVisibilityChange);
      if (canvasEl && onContextLost) canvasEl.removeEventListener("webglcontextlost", onContextLost, false);
      if (controls) {
        if (onControlsChange) controls.removeEventListener("change", onControlsChange);
        if (onControlsStart) controls.removeEventListener("start", onControlsStart);
        if (onControlsEnd) controls.removeEventListener("end", onControlsEnd);
        controls.dispose();
      }
      for (const geo of ownedGeometries) geo.dispose();
      for (const mat of ownedMaterials) disposeMaterialWithTextures(mat, disposedTextures);
      if (renderer) {
        renderer.dispose();
        renderer.forceContextLoss();
      }
      container.replaceChildren();
    };
  }, [url, format, words.webglUnavailable]);

  const formattedSize = formatBytes(byteSize);

  if (fallbackError) {
    return (
      <div className="media-3d-fallback" role="img" aria-label={label}>
        <span className="media-3d-fallback-icon" aria-hidden="true">◇</span>
        <div className="media-3d-fallback-meta">
          <span className="media-canvas-chip">{format.toUpperCase()}</span>
          {formattedSize && <span className="media-canvas-chip">{formattedSize}</span>}
        </div>
        <p className="media-3d-fallback-note">{words.fallbackNote}</p>
      </div>
    );
  }

  return (
    <div className="media-3d-viewer" data-shape-format={format} aria-label={label}>
      <div ref={hostRef} className="media-3d-viewport" />
      {loading && <div className="media-3d-loading">{words.loading}</div>}
      <div className="media-3d-controls">
        <button
          type="button"
          className={`media-3d-ctrl${wireframe ? " active" : ""}`}
          aria-pressed={wireframe}
          onClick={() => setWireframe((on) => !on)}
        >
          {words.wireframe}
        </button>
        <button
          type="button"
          className={`media-3d-ctrl${autoRotate ? " active" : ""}`}
          aria-pressed={autoRotate}
          onClick={() => setAutoRotate((on) => !on)}
        >
          {words.autoRotate}
        </button>
        <button type="button" className="media-3d-ctrl" onClick={() => resetViewRef.current?.()}>
          {words.resetView}
        </button>
      </div>
      {stats && (
        <div className="media-3d-stats">
          {format.toUpperCase()} · {stats.triangles.toLocaleString()} {words.triangles} · {stats.vertices.toLocaleString()} {words.vertices}
          {formattedSize ? ` · ${formattedSize}` : ""}
        </div>
      )}
    </div>
  );
}
