import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import type { Volume3D } from '../dicom/dicomEngine';

export type VolumeRenderMode = 'mip' | 'iso' | 'aip';
export type MeshShadingMode = 'solid' | 'wireframe' | 'xray';

export interface Viewer3DSettings {
  mode: VolumeRenderMode;
  threshold: number; // 0..1
  opacity: number; // 0.1..2.0
  zScale: number; // 0.5..3.0
  clipX: number; // 0..1
  clipY: number; // 0..1
  clipZ: number; // 0..1
  autoRotate: boolean;
  meshShading: MeshShadingMode;
}

export interface MeshStats {
  triangles: number;
  widthMm: number;
  heightMm: number;
  depthMm: number;
}

const VOLUME_VERT = /* glsl */ `
varying vec3 vOrigin;
varying vec3 vDirection;
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vOrigin = vec3(inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz;
  vDirection = position - vOrigin;
  gl_Position = projectionMatrix * mvPosition;
}
`;

const VOLUME_FRAG = /* glsl */ `
precision highp float;
precision highp sampler3D;

uniform sampler3D uVolume;
uniform float uThreshold;
uniform float uOpacity;
uniform int uMode; // 0 = MIP, 1 = Isosurface, 2 = AIP
uniform vec3 uClipMax;

varying vec3 vOrigin;
varying vec3 vDirection;

vec2 hitBox(vec3 orig, vec3 dir) {
  const vec3 boxMin = vec3(-0.5);
  const vec3 boxMax = vec3(0.5);
  vec3 invDir = 1.0 / dir;
  vec3 tminTmp = (boxMin - orig) * invDir;
  vec3 tmaxTmp = (boxMax - orig) * invDir;
  vec3 tmin = min(tminTmp, tmaxTmp);
  vec3 tmax = max(tminTmp, tmaxTmp);
  float t0 = max(tmin.x, max(tmin.y, tmin.z));
  float t1 = min(tmax.x, min(tmax.y, tmax.z));
  return vec2(t0, t1);
}

vec3 estimateNormal(vec3 p) {
  float eps = 0.01;
  float dx = texture(uVolume, p + vec3(eps, 0.0, 0.0)).r - texture(uVolume, p - vec3(eps, 0.0, 0.0)).r;
  float dy = texture(uVolume, p + vec3(0.0, eps, 0.0)).r - texture(uVolume, p - vec3(0.0, eps, 0.0)).r;
  float dz = texture(uVolume, p + vec3(0.0, 0.0, eps)).r - texture(uVolume, p - vec3(0.0, 0.0, eps)).r;
  return normalize(vec3(dx, dy, dz) + vec3(1e-5));
}

void main() {
  vec3 rayDir = normalize(vDirection);
  vec2 bounds = hitBox(vOrigin, rayDir);
  if (bounds.x > bounds.y) discard;
  bounds.x = max(bounds.x, 0.0);

  const int MAX_STEPS = 128;
  float stepSize = (bounds.y - bounds.x) / float(MAX_STEPS);
  vec3 p = vOrigin + bounds.x * rayDir;

  float maxVal = 0.0;
  float sumVal = 0.0;
  float samples = 0.0;
  vec4 finalColor = vec4(0.0);

  for (int i = 0; i < MAX_STEPS; i++) {
    vec3 uvw = p + 0.5;
    if (uvw.x >= 0.0 && uvw.y >= 0.0 && uvw.z >= 0.0 &&
        uvw.x <= uClipMax.x && uvw.y <= uClipMax.y && uvw.z <= uClipMax.z) {
      float val = texture(uVolume, uvw).r;

      if (uMode == 0) {
        if (val > maxVal) maxVal = val;
      } else if (uMode == 2) {
        sumVal += val;
        samples += 1.0;
      } else if (uMode == 1) {
        if (val >= uThreshold) {
          vec3 n = estimateNormal(uvw);
          vec3 lightDir = normalize(vec3(0.6, 0.8, 0.7));
          float diff = max(abs(dot(n, lightDir)), 0.15);
          vec3 base = mix(vec3(0.83, 0.33, 0.0), vec3(0.96, 0.94, 0.90), smoothstep(uThreshold, 1.0, val));
          vec3 shaded = base * (0.28 + 0.78 * diff);
          finalColor = vec4(shaded, clamp(uOpacity, 0.2, 1.0));
          break;
        }
      }
    }
    p += rayDir * stepSize;
  }

  if (uMode == 0) {
    float v = smoothstep(uThreshold * 0.65, 1.0, maxVal);
    vec3 col = mix(vec3(0.0), vec3(0.95, 0.62, 0.12), smoothstep(0.0, 0.55, v));
    col = mix(col, vec3(1.0, 0.98, 0.94), smoothstep(0.55, 1.0, v));
    finalColor = vec4(col, clamp(v * uOpacity, 0.0, 1.0));
  } else if (uMode == 2) {
    float avg = (samples > 0.0 ? sumVal / samples : 0.0) * 1.9 * uOpacity;
    vec3 col = vec3(avg * 0.95, avg * 0.92, avg * 0.88);
    finalColor = vec4(col, clamp(avg, 0.0, 1.0));
  }

  if (finalColor.a < 0.01) discard;
  gl_FragColor = finalColor;
}
`;

