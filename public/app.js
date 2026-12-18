import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { loadGNMModel, eulerYXZToAxisAngle } from '/gnm-solver.js?v=1';
import {
  extractIbug68FromMediaPipe,
  mapBlendshapesToGNM,
  extractHeadPoseFromLandmarks,
  sampleArtworkTone,
  detectTongueFromVideo,
} from '/mediapipe-bridge.js?v=1';
import {
  CURATED_ARTWORKS,
  inferMaterialPreset,
  generateLocalCharacterReply,
} from '/met-catalog.js?v=1';
import { SpeechLipSyncController } from '/speech-lipsync.js?v=1';

// ---------------------------------------------------------------------------
// Global State
// ---------------------------------------------------------------------------
let solver = null;
let scene, camera, renderer, controls;
let sharedGeo, skinMesh, innerMesh, corneaMesh, plinthGroup;
let skinMat, innerMat, corneaMat;
let colorAttr, uvAttr, frontMaskAttr;
let projectedTexture = null;
let skinShaderUniforms = {
  uArtworkMap: { value: null },
  uTexBlend: { value: 0.92 },
  uHasTexture: { value: 0.0 },
};

let currentArtwork = CURATED_ARTWORKS[0];
let currentList = CURATED_ARTWORKS;
let chatHistory = [];

let targetIdentity = null;
let displayIdentity = null;
let sculptStrength = 1.05;

let targetExpression = null;
let smoothedExpression = null;
let jointRotations = new Float32Array(12);
const headTranslation = new Float32Array(3);

let targetPose = { pitch: 0, yaw: 0, roll: 0, gazePitch: 0, gazeYaw: 0, tx: 0, ty: 0 };
let smoothedPose = { pitch: 0, yaw: 0, roll: 0, gazePitch: 0, gazeYaw: 0, tx: 0, ty: 0 };

let currentMode = 'talk';           // 'talk' | 'eyecontact' | 'puppet'
let currentSurface = 'projected';   // 'projected' | 'marble' | 'bronze' | 'terracotta' | 'living' | 'wireframe'
let sampledBaseHex = '#d8d0c3';
let texBlendValue = 0.92;

// Speech & AI
const lipSync = new SpeechLipSyncController();
let geminiKey = sessionStorage.getItem('living_met_gemini_key') || '';
let speechRecognition = null;
let isListeningMic = false;

// Pointer eye-contact fallback (when webcam is off)
let pointerNorm = { x: 0, y: 0 };

// MediaPipe & Webcam state
let mpModule = null;
let imageLandmarker = null;
let videoLandmarker = null;
let webcamStream = null;
let webcamActive = false;
let lastVideoTime = -1;

// Natural idle blink
let nextBlinkTime = performance.now() + 2800;
let blinkStartTime = -1;

// ---------------------------------------------------------------------------
// DOM References
// ---------------------------------------------------------------------------
const el = {
  container: document.getElementById('canvas-container'),
  artworkList: document.getElementById('artwork-list'),
  galleryHeading: document.getElementById('gallery-heading'),
  btnResetGallery: document.getElementById('btn-reset-gallery'),
  metSearchForm: document.getElementById('met-search-form'),
  metSearchInput: document.getElementById('met-search-input'),
  customArtInput: document.getElementById('custom-art-input'),

  placardThumb: document.getElementById('placard-thumb'),
  placardTitle: document.getElementById('placard-title'),
  placardMeta: document.getElementById('placard-meta'),
  placardLink: document.getElementById('placard-link'),

  stageStatus: document.getElementById('stage-status'),
  statusText: document.getElementById('status-text'),
  stageOverlay: document.getElementById('stage-overlay'),
  overlayTitle: document.getElementById('overlay-title'),
  overlayFill: document.getElementById('overlay-bar-fill'),
  overlaySub: document.getElementById('overlay-sub'),
  toast: document.getElementById('toast'),

  webcamPip: document.getElementById('webcam-pip'),
  webcamVideo: document.getElementById('webcam-video'),
  pipModeLabel: document.getElementById('pip-mode-label'),
  btnStopCam: document.getElementById('btn-stop-cam'),

  speechCaption: document.getElementById('speech-caption'),
  starterRow: document.getElementById('starter-row'),
  talkForm: document.getElementById('talk-form'),
  talkInput: document.getElementById('talk-input'),
  btnMic: document.getElementById('btn-mic'),
  btnAsk: document.getElementById('btn-ask'),
  btnRecite: document.getElementById('btn-recite'),
  btnStopSpeech: document.getElementById('btn-stop-speech'),

  fitReadout: document.getElementById('fit-readout'),
  sliderTexBlend: document.getElementById('slider-tex-blend'),
  valTexBlend: document.getElementById('val-tex-blend'),
  sliderSculptStrength: document.getElementById('slider-sculpt-strength'),
  valSculptStrength: document.getElementById('val-sculpt-strength'),

  voiceSelect: document.getElementById('voice-select'),
  btnMute: document.getElementById('btn-mute'),
  btnGreet: document.getElementById('btn-greet'),
  btnExportObj: document.getElementById('btn-export-obj'),
  aiModeTag: document.getElementById('ai-mode-tag'),
  geminiKeyInput: document.getElementById('gemini-key-input'),
  btnSaveKey: document.getElementById('btn-save-key'),
};

let toastTimer = null;
function showToast(msg, ms = 3400) {
  el.toast.textContent = msg;
  el.toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('visible'), ms);
}

function setStatus(text, cls = '') {
  el.statusText.textContent = text;
  el.stageStatus.classList.remove('live', 'speaking');
  if (cls) el.stageStatus.classList.add(cls);
}

function proxyImgUrl(url) {
  if (!url) return '';
  if (url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('/')) return url;
  return `/api/met/image?url=${encodeURIComponent(url)}`;
}

// ---------------------------------------------------------------------------
// Three.js Museum Pedestal Scene + Custom Artwork Projection Shader
// ---------------------------------------------------------------------------
function initThreeScene() {
  scene = new THREE.Scene();

  const w = el.container.clientWidth || window.innerWidth;
  const h = el.container.clientHeight || window.innerHeight;
  camera = new THREE.PerspectiveCamera(32, w / h, 0.05, 10);
  camera.position.set(0, 0.275, 0.64);

  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(w, h);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  el.container.appendChild(renderer.domElement);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.255, 0.02);
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.minDistance = 0.34;
  controls.maxDistance = 1.3;
  controls.maxPolarAngle = Math.PI * 0.68;
  controls.minPolarAngle = Math.PI * 0.22;
  controls.update();

  // Museum gallery spotlighting (warm overhead gallery spot + cool skylight fill + sculptural rim)
  const hemi = new THREE.HemisphereLight(0xfff4e4, 0x24211c, 0.7);
  scene.add(hemi);

  const gallerySpot = new THREE.DirectionalLight(0xfff1dc, 2.35);
  gallerySpot.position.set(0.75, 1.25, 1.35);
  scene.add(gallerySpot);

  const fillLight = new THREE.DirectionalLight(0xc4d4ea, 0.72);
  fillLight.position.set(-1.1, 0.35, 0.75);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0xf6d39c, 1.35);
  rimLight.position.set(-0.25, 0.9, -1.2);
  scene.add(rimLight);

  // Subtle classical limestone display plinth under the bust neck
  plinthGroup = new THREE.Group();
  const plinthMat = new THREE.MeshStandardMaterial({
    color: 0x252320,
    roughness: 0.84,
    metalness: 0.08,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: 0xb9965c,
    roughness: 0.42,
    metalness: 0.6,
  });

  const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.086, 0.095, 0.022, 48), plinthMat);
  cap.position.set(0, 0.056, -0.004);
  const brassRing = new THREE.Mesh(new THREE.TorusGeometry(0.089, 0.0022, 12, 64), trimMat);
  brassRing.rotation.x = Math.PI / 2;
  brassRing.position.set(0, 0.065, -0.004);
  const column = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.084, 0.14, 48), plinthMat);
  column.position.set(0, -0.025, -0.004);

  plinthGroup.add(cap, brassRing, column);
  scene.add(plinthGroup);

  window.addEventListener('resize', onResize);
  el.container.addEventListener('pointermove', (e) => {
    const rect = el.container.getBoundingClientRect();
    pointerNorm.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNorm.y = ((e.clientY - rect.top) / rect.height) * 2 - 1;
  });
}

function onResize() {
  if (!renderer || !camera) return;
  const w = el.container.clientWidth;
  const h = el.container.clientHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}