export class Viewer3D {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private volumeMesh: THREE.Mesh | null = null;
  private volumeMaterial: THREE.ShaderMaterial | null = null;
  private volumeTexture: THREE.Data3DTexture | null = null;
  private activeMeshGroup: THREE.Group | null = null;
  private resizeObserver: ResizeObserver;
  private rafId = 0;
  private baseScale = new THREE.Vector3(1, 1, 1);
  private settings: Viewer3DSettings = {
    mode: 'mip',
    threshold: 0.28,
    opacity: 1.0,
    zScale: 1.0,
    clipX: 1,
    clipY: 1,
    clipZ: 1,
    autoRotate: false,
    meshShading: 'solid',
  };

  constructor(container: HTMLElement) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x000000, 1);
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();

    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.05, 50);
    this.camera.position.set(1.6, 1.15, 1.85);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 0.4;
    this.controls.maxDistance = 8;

    // Subtle studio lighting for STL/OBJ meshes
    const hemi = new THREE.HemisphereLight(0xfff5eb, 0x222222, 0.85);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 1.35);
    key.position.set(2.5, 3.2, 2.0);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xf39c12, 0.55);
    rim.position.set(-2.5, -1.2, -2.0);
    this.scene.add(rim);

    // Subtle reference grid
    const grid = new THREE.GridHelper(2.2, 11, 0x333333, 0x1a1a1a);
    grid.position.y = -0.68;
    this.scene.add(grid);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
    this.animate();
  }

  public destroy(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.clearObjects();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  public resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  public getSettings(): Viewer3DSettings {
    return { ...this.settings };
  }

  public updateSettings(patch: Partial<Viewer3DSettings>): void {
    this.settings = { ...this.settings, ...patch };
    this.controls.autoRotate = this.settings.autoRotate;
    this.controls.autoRotateSpeed = 1.4;

    if (this.volumeMaterial) {
      this.volumeMaterial.uniforms.uThreshold.value = this.settings.threshold;
      this.volumeMaterial.uniforms.uOpacity.value = this.settings.opacity;
      this.volumeMaterial.uniforms.uMode.value =
        this.settings.mode === 'mip' ? 0 : this.settings.mode === 'iso' ? 1 : 2;
      this.volumeMaterial.uniforms.uClipMax.value.set(
        this.settings.clipX,
        this.settings.clipY,
        this.settings.clipZ
      );
    }
    if (this.volumeMesh) {
      this.volumeMesh.scale.set(
        this.baseScale.x,
        this.baseScale.y,
        this.baseScale.z * this.settings.zScale
      );
    }
    if (this.activeMeshGroup) {
      this.applyMeshShading(this.settings.meshShading);
    }
  }

  public resetCamera(): void {
    this.camera.position.set(1.6, 1.15, 1.85);
    this.controls.target.set(0, 0, 0);
    this.controls.update();
  }

  public exportPng(): string {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }

  public loadVolume(vol: Volume3D): boolean {
    this.clearObjects();
    if (!this.renderer.capabilities.isWebGL2) {
      return false;
    }

    const texData = new Uint8Array(new ArrayBuffer(vol.normalized.byteLength));
    texData.set(vol.normalized);
    const texture = new THREE.Data3DTexture(texData, vol.width, vol.height, vol.depth);
    texture.format = THREE.RedFormat;
    texture.type = THREE.UnsignedByteType;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.unpackAlignment = 1;
    texture.needsUpdate = true;
    this.volumeTexture = texture;

    const physX = vol.width * vol.spacingX;
    const physY = vol.height * vol.spacingY;
    const physZ = Math.max(vol.depth * vol.spacingZ, physX * 0.08);
    const maxDim = Math.max(physX, physY, physZ, 1);
    this.baseScale.set(physX / maxDim, physY / maxDim, physZ / maxDim);

    const material = new THREE.ShaderMaterial({
      vertexShader: VOLUME_VERT,
      fragmentShader: VOLUME_FRAG,
      transparent: true,
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uVolume: { value: texture },
        uThreshold: { value: this.settings.threshold },
        uOpacity: { value: this.settings.opacity },
        uMode: { value: this.settings.mode === 'mip' ? 0 : this.settings.mode === 'iso' ? 1 : 2 },
        uClipMax: { value: new THREE.Vector3(this.settings.clipX, this.settings.clipY, this.settings.clipZ) },
      },
    });
    this.volumeMaterial = material;

    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mesh = new THREE.Mesh(geo, material);
    mesh.scale.set(
      this.baseScale.x,
      this.baseScale.y,
      this.baseScale.z * this.settings.zScale
    );
    // Rotate so axial Z points upward visually
    mesh.rotation.x = -Math.PI / 2;
    this.volumeMesh = mesh;
    this.scene.add(mesh);
    this.resetCamera();
    return true;
  }

  public loadMeshFromBuffer(buffer: ArrayBuffer, kind: 'stl' | 'obj'): MeshStats {
    this.clearObjects();
    const group = new THREE.Group();
    let triangles = 0;

    if (kind === 'stl') {
      const loader = new STLLoader();
      const geometry = loader.parse(buffer);
      geometry.computeVertexNormals();
      triangles = geometry.index
        ? geometry.index.count / 3
        : (geometry.attributes.position?.count || 0) / 3;
      const mat = this.createMeshMaterial(this.settings.meshShading);
      group.add(new THREE.Mesh(geometry, mat));
    } else {
      const loader = new OBJLoader();
      const text = new TextDecoder().decode(buffer);
      const parsed = loader.parse(text);
      parsed.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.computeVertexNormals();
          triangles += child.geometry.index
            ? child.geometry.index.count / 3
            : (child.geometry.attributes.position?.count || 0) / 3;
          child.material = this.createMeshMaterial(this.settings.meshShading);
        }
      });
      group.add(parsed);
    }

    const box = new THREE.Box3().setFromObject(group);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 1e-4);
    const normScale = 1.25 / maxDim;

    group.position.sub(center).multiplyScalar(normScale);
    group.scale.setScalar(normScale);

    this.activeMeshGroup = group;
    this.scene.add(group);
    this.resetCamera();

    return {
      triangles: Math.round(triangles),
      widthMm: Number(size.x.toFixed(1)),
      heightMm: Number(size.y.toFixed(1)),
      depthMm: Number(size.z.toFixed(1)),
    };
  }

  private createMeshMaterial(mode: MeshShadingMode): THREE.Material {
    if (mode === 'wireframe') {
      return new THREE.MeshStandardMaterial({
        color: 0xf39c12,
        wireframe: true,
        roughness: 0.4,
      });
    }
    if (mode === 'xray') {
      return new THREE.MeshStandardMaterial({
        color: 0xd35400,
        transparent: true,
        opacity: 0.35,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
    }
    return new THREE.MeshStandardMaterial({
      color: 0xe5e5e5,
      metalness: 0.12,
      roughness: 0.38,
    });
  }

  private applyMeshShading(mode: MeshShadingMode): void {
    if (!this.activeMeshGroup) return;
    this.activeMeshGroup.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        if (Array.isArray(child.material)) {
          child.material.forEach((m) => m.dispose());
        } else {
          child.material.dispose();
        }
        child.material = this.createMeshMaterial(mode);
      }
    });
  }

  private clearObjects(): void {
    if (this.volumeMesh) {
      this.scene.remove(this.volumeMesh);
      this.volumeMesh.geometry.dispose();
      this.volumeMesh = null;
    }
    if (this.volumeMaterial) {
      this.volumeMaterial.dispose();
      this.volumeMaterial = null;
    }
    if (this.volumeTexture) {
      this.volumeTexture.dispose();
      this.volumeTexture = null;
    }
    if (this.activeMeshGroup) {
      this.scene.remove(this.activeMeshGroup);
      this.activeMeshGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
          else child.material.dispose();
        }
      });
      this.activeMeshGroup = null;
    }
  }

  private animate = (): void => {
    this.rafId = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };
}