function buildGNMMeshes() {
  const V = solver.numVertices;
  const initVerts = solver.evaluate(displayIdentity, smoothedExpression, jointRotations, headTranslation);
  const initNormals = solver.computeNormals(initVerts);

  const posAttr = new THREE.BufferAttribute(initVerts, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  const normAttr = new THREE.BufferAttribute(initNormals, 3);
  normAttr.setUsage(THREE.DynamicDrawUsage);
  colorAttr = new THREE.BufferAttribute(new Float32Array(V * 3), 3);
  uvAttr = new THREE.BufferAttribute(new Float32Array(V * 2), 2);
  frontMaskAttr = new THREE.BufferAttribute(new Float32Array(V), 1);

  const skinGeo = new THREE.BufferGeometry();
  skinGeo.setAttribute('position', posAttr);
  skinGeo.setAttribute('normal', normAttr);
  skinGeo.setAttribute('color', colorAttr);
  skinGeo.setAttribute('uv', uvAttr);
  skinGeo.setAttribute('aFrontMask', frontMaskAttr);
  skinGeo.setIndex(new THREE.BufferAttribute(solver.skinTriangles, 1));
  sharedGeo = skinGeo;

  const innerGeo = new THREE.BufferGeometry();
  innerGeo.setAttribute('position', posAttr);
  innerGeo.setAttribute('normal', normAttr);
  innerGeo.setAttribute('color', colorAttr);
  innerGeo.setIndex(new THREE.BufferAttribute(solver.innerTriangles, 1));

  const corneaGeo = new THREE.BufferGeometry();
  corneaGeo.setAttribute('position', posAttr);
  corneaGeo.setAttribute('normal', normAttr);
  corneaGeo.setIndex(new THREE.BufferAttribute(solver.corneaTriangles, 1));

  // Physical material with clean fragment hook that seamlessly blends the projected
  // Met artwork texture across the face into the sculpted stone/bronze/canvas back of head!
  skinMat = new THREE.MeshPhysicalMaterial({
    vertexColors: true,
    roughness: 0.48,
    metalness: 0.04,
    clearcoat: 0.12,
    clearcoatRoughness: 0.55,
  });

  skinMat.onBeforeCompile = (shader) => {
    shader.uniforms.uArtworkMap = skinShaderUniforms.uArtworkMap;
    shader.uniforms.uTexBlend = skinShaderUniforms.uTexBlend;
    shader.uniforms.uHasTexture = skinShaderUniforms.uHasTexture;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aFrontMask;\nvarying float vFrontMask;\nvarying vec2 vArtUv;'
      )
      .replace(
        '#include <uv_vertex>',
        '#include <uv_vertex>\nvFrontMask = aFrontMask;\nvArtUv = uv;'
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform sampler2D uArtworkMap;\nuniform float uTexBlend;\nuniform float uHasTexture;\nvarying float vFrontMask;\nvarying vec2 vArtUv;'
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if (uHasTexture > 0.5) {
          vec4 artCol = texture2D(uArtworkMap, vArtUv);
          float w = clamp(vFrontMask * uTexBlend, 0.0, 1.0);
          diffuseColor.rgb = mix(diffuseColor.rgb, artCol.rgb, w);
        }`
      );
  };

  innerMat = new THREE.MeshPhysicalMaterial({
    vertexColors: true,
    roughness: 0.35,
    metalness: 0.04,
    clearcoat: 0.35,
    clearcoatRoughness: 0.25,
  });

  corneaMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0.05,
    metalness: 0.0,
    transparent: true,
    opacity: 0.16,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    depthWrite: false,
  });

  skinMesh = new THREE.Mesh(skinGeo, skinMat);
  innerMesh = new THREE.Mesh(innerGeo, innerMat);
  corneaMesh = new THREE.Mesh(corneaGeo, corneaMat);

  skinMesh.frustumCulled = false;
  innerMesh.frustumCulled = false;
  corneaMesh.frustumCulled = false;

  scene.add(innerMesh);
  scene.add(corneaMesh);
  scene.add(skinMesh);

  applySurfaceStyle(currentSurface);
}

function hexToLinear(hex) {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
}

function updateVertexColorsAndMaterial() {
  if (!solver || !colorAttr || !skinMat) return;
  const parts = solver.partIds;
  const arr = colorAttr.array;
  const V = solver.numVertices;

  const preset = currentSurface === 'projected'
    ? (currentArtwork?.materialPreset || inferMaterialPreset(currentArtwork?.medium, currentArtwork?.classification))
    : currentSurface;

  let baseHex = sampledBaseHex;
  let roughness = 0.48;
  let metalness = 0.04;
  let clearcoat = 0.12;
  let isSculptural = preset === 'marble' || preset === 'bronze' || preset === 'terracotta';

  if (currentSurface === 'marble') {
    baseHex = '#ddd6c8';
    roughness = 0.34;
    metalness = 0.02;
    clearcoat = 0.22;
  } else if (currentSurface === 'bronze') {
    baseHex = '#564738';
    roughness = 0.32;
    metalness = 0.72;
    clearcoat = 0.25;
  } else if (currentSurface === 'terracotta') {
    baseHex = '#b57452';
    roughness = 0.76;
    metalness = 0.02;
    clearcoat = 0.04;
  } else if (currentSurface === 'living') {
    baseHex = '#dfb494';
    roughness = 0.54;
    metalness = 0.0;
    clearcoat = 0.08;
    isSculptural = false;
  } else if (currentSurface === 'projected') {
    if (preset === 'marble') {
      roughness = 0.38; metalness = 0.02; clearcoat = 0.18;
    } else if (preset === 'bronze') {
      roughness = 0.34; metalness = 0.55; clearcoat = 0.22;
    } else if (preset === 'terracotta') {
      roughness = 0.74; metalness = 0.02; clearcoat = 0.04;
    } else {
      roughness = 0.58; metalness = 0.0; clearcoat = 0.1;
    }
  }

  const base = hexToLinear(baseHex);
  const darkCavity = [base[0] * 0.14, base[1] * 0.11, base[2] * 0.11];

  for (let v = 0; v < V; v++) {
    const p = parts[v];
    const i3 = v * 3;
    let rgb;

    if (isSculptural && currentSurface !== 'living') {
      // Harmonious carved marble / bronze / terracotta eyes, teeth & tongue!
      if (p === 2) rgb = [Math.min(1, base[0] * 1.08), Math.min(1, base[1] * 1.08), Math.min(1, base[2] * 1.08)];
      else if (p === 3) rgb = [base[0] * 0.72, base[1] * 0.72, base[2] * 0.72];
      else if (p === 4) rgb = [base[0] * 0.42, base[1] * 0.42, base[2] * 0.42];
      else if (p === 6) rgb = [Math.min(1, base[0] * 1.05), Math.min(1, base[1] * 1.04), Math.min(1, base[2] * 1.01)];
      else if (p === 7 || p === 8) rgb = [base[0] * 0.65, base[1] * 0.58, base[2] * 0.56];
      else if (p === 9) rgb = darkCavity;
      else rgb = base;
    } else {
      // Natural living / oil portrait interior anatomy
      const lip = [Math.min(1, base[0] * 0.92 + 0.13), base[1] * 0.62, base[2] * 0.62];
      if (p === 1) rgb = lip;
      else if (p === 2) rgb = [0.91, 0.89, 0.86];
      else if (p === 3) rgb = [0.24, 0.17, 0.11];
      else if (p === 4) rgb = [0.02, 0.02, 0.025];
      else if (p === 6) rgb = [0.91, 0.88, 0.80];
      else if (p === 7) rgb = [0.72, 0.32, 0.34];
      else if (p === 8) rgb = [0.70, 0.28, 0.30];
      else if (p === 9) rgb = [0.12, 0.05, 0.06];
      else rgb = base;
    }

    arr[i3] = rgb[0];
    arr[i3 + 1] = rgb[1];
    arr[i3 + 2] = rgb[2];
  }
  colorAttr.needsUpdate = true;

  const isWire = currentSurface === 'wireframe';
  skinMat.wireframe = isWire;
  innerMat.wireframe = isWire;
  skinMat.roughness = roughness;
  skinMat.metalness = metalness;
  skinMat.clearcoat = clearcoat;
  innerMat.roughness = Math.max(0.24, roughness * 0.85);
  innerMat.metalness = metalness * 0.7;
  corneaMesh.visible = !isWire && !isSculptural;

  const useTex = currentSurface === 'projected' && projectedTexture !== null;
  skinShaderUniforms.uHasTexture.value = useTex ? 1.0 : 0.0;
  skinShaderUniforms.uTexBlend.value = texBlendValue;
}

function applySurfaceStyle(surface) {
  currentSurface = surface;
  document.querySelectorAll('.surface-btn').forEach((b) => {
    b.classList.toggle('selected', b.dataset.surface === surface);
  });
  updateVertexColorsAndMaterial();
}

// ---------------------------------------------------------------------------
// MediaPipe Loading & Artwork-to-GNM-v4 Reconstruction
// ---------------------------------------------------------------------------
async function ensureMediaPipe() {
  if (mpModule) return mpModule;
  mpModule = await import('/vendor/mediapipe/vision_bundle.mjs');
  return mpModule;
}

async function getImageLandmarker() {
  if (imageLandmarker) return imageLandmarker;
  const { FilesetResolver, FaceLandmarker } = await ensureMediaPipe();
  const fileset = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
  imageLandmarker = await FaceLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: '/models/face_landmarker.task',
      delegate: 'GPU',
    },
    runningMode: 'IMAGE',
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
    minFaceDetectionConfidence: 0.25,
    minFacePresenceConfidence: 0.25,
  });
  return imageLandmarker;
}

async function getVideoLandmarker() {
  if (videoLandmarker) return videoLandmarker;
  const { FilesetResolver, FaceLandmarker } = await ensureMediaPipe();
  const fileset = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
  videoLandmarker = await FaceLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: '/models/face_landmarker.task',
      delegate: 'GPU',
    },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
  return videoLandmarker;
}

function setOverlay(show, title = '', sub = '', pct = 50) {
  if (show) {
    el.overlayTitle.textContent = title;
    el.overlaySub.textContent = sub;
    el.overlayFill.style.width = `${Math.round(pct)}%`;
    el.stageOverlay.classList.remove('done');
  } else {
    el.stageOverlay.classList.add('done');
  }
}

async function loadArtworkInto3D(artwork, autoGreet = true) {
  currentArtwork = artwork;
  chatHistory = [];
  lipSync.stop();

  // Update Museum Placard & Gallery highlight
  const imgSrc = proxyImgUrl(artwork.primaryImageSmall || artwork.primaryImage);
  el.placardThumb.src = imgSrc;
  el.placardTitle.textContent = artwork.title;
  const metaBits = [artwork.artistDisplayName || artwork.culture, artwork.objectDate, artwork.medium].filter(Boolean);
  el.placardMeta.textContent = metaBits.join(' · ') || 'The Metropolitan Museum of Art';
  el.placardLink.href = artwork.objectURL || `https://www.metmuseum.org/art/collection/search/${artwork.objectID || ''}`;
  el.placardLink.style.display = artwork.objectID ? 'inline-block' : 'none';
  el.talkInput.placeholder = `Ask ${artwork.shortTitle || artwork.title} a question, or type a line to recite...`;

  renderStarterChips(artwork);
  highlightSelectedCard(artwork.objectID);

  setOverlay(true, `Sculpting ${artwork.shortTitle || artwork.title}`, 'Fetching high-resolution Met photograph...', 25);
  setStatus('Sculpting 3D head...');

  try {
    // 1. Load artwork photograph through same-origin Met proxy (CORS-safe for WebGL & MediaPipe)
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = imgSrc;
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Could not load artwork image'));
    });

    setOverlay(true, `Sculpting ${artwork.shortTitle || artwork.title}`, 'Detecting 3D facial landmarks on artwork...', 55);
    const landmarker = await getImageLandmarker();
    const res = landmarker.detect(img);
    const landmarks = res.faceLandmarks?.[0];

    if (landmarks) {
      setOverlay(true, `Sculpting ${artwork.shortTitle || artwork.title}`, 'Fitting GNM-v4 geometry & projecting artwork surface...', 82);
      const aspect = img.naturalWidth / img.naturalHeight;
      const pts68 = extractIbug68FromMediaPipe(landmarks, aspect);
      const { identity, rmsMm, alignment } = solver.fitIdentityFromLandmarks68(pts68);
      targetIdentity.set(identity);

      // Sample true material tone from artwork
      sampledBaseHex = sampleArtworkTone(img, landmarks);

      // Build clean WebGL CanvasTexture from artwork photo
      const texCanvas = document.createElement('canvas');
      const maxDim = 1024;
      const scaleImg = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      texCanvas.width = Math.max(64, Math.round(img.naturalWidth * scaleImg));
      texCanvas.height = Math.max(64, Math.round(img.naturalHeight * scaleImg));
      texCanvas.getContext('2d').drawImage(img, 0, 0, texCanvas.width, texCanvas.height);

      if (projectedTexture) projectedTexture.dispose();
      projectedTexture = new THREE.CanvasTexture(texCanvas);
      projectedTexture.colorSpace = THREE.SRGBColorSpace;
      projectedTexture.needsUpdate = true;
      skinShaderUniforms.uArtworkMap.value = projectedTexture;

      // Project inverse-Procrustes UVs & smooth front face blend mask
      const { uvs, frontMask } = solver.computeArtworkUVsAndMask(identity, alignment, aspect);
      uvAttr.array.set(uvs);
      uvAttr.needsUpdate = true;
      frontMaskAttr.array.set(frontMask);
      frontMaskAttr.needsUpdate = true;

      el.fitReadout.textContent = `${rmsMm.toFixed(1)} mm fit`;
      currentSurface = 'projected';
      applySurfaceStyle('projected');
      showToast(`Reconstructed ${artwork.shortTitle || artwork.title} in 3D!`);
    } else {
      // Fallback if an obscure/profile sculpture couldn't yield frontal landmarks
      targetIdentity.set(solver.generateNewIdentity(null, 0.55));
      sampledBaseHex = artwork.materialPreset === 'bronze' ? '#564738' : '#d6cfc2';
      if (projectedTexture) { projectedTexture.dispose(); projectedTexture = null; }
      skinShaderUniforms.uArtworkMap.value = null;
      skinShaderUniforms.uHasTexture.value = 0.0;
      el.fitReadout.textContent = 'Sculpt fallback';
      const fallbackMat = artwork.materialPreset || inferMaterialPreset(artwork.medium, artwork.classification);
      applySurfaceStyle(fallbackMat === 'oil' ? 'marble' : fallbackMat);
      showToast('Face angle was too oblique for photo projection—built sculpted bust instead.', 4500);
    }

    setOverlay(false);
    setStatus('Ready to talk');

    if (autoGreet) {
      const greeting = artwork.greeting || `Greetings! I am ${artwork.title}, from The Metropolitan Museum of Art. Ask me anything about my history!`;
      lipSync.speak(greeting, { voice: artwork.voice, mood: 'warm' });
    }
  } catch (err) {
    console.error('Artwork reconstruction error:', err);
    setOverlay(false);
    setStatus('Ready');
    showToast('Could not load that artwork image. Try another sculpture or portrait.', 4200);
  }
}

// ---------------------------------------------------------------------------
// Gallery Rendering & Live Met Search
// ---------------------------------------------------------------------------
function renderGallery(items, heading = 'Curated Masterpieces', showReset = false) {
  currentList = items;
  el.galleryHeading.textContent = heading;
  el.btnResetGallery.hidden = !showReset;
  el.artworkList.innerHTML = '';

  if (!items.length) {
    el.artworkList.innerHTML = '<p class="helper-note" style="padding:12px;">No public-domain artworks with images matched that search. Try "marble head", "portrait bust", or "Rembrandt".</p>';
    return;
  }

  for (const art of items) {
    const btn = document.createElement('button');
    btn.className = 'art-card' + (currentArtwork && art.objectID === currentArtwork.objectID ? ' selected' : '');
    btn.dataset.id = String(art.objectID || '');
    const preset = art.materialPreset || inferMaterialPreset(art.medium, art.classification);
    const sub = art.subtitle || [art.artistDisplayName || art.culture, art.objectDate].filter(Boolean).join(' · ') || 'The Met';
    btn.innerHTML = `
      <img class="art-thumb" src="${proxyImgUrl(art.primaryImageSmall)}" alt="" loading="lazy" />
      <div class="art-meta">
        <div class="art-card-title">${escapeHtml(art.shortTitle || art.title)}</div>
        <div class="art-card-sub">${escapeHtml(sub)}</div>
        <span class="art-card-tag">${escapeHtml(preset)}</span>
      </div>
    `;
    btn.addEventListener('click', () => loadArtworkInto3D(art, true));
    el.artworkList.appendChild(btn);
  }
}

function highlightSelectedCard(objectID) {
  el.artworkList.querySelectorAll('.art-card').forEach((c) => {
    c.classList.toggle('selected', c.dataset.id === String(objectID || ''));
  });
}

function renderStarterChips(artwork) {
  el.starterRow.innerHTML = '';
  const starters = artwork.starters || [
    'Who created you?',
    'What are you made of?',
    'Tell me about your era',
  ];
  for (const q of starters) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'starter-chip';
    chip.textContent = q;
    chip.addEventListener('click', () => askArtwork(q));
    el.starterRow.appendChild(chip);
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function handleMetSearch(e) {
  e.preventDefault();
  const q = el.metSearchInput.value.trim();
  if (!q) {
    renderGallery(CURATED_ARTWORKS, 'Curated Masterpieces', false);
    return;
  }
  el.galleryHeading.textContent = 'Searching The Met...';
  el.artworkList.innerHTML = '<p class="helper-note" style="padding:12px;">Searching The Metropolitan Museum of Art Open Access collection...</p>';

  try {
    const r = await fetch(`/api/met/search?q=${encodeURIComponent(q)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const enriched = (data.items || []).map((o) => ({
      ...o,
      shortTitle: o.title.length > 38 ? o.title.slice(0, 36) + '…' : o.title,
      materialPreset: inferMaterialPreset(o.medium, o.classification),
      voice: {
        pitch: /woman|queen|goddess|girl|lady|athena|hatshepsut/i.test(o.title) ? 1.06 : 0.9,
        rate: 0.95,
        preferFemale: /woman|queen|goddess|girl|lady|athena|hatshepsut/i.test(o.title),
      },
    }));
    renderGallery(enriched, `Met Results (${data.total || enriched.length})`, true);
  } catch (err) {
    console.error('Met search failed:', err);
    showToast('Met search failed. Showing curated gallery instead.');
    renderGallery(CURATED_ARTWORKS, 'Curated Masterpieces', false);
  }
}

function handleCustomArtUpload(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const blobUrl = URL.createObjectURL(file);
  const customArt = {
    objectID: Date.now(),
    title: file.name.replace(/\.[^.]+$/, ''),
    shortTitle: file.name.replace(/\.[^.]+$/, ''),
    culture: 'Uploaded Artwork',
    objectDate: 'Custom Image',
    medium: 'Uploaded Portrait / Sculpture',
    primaryImageSmall: blobUrl,
    materialPreset: 'oil',
    voice: { pitch: 0.98, rate: 0.96, preferFemale: false },
    greeting: `Hello! You just brought "${file.name.replace(/\.[^.]+$/, '')}" to life in 3D. Ask me something or type any line and click Recite!`,
  };
  loadArtworkInto3D(customArt, true);
}

// ---------------------------------------------------------------------------
// Conversation (Built-in Character Engine + Optional Live Gemini 2.5 Flash)
// ---------------------------------------------------------------------------
async function askArtwork(questionText) {
  const q = String(questionText || '').trim();
  if (!q || !currentArtwork) return;

  el.talkInput.value = '';
  setStatus('Thinking...', 'speaking');
  el.speechCaption.textContent = `“${q}”`;
  el.speechCaption.classList.remove('hidden');

  if (geminiKey) {
    try {
      const r = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Gemini-Key': geminiKey,
        },
        body: JSON.stringify({
          artwork: currentArtwork,
          message: q,
          history: chatHistory,
        }),
      });
      if (r.ok) {
        const data = await r.json();
        chatHistory.push({ role: 'user', text: q });
        chatHistory.push({ role: 'model', text: data.reply });
        if (chatHistory.length > 10) chatHistory = chatHistory.slice(-10);
        lipSync.speak(data.reply, { voice: currentArtwork.voice, mood: data.mood || 'warm' });
        return;
      } else {
        showToast('Gemini key rejected or rate-limited — falling back to built-in curator voice.');
      }
    } catch {
      showToast('Could not reach Gemini — using built-in curator voice.');
    }
  }

  const local = generateLocalCharacterReply(currentArtwork, q);
  lipSync.speak(local.reply, { voice: currentArtwork.voice, mood: local.mood });
}

function toggleMicrophone() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    showToast('Voice microphone requires Chrome, Edge, or Safari — you can type your question below!', 4200);
    return;
  }
  if (isListeningMic && speechRecognition) {
    speechRecognition.stop();
    return;
  }
  lipSync.stop();
  speechRecognition = new SR();
  speechRecognition.lang = 'en-US';
  speechRecognition.interimResults = false;
  speechRecognition.maxAlternatives = 1;

  speechRecognition.onstart = () => {
    isListeningMic = true;
    el.btnMic.classList.add('listening');
    setStatus('Listening...', 'live');
  };
  speechRecognition.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript;
    if (transcript) askArtwork(transcript);
  };
  speechRecognition.onerror = (ev) => {
    showToast(`Mic error: ${ev.error || 'unavailable'}`);
  };
  speechRecognition.onend = () => {
    isListeningMic = false;
    el.btnMic.classList.remove('listening');
    if (!lipSync.speaking) setStatus(webcamActive ? 'Webcam active' : 'Ready to talk', webcamActive ? 'live' : '');
  };
  speechRecognition.start();
}

// ---------------------------------------------------------------------------
// Webcam Modes: Eye-Contact Tracking & Live Puppeteering
// ---------------------------------------------------------------------------
async function setInteractionMode(mode) {
  currentMode = mode;
  document.querySelectorAll('.mode-btn').forEach((b) => {
    b.classList.toggle('selected', b.dataset.mode === mode);
  });

  if (mode === 'talk') {
    stopWebcam();
    setStatus(lipSync.speaking ? 'Speaking' : 'Ready to talk', lipSync.speaking ? 'speaking' : '');
    return;
  }

  el.pipModeLabel.textContent = mode === 'eyecontact' ? 'Eye Contact' : 'Live Puppet';
  if (mode === 'puppet') lipSync.stop();

  if (!webcamActive) {
    await startWebcam();
  } else {
    setStatus(mode === 'eyecontact' ? 'Eye-contact live' : 'Puppet live', 'live');
  }
}

async function startWebcam() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Camera unavailable in this browser.');
    setInteractionMode('talk');
    return;
  }
  setStatus('Starting camera...');
  try {
    const [stream] = await Promise.all([
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 360 } },
        audio: false,
      }),
      getVideoLandmarker(),
    ]);
    webcamStream = stream;
    el.webcamVideo.srcObject = stream;
    await el.webcamVideo.play();
    webcamActive = true;
    lastVideoTime = -1;
    el.webcamPip.classList.remove('hidden');
    setStatus(currentMode === 'eyecontact' ? 'Eye-contact live' : 'Puppet live', 'live');
    showToast(
      currentMode === 'eyecontact'
        ? 'Move around—the sculpture now tracks your position and maintains eye contact!'
        : 'Puppet mode active—your live face & tongue now animate this artwork!',
      4000
    );
  } catch {
    showToast('Camera permission denied or unavailable.');
    setInteractionMode('talk');
  }
}

function stopWebcam() {
  if (webcamStream) {
    webcamStream.getTracks().forEach((t) => t.stop());
    webcamStream = null;
  }
  el.webcamVideo.srcObject = null;
  webcamActive = false;
  el.webcamPip.classList.add('hidden');
}

function processWebcamFrame(now) {
  if (!webcamActive || !videoLandmarker || el.webcamVideo.readyState < 2) return;
  const vTime = el.webcamVideo.currentTime;
  if (vTime === lastVideoTime) return;
  lastVideoTime = vTime;

  const result = videoLandmarker.detectForVideo(el.webcamVideo, now);
  const landmarks = result.faceLandmarks?.[0];
  if (!landmarks) return;

  if (currentMode === 'eyecontact') {
    // Track viewer's face position (mirrored) so the statue turns & gazes straight at the user!
    const nose = landmarks[1];
    const viewX = -(nose.x - 0.5) * 2.0; // -1 left .. +1 right
    const viewY = -(nose.y - 0.5) * 2.0; // -1 down .. +1 up
    targetPose.yaw = Math.max(-0.48, Math.min(0.48, viewX * 0.45));
    targetPose.pitch = Math.max(-0.28, Math.min(0.28, -viewY * 0.28));
    targetPose.roll = 0;
    targetPose.gazeYaw = Math.max(-0.32, Math.min(0.32, viewX * 0.35));
    targetPose.gazePitch = Math.max(-0.22, Math.min(0.22, -viewY * 0.22));
    targetPose.tx = 0;
    targetPose.ty = 0;
    return;
  }

  if (currentMode === 'puppet') {
    let gaze = { gazePitch: 0, gazeYaw: 0 };
    let jawOpenScore = 0;
    if (result.faceBlendshapes?.[0]?.categories) {
      const cats = result.faceBlendshapes[0].categories;
      for (let i = 0; i < cats.length; i++) {
        if (cats[i].categoryName === 'jawOpen') { jawOpenScore = cats[i].score; break; }
      }
      gaze = mapBlendshapesToGNM(cats, solver.expressionIndex, targetExpression, true, 1.05);

      const tongue = detectTongueFromVideo(el.webcamVideo, landmarks, jawOpenScore, true, 1.05);
      const setExpr = (n, v) => { const idx = solver.expressionIndex.get(n); if (idx !== undefined) targetExpression[idx] = v; };
      setExpr('tongue_out', tongue.out);
      setExpr('tongue_left', tongue.left);
      setExpr('tongue_right', tongue.right);
      setExpr('tongue_up', tongue.up);
      setExpr('tongue_down', tongue.down);
      if (tongue.out > 0.2) {
        const jIdx = solver.expressionIndex.get('jaw_drop');
        if (jIdx !== undefined) targetExpression[jIdx] = Math.max(targetExpression[jIdx], tongue.out * 0.42);
      }
    }
    const aspect = (el.webcamVideo.videoWidth || 480) / (el.webcamVideo.videoHeight || 360);
    const pose = extractHeadPoseFromLandmarks(landmarks, aspect, true);
    targetPose.pitch = pose.pitch;
    targetPose.yaw = pose.yaw;
    targetPose.roll = pose.roll;
    targetPose.tx = pose.tx;
    targetPose.ty = pose.ty;
    targetPose.gazePitch = gaze.gazePitch;
    targetPose.gazeYaw = gaze.gazeYaw;
  }
}

// ---------------------------------------------------------------------------
// Main 60 FPS Studio Animation Loop
// ---------------------------------------------------------------------------
function animate(now) {
  requestAnimationFrame(animate);
  if (!solver) return;

  processWebcamFrame(now);

  // Smoothly morph identity into the selected Met artwork
  for (let k = 0; k < solver.numIdentity; k++) {
    const goal = targetIdentity[k] * sculptStrength;
    displayIdentity[k] += (goal - displayIdentity[k]) * 0.12;
  }

  // Expressions & gestures
  if (currentMode !== 'puppet') {
    const gesture = lipSync.sampleFrame(now, solver.expressionIndex, targetExpression);

    // Periodic lifelike blink
    if (now > nextBlinkTime) {
      blinkStartTime = now;
      nextBlinkTime = now + 2900 + Math.random() * 2600;
    }
    if (blinkStartTime > 0) {
      const dt = (now - blinkStartTime) / 165;
      if (dt < 1.0) {
        const b = Math.sin(dt * Math.PI);
        const lIdx = solver.expressionIndex.get('eyes_closed_l');
        const rIdx = solver.expressionIndex.get('eyes_closed_r');
        if (lIdx !== undefined) targetExpression[lIdx] = Math.max(targetExpression[lIdx], b);
        if (rIdx !== undefined) targetExpression[rIdx] = Math.max(targetExpression[rIdx], b);
      } else {
        blinkStartTime = -1;
      }
    }

    if (currentMode === 'talk') {
      // Subtle pointer eye-contact + organic speaking nods/breathing
      const idleYaw = Math.sin(now * 0.00048) * 0.05 + pointerNorm.x * 0.14;
      const idlePitch = Math.sin(now * 0.00039) * 0.025 + pointerNorm.y * 0.08;
      targetPose.yaw = idleYaw + gesture.swayYaw;
      targetPose.pitch = idlePitch + gesture.nodPitch;
      targetPose.roll = Math.cos(now * 0.00033) * 0.018 + gesture.tiltRoll;
      targetPose.gazeYaw = pointerNorm.x * 0.16;
      targetPose.gazePitch = pointerNorm.y * 0.1;
      targetPose.tx = 0;
      targetPose.ty = 0;
    } else if (currentMode === 'eyecontact') {
      // Layer subtle speaking nods on top of webcam eye contact
      targetPose.pitch += gesture.nodPitch * 0.5;
      targetPose.roll = gesture.tiltRoll * 0.6;
    }
  }

  const exprAlpha = currentMode === 'puppet' ? 0.55 : 0.42;
  for (let k = 0; k < solver.numExpression; k++) {
    smoothedExpression[k] += (targetExpression[k] - smoothedExpression[k]) * exprAlpha;
  }

  const poseAlpha = currentMode === 'puppet' ? 0.42 : 0.1;
  smoothedPose.pitch += (targetPose.pitch - smoothedPose.pitch) * poseAlpha;
  smoothedPose.yaw += (targetPose.yaw - smoothedPose.yaw) * poseAlpha;
  smoothedPose.roll += (targetPose.roll - smoothedPose.roll) * poseAlpha;
  smoothedPose.gazePitch += (targetPose.gazePitch - smoothedPose.gazePitch) * poseAlpha;
  smoothedPose.gazeYaw += (targetPose.gazeYaw - smoothedPose.gazeYaw) * poseAlpha;
  smoothedPose.tx += (targetPose.tx - smoothedPose.tx) * poseAlpha;
  smoothedPose.ty += (targetPose.ty - smoothedPose.ty) * poseAlpha;

  headTranslation[0] = smoothedPose.tx;
  headTranslation[1] = smoothedPose.ty;
  headTranslation[2] = 0;

  eulerYXZToAxisAngle(smoothedPose.pitch * 0.35, smoothedPose.yaw * 0.35, smoothedPose.roll * 0.35, jointRotations, 0);
  eulerYXZToAxisAngle(smoothedPose.pitch * 0.65, smoothedPose.yaw * 0.65, smoothedPose.roll * 0.65, jointRotations, 3);
  eulerYXZToAxisAngle(smoothedPose.gazePitch, smoothedPose.gazeYaw, 0, jointRotations, 6);
  eulerYXZToAxisAngle(smoothedPose.gazePitch, smoothedPose.gazeYaw, 0, jointRotations, 9);

  solver.evaluate(displayIdentity, smoothedExpression, jointRotations, headTranslation);
  solver.computeNormals();
  sharedGeo.attributes.position.needsUpdate = true;
  sharedGeo.attributes.normal.needsUpdate = true;

  controls.update();
  renderer.render(scene, camera);
}

// ---------------------------------------------------------------------------
// UI Binding & Voice List Population
// ---------------------------------------------------------------------------
function populateVoices() {
  const voices = lipSync.getAvailableVoices();
  if (!voices.length) return;
  const current = el.voiceSelect.value;
  el.voiceSelect.innerHTML = '<option value="">Auto-match artwork voice</option>';
  const enVoices = voices.filter((v) => /^en/i.test(v.lang));
  const list = enVoices.length ? enVoices : voices;
  for (const v of list.slice(0, 30)) {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = `${v.name} (${v.lang})`;
    el.voiceSelect.appendChild(opt);
  }
  el.voiceSelect.value = current;
}

function bindEvents() {
  el.metSearchForm.addEventListener('submit', handleMetSearch);
  el.btnResetGallery.addEventListener('click', () => {
    el.metSearchInput.value = '';
    renderGallery(CURATED_ARTWORKS, 'Curated Masterpieces', false);
  });
  el.customArtInput.addEventListener('change', handleCustomArtUpload);

  el.talkForm.addEventListener('submit', (e) => {
    e.preventDefault();
    askArtwork(el.talkInput.value);
  });

  el.btnRecite.addEventListener('click', () => {
    const txt = el.talkInput.value.trim();
    if (!txt) {
      showToast('Type any line in the box first, then click Recite!');
      return;
    }
    el.talkInput.value = '';
    lipSync.speak(txt, { voice: currentArtwork?.voice, mood: 'warm' });
  });

  el.btnMic.addEventListener('click', toggleMicrophone);
  el.btnStopSpeech.addEventListener('click', () => lipSync.stop());
  el.btnStopCam.addEventListener('click', () => setInteractionMode('talk'));

  lipSync.onStateChange = (isSpeaking, text) => {
    el.btnStopSpeech.hidden = !isSpeaking;
    if (text) {
      el.speechCaption.textContent = `“${text}”`;
      el.speechCaption.classList.remove('hidden');
    }
    if (isSpeaking) {
      setStatus('Speaking', 'speaking');
    } else {
      setStatus(webcamActive ? (currentMode === 'eyecontact' ? 'Eye-contact live' : 'Puppet live') : 'Ready to talk', webcamActive ? 'live' : '');
    }
  };

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setInteractionMode(btn.dataset.mode));
  });

  document.querySelectorAll('.surface-btn').forEach((btn) => {
    btn.addEventListener('click', () => applySurfaceStyle(btn.dataset.surface));
  });

  el.sliderTexBlend.addEventListener('input', () => {
    texBlendValue = Number(el.sliderTexBlend.value) / 100;
    el.valTexBlend.textContent = `${Math.round(texBlendValue * 100)}%`;
    skinShaderUniforms.uTexBlend.value = texBlendValue;
  });

  el.sliderSculptStrength.addEventListener('input', () => {
    sculptStrength = Number(el.sliderSculptStrength.value) / 100;
    el.valSculptStrength.textContent = `${sculptStrength.toFixed(2)}x`;
  });

  el.voiceSelect.addEventListener('change', () => {
    lipSync.selectedVoiceName = el.voiceSelect.value;
  });

  el.btnMute.addEventListener('click', () => {
    lipSync.muted = !lipSync.muted;
    el.btnMute.textContent = lipSync.muted ? 'Muted' : 'Sound On';
    if (lipSync.muted) window.speechSynthesis?.cancel();
  });

  el.btnGreet.addEventListener('click', () => {
    if (!currentArtwork) return;
    const greeting = currentArtwork.greeting || `Greetings! I am ${currentArtwork.title}.`;
    lipSync.speak(greeting, { voice: currentArtwork.voice, mood: 'warm' });
  });

  el.btnExportObj.addEventListener('click', () => {
    if (!solver) return;
    const objText = solver.exportOBJ();
    const blob = new Blob([objText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = (currentArtwork?.shortTitle || 'met-artwork').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    a.href = url;
    a.download = `living-met-${slug}.obj`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Exported living-met-${slug}.obj`);
  });

  // Optional session-only Gemini key
  if (geminiKey) {
    el.geminiKeyInput.value = '••••••••••••';
    el.aiModeTag.textContent = 'Gemini Live';
  }
  el.btnSaveKey.addEventListener('click', () => {
    const raw = el.geminiKeyInput.value.trim();
    if (!raw || raw.startsWith('••')) {
      geminiKey = '';
      sessionStorage.removeItem('living_met_gemini_key');
      el.geminiKeyInput.value = '';
      el.aiModeTag.textContent = 'Curated';
      showToast('Cleared Gemini key — using built-in Met character engine.');
      return;
    }
    geminiKey = raw;
    sessionStorage.setItem('living_met_gemini_key', raw);
    el.geminiKeyInput.value = '••••••••••••';
    el.aiModeTag.textContent = 'Gemini Live';
    showToast('Live Gemini 2.5 Flash enabled for this session!');
  });

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.addEventListener?.('voiceschanged', populateVoices);
    setTimeout(populateVoices, 400);
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function main() {
  initThreeScene();
  renderGallery(CURATED_ARTWORKS, 'Curated Masterpieces', false);
  bindEvents();

  try {
    solver = await loadGNMModel((frac, label) => {
      el.overlayFill.style.width = `${Math.round(frac * 100)}%`;
      el.overlaySub.textContent = label;
    });

    targetIdentity = new Float32Array(solver.numIdentity);
    displayIdentity = new Float32Array(solver.numIdentity);
    targetExpression = new Float32Array(solver.numExpression);
    smoothedExpression = new Float32Array(solver.numExpression);

    buildGNMMeshes();
    requestAnimationFrame(animate);

    // Load the Classical Greek Marble Athlete first (don't auto-play audio until user interacts,
    // since browsers block unmuted TTS before first click — show caption & ready state cleanly!)
    await loadArtworkInto3D(CURATED_ARTWORKS[0], false);
    el.speechCaption.textContent = `“${CURATED_ARTWORKS[0].greeting}”`;
    el.speechCaption.classList.remove('hidden');
  } catch (err) {
    console.error('Living Met bootstrap error:', err);
    el.overlaySub.textContent = `Error: ${err.message}`;
    setStatus('Load failed');
  }
}

main();
