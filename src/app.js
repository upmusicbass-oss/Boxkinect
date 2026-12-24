import { createPunchDetector } from './punch-detector.mjs';

const MODEL_URL = './vendor/mediapipe/pose_landmarker_lite.task';
const WASM_URL = './vendor/mediapipe/wasm';
const VISION_MODULE_URL = '../vendor/mediapipe/vision_bundle.mjs';
const STORAGE_KEYS = {
  stance: 'boxkinect:stance',
  sensitivity: 'boxkinect:sensitivity',
};
const SENSITIVITY_LABELS = {
  high: { badge: 'MAX', name: 'Alta' },
  medium: { badge: 'EQ', name: 'Equilibrada' },
  low: { badge: 'RIG', name: 'Rigorosa' },
};
const LANDMARKS = {
  nose: 0,
  mouthLeft: 9,
  mouthRight: 10,
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
  leftHip: 23,
  rightHip: 24,
};
const DRAW_INDICES = [0, 9, 10, 11, 12, 13, 14, 15, 16, 23, 24];
const TRAIL_LENGTH = 7;
const PUNCH_GLOW_MS = 260;

const elements = {
  video: document.querySelector('#camera'),
  canvas: document.querySelector('#overlay'),
  frame: document.querySelector('#camera-frame'),
  cameraLabel: document.querySelector('#camera-label'),
  guardIndicator: document.querySelector('#guard-indicator'),
  guardText: document.querySelector('#guard-text'),
  sound: document.querySelector('#sound-button'),
  targetFigure: document.querySelector('#target-figure'),
  targetMessage: document.querySelector('#target-message'),
  status: document.querySelector('#status'),
  start: document.querySelector('#start-button'),
  stop: document.querySelector('#stop-button'),
  reset: document.querySelector('#reset-button'),
  stance: document.querySelector('#stance'),
  sensitivity: document.querySelector('#sensitivity'),
  elapsed: document.querySelector('#session-time'),
  total: document.querySelector('#total-count'),
  jab: document.querySelector('#jab-count'),
  cross: document.querySelector('#cross-count'),
  hook: document.querySelector('#hook-count'),
  lastPunch: document.querySelector('#last-punch'),
  lastPunchName: document.querySelector('#last-punch-name'),
};

function readPreference(key, allowedValues, fallback) {
  try {
    const saved = window.localStorage.getItem(key);
    return allowedValues.includes(saved) ? saved : fallback;
  } catch {
    return fallback;
  }
}

function savePreference(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted/private browser contexts.
  }
}

const initialStance = readPreference(STORAGE_KEYS.stance, ['orthodox', 'southpaw'], elements.stance.value);
elements.stance.value = initialStance;

const initialSensitivity = elements.sensitivity
  ? readPreference(STORAGE_KEYS.sensitivity, ['low', 'medium', 'high'], elements.sensitivity.value || 'medium')
  : 'high';
if (elements.sensitivity) {
  elements.sensitivity.value = initialSensitivity;
}

const context = elements.canvas.getContext('2d');
const counts = { jab: 0, cross: 0, hook: 0 };
const punchDetector = createPunchDetector({ sensitivity: initialSensitivity });
let landmarkerPromise;
let landmarker;
let stream;
let animationFrame;
let videoFrameCallbackId;
let sessionStartedAt = 0;
let accumulatedSessionMs = 0;
let sessionTimerId;
let lastVideoTime = -1;
let lastDetectTimestamp = 0;
let punchFlashTimeout;
let audioContext;
let punchNoiseBuffer;
let soundEnabled = true;

// Smoothed overlay state (separate from detector math for crisp, jitter-free rendering).
const smoothedPose = new Map();
const wristTrails = { left: [], right: [] };

function setStatus(message, isError = false) {
  elements.status.textContent = message;
  elements.status.classList.toggle('error', isError);
}

function updateSessionClock() {
  const totalMs = accumulatedSessionMs + (sessionStartedAt ? Date.now() - sessionStartedAt : 0);
  const seconds = Math.max(0, Math.floor(totalMs / 1000));
  elements.elapsed.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function point(landmarks, index, minVisibility = 0.35) {
  const landmark = landmarks?.[index];
  return landmark && (landmark.visibility ?? 1) >= minVisibility ? landmark : null;
}

function resetOverlay() {
  smoothedPose.clear();
  wristTrails.left.length = 0;
  wristTrails.right.length = 0;
  context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
}

function smoothOverlayLandmarks(landmarks) {
  const current = new Map();
  for (const index of DRAW_INDICES) {
    const raw = point(landmarks, index, 0.3);
    if (!raw) {
      smoothedPose.delete(index);
      continue;
    }
    const prev = smoothedPose.get(index);
    if (!prev) {
      const entry = { x: raw.x, y: raw.y, visibility: raw.visibility ?? 1 };
      smoothedPose.set(index, entry);
      current.set(index, entry);
      continue;
    }
    // Adaptive smoothing: steady when slow, snappy when fast.
    const delta = Math.hypot(raw.x - prev.x, raw.y - prev.y);
    const alpha = Math.min(0.92, Math.max(0.28, 0.28 + delta * 14));
    const entry = {
      x: prev.x + (raw.x - prev.x) * alpha,
      y: prev.y + (raw.y - prev.y) * alpha,
      visibility: raw.visibility ?? 1,
    };
    smoothedPose.set(index, entry);
    current.set(index, entry);
  }
  return current;
}

function updateWristTrails(poseMap) {
  for (const [side, index] of [['left', LANDMARKS.leftWrist], ['right', LANDMARKS.rightWrist]]) {
    const wrist = poseMap.get(index);
    const trail = wristTrails[side];
    if (!wrist || wrist.visibility < 0.35) {
      if (trail.length) trail.shift();
      continue;
    }
    trail.push({ x: wrist.x, y: wrist.y });
    if (trail.length > TRAIL_LENGTH) trail.shift();
  }
}

function armStrokeColor(armState, now) {
  if (!armState) return '#d9ff6188';
  if (now - armState.lastPunch <= PUNCH_GLOW_MS) return '#ff704f';
  if (armState.phase === 'armed') return '#d9ff61';
  if (armState.phase === 'recovering') return '#f5f8c2';
  return '#d9ff6188';
}

function drawWristTrail(side, armState, width, height, now) {
  const trail = wristTrails[side];
  if (trail.length < 2) return;
  const isPunching = armState && now - armState.lastPunch <= PUNCH_GLOW_MS;
  const isFast = armState && armState.speed >= 0.75;
  if (!isPunching && !isFast) return;

  context.save();
  context.lineCap = 'round';
  for (let i = 1; i < trail.length; i += 1) {
    const ratio = i / (trail.length - 1);
    context.beginPath();
    context.strokeStyle = isPunching
      ? `rgba(255, 112, 79, ${ratio * 0.7})`
      : `rgba(217, 255, 97, ${ratio * 0.42})`;
    context.lineWidth = Math.max(2, (width / 220) * ratio * (isPunching ? 2.1 : 1.35));
    context.moveTo(trail[i - 1].x * width, trail[i - 1].y * height);
    context.lineTo(trail[i].x * width, trail[i].y * height);
    context.stroke();
  }
  context.restore();
}

function drawSegment(from, to, color, lineWidth, isLowConfidence) {
  if (!from || !to) return;
  context.save();
  context.beginPath();
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.globalAlpha = isLowConfidence ? 0.42 : 0.95;
  if (isLowConfidence) context.setLineDash([lineWidth * 2, lineWidth * 2]);
  context.moveTo(from.x, from.y);
  context.lineTo(to.x, to.y);
  context.stroke();
  context.restore();
}

function drawPose(landmarks, detectorState, now) {
  const width = elements.canvas.width;
  const height = elements.canvas.height;
  context.clearRect(0, 0, width, height);

  const poseMap = smoothOverlayLandmarks(landmarks);
  updateWristTrails(poseMap);

  const baseWidth = Math.max(2.5, width / 250);
  context.lineCap = 'round';

  const toCanvas = (index) => {
    const p = poseMap.get(index);
    return p ? { x: p.x * width, y: p.y * height, visibility: p.visibility } : null;
  };

  // Subtle torso links.
  const torsoColor = detectorState.chinGuardActive ? '#d9ff61cc' : '#d9ff6177';
  for (const [a, b] of [[11, 12], [11, 23], [12, 24], [23, 24]]) {
    const from = toCanvas(a);
    const to = toCanvas(b);
    if (!from || !to) continue;
    drawSegment(from, to, torsoColor, baseWidth * 0.85, Math.min(from.visibility, to.visibility) < 0.5);
  }

  // Chin/guard reference ring so the user can align hands easily.
  const mouthL = toCanvas(LANDMARKS.mouthLeft);
  const mouthR = toCanvas(LANDMARKS.mouthRight);
  const chinRef = mouthL && mouthR
    ? { x: (mouthL.x + mouthR.x) / 2, y: (mouthL.y + mouthR.y) / 2 }
    : toCanvas(LANDMARKS.nose);
  if (chinRef) {
    context.save();
    context.beginPath();
    context.arc(chinRef.x, chinRef.y, Math.max(4, width / 120), 0, Math.PI * 2);
    context.strokeStyle = detectorState.chinGuardActive ? '#d9ff61bb' : '#ffffff45';
    context.lineWidth = Math.max(1.5, baseWidth * 0.45);
    context.stroke();
    context.restore();
  }

  // Wrist trails behind arms.
  drawWristTrail('left', detectorState.arms.left, width, height, now);
  drawWristTrail('right', detectorState.arms.right, width, height, now);

  // Arm segments colored by live detector state (armed / punching / low confidence).
  for (const [side, chain] of [
    ['left', [[11, 13], [13, 15]]],
    ['right', [[12, 14], [14, 16]]],
  ]) {
    const armState = detectorState.arms[side];
    const color = armStrokeColor(armState, now);
    const isPunching = armState && now - armState.lastPunch <= PUNCH_GLOW_MS;
    const strokeW = isPunching ? baseWidth * 1.45 : baseWidth * 1.1;
    for (const [a, b] of chain) {
      const from = toCanvas(a);
      const to = toCanvas(b);
      if (!from || !to) continue;
      drawSegment(from, to, color, strokeW, Math.min(from.visibility, to.visibility) < 0.5);
    }
  }

  // Joint dots.
  for (const index of [11, 12, 13, 14, 15, 16]) {
    const joint = toCanvas(index);
    if (!joint) continue;
    const isWrist = index === 15 || index === 16;
    const side = index === 15 ? 'left' : index === 16 ? 'right' : null;
    const armState = side ? detectorState.arms[side] : null;
    const isPunching = isWrist && armState && now - armState.lastPunch <= PUNCH_GLOW_MS;
    const radius = isPunching
      ? Math.max(5.5, width / 95)
      : isWrist
        ? Math.max(4, width / 125)
        : Math.max(3, width / 155);
    context.save();
    context.beginPath();
    context.fillStyle = isPunching ? '#ff704f' : joint.visibility < 0.5 ? '#ffffff88' : '#ffffff';
    context.arc(joint.x, joint.y, radius, 0, Math.PI * 2);
    context.fill();
    if (isPunching) {
      context.strokeStyle = '#d9ff61';
      context.lineWidth = Math.max(2, baseWidth * 0.6);
      context.stroke();
    }
    context.restore();
  }
}

function updateGuardBadge(detectorState, hasPose) {
  elements.guardIndicator.hidden = false;
  const { chinGuardActive, trackingQuality, sensitivity } = detectorState;
  const badgeTag = (SENSITIVITY_LABELS[sensitivity] || SENSITIVITY_LABELS.high).badge;
  const isLow = !hasPose || trackingQuality === 'lost' || trackingQuality === 'low';

  if (!hasPose && trackingQuality === 'lost') {
    elements.guardText.textContent = 'BUSCANDO POSE';
  } else if (isLow) {
    elements.guardText.textContent = 'AJUSTE LUZ · QUADRO';
  } else if (chinGuardActive) {
    elements.guardText.textContent = `GUARDA · ${badgeTag}`;
  } else {
    elements.guardText.textContent = `PRONTO · ${badgeTag}`;
  }

  elements.guardIndicator.classList.toggle('is-guarded', Boolean(hasPose && chinGuardActive && !isLow));
  elements.guardIndicator.classList.toggle('is-low-quality', isLow);
}

function syncCanvasSize() {
  const { videoWidth, videoHeight } = elements.video;
  if (videoWidth > 0 && videoHeight > 0 && (elements.canvas.width !== videoWidth || elements.canvas.height !== videoHeight)) {
    elements.canvas.width = videoWidth;
    elements.canvas.height = videoHeight;
  }
}

function getOrCreateNoiseBuffer(ctx) {
  if (punchNoiseBuffer && punchNoiseBuffer.sampleRate === ctx.sampleRate) {
    return punchNoiseBuffer;
  }
  const length = Math.floor(ctx.sampleRate * 0.07);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let index = 0; index < length; index += 1) {
    data[index] = (Math.random() * 2 - 1) * (1 - index / length);
  }
  punchNoiseBuffer = buffer;
  return buffer;
}

function preparePunchAudio() {
  if (!soundEnabled) return;
  if (!audioContext) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      soundEnabled = false;
      elements.sound.disabled = true;
      elements.sound.setAttribute('aria-pressed', 'false');
      elements.sound.setAttribute('aria-label', 'Som indisponível neste navegador');
      setStatus('Áudio não está disponível neste navegador; o treino continuará sem som.');
      return;
    }
    audioContext = new AudioContextClass();
    getOrCreateNoiseBuffer(audioContext);
  }
  if (audioContext.state === 'suspended') {
    audioContext.resume().catch(() => {
      setStatus('O navegador bloqueou o áudio. Toque no botão de som para ativá-lo.');
    });
  }
}

function playPunchSound(kind) {
  if (!soundEnabled) return;
  try {
    preparePunchAudio();
    if (!audioContext || audioContext.state !== 'running') return;

    const now = audioContext.currentTime;
    const frequencies = { jab: 155, cross: 105, hook: 125 };
    const oscillator = audioContext.createOscillator();
    const toneGain = audioContext.createGain();
    oscillator.type = 'triangle';
    oscillator.frequency.setValueAtTime(frequencies[kind], now);
    oscillator.frequency.exponentialRampToValueAtTime(48, now + 0.12);
    toneGain.gain.setValueAtTime(0.3, now);
    toneGain.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
    oscillator.connect(toneGain);
    toneGain.connect(audioContext.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.14);

    const noise = audioContext.createBufferSource();
    const noiseGain = audioContext.createGain();
    noise.buffer = getOrCreateNoiseBuffer(audioContext);
    noiseGain.gain.setValueAtTime(0.16, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
    noise.connect(noiseGain);
    noiseGain.connect(audioContext.destination);
    noise.start(now);
    noise.stop(now + 0.08);
  } catch (error) {
    setStatus(`Não foi possível reproduzir o som do golpe: ${error.message}`, true);
  }
}

function animateTarget(kind) {
  const labels = { jab: 'Jab!', cross: 'Direto!', hook: 'Gancho!' };
  elements.targetMessage.textContent = `${labels[kind]} Golpe detectado`;
  elements.targetFigure.classList.remove('hit-jab', 'hit-cross', 'hit-hook', 'is-hit');
  void elements.targetFigure.offsetWidth;
  elements.targetFigure.classList.add(`hit-${kind}`, 'is-hit');
}

export function recordPunch(kind) {
  counts[kind] += 1;
  elements.jab.textContent = counts.jab;
  elements.cross.textContent = counts.cross;
  elements.hook.textContent = counts.hook;
  elements.total.textContent = counts.jab + counts.cross + counts.hook;
  const labels = { jab: 'JAB', cross: 'DIRETO', hook: 'GANCHO' };
  elements.lastPunchName.textContent = labels[kind];
  elements.lastPunch.hidden = false;
  animateTarget(kind);
  playPunchSound(kind);
  clearTimeout(punchFlashTimeout);
  punchFlashTimeout = setTimeout(() => { elements.lastPunch.hidden = true; }, 1050);
}

async function createLandmarker(delegate) {
  const { FilesetResolver, PoseLandmarker } = await import(VISION_MODULE_URL);
  const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
  return PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'VIDEO',
    numPoses: 1,
    minPoseDetectionConfidence: 0.45,
    minPosePresenceConfidence: 0.45,
    minTrackingConfidence: 0.35,
  });
}

async function getLandmarker() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      try {
        return await createLandmarker('GPU');
      } catch (gpuError) {
        setStatus('GPU indisponível; tentando modo de processamento compatível…');
        try {
          return await createLandmarker('CPU');
        } catch (cpuError) {
          throw new Error(`Falha no GPU (${gpuError.message}) e no CPU (${cpuError.message}).`);
        }
      }
    })().catch((error) => {
      landmarkerPromise = undefined;
      throw error;
    });
  }
  return landmarkerPromise;
}

function scheduleNextFrame() {
  if (!stream) return;
  if (typeof elements.video.requestVideoFrameCallback === 'function') {
    videoFrameCallbackId = elements.video.requestVideoFrameCallback(() => {
      videoFrameCallbackId = undefined;
      processFrame();
    });
  } else {
    animationFrame = requestAnimationFrame(() => {
      animationFrame = undefined;
      processFrame();
    });
  }
}

function processFrame() {
  if (!stream) return;
  if (elements.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && elements.video.currentTime !== lastVideoTime) {
    lastVideoTime = elements.video.currentTime;
    syncCanvasSize();
    const rawNow = performance.now();
    // Guarantee strictly increasing timestamps required by MediaPipe VIDEO mode.
    const now = rawNow > lastDetectTimestamp ? rawNow : lastDetectTimestamp + 0.1;
    lastDetectTimestamp = now;
    try {
      const pose = landmarker.detectForVideo(elements.video, now);
      if (pose.landmarks?.length) {
        const landmarks = pose.landmarks[0];
        const worldLandmarks = pose.worldLandmarks?.[0];
        const left = point(landmarks, LANDMARKS.leftShoulder, 0.3);
        const right = point(landmarks, LANDMARKS.rightShoulder, 0.3);
        const shoulderWidth = left && right ? Math.hypot(left.x - right.x, left.y - right.y) : 0;
        for (const punch of punchDetector.update(landmarks, shoulderWidth, now, elements.stance.value, worldLandmarks)) {
          recordPunch(punch);
        }
        const detectorState = punchDetector.getState();
        drawPose(landmarks, detectorState, now);
        updateGuardBadge(detectorState, true);
      } else {
        // Keep detector state alive across brief dropouts (e.g., motion blur during fast punches).
        punchDetector.update(null, 0, now, elements.stance.value);
        const detectorState = punchDetector.getState();
        if (detectorState.trackingQuality === 'lost') {
          resetOverlay();
        } else {
          context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
        }
        updateGuardBadge(detectorState, false);
      }
      updateSessionClock();
    } catch (error) {
      stopTraining();
      setStatus(`Não foi possível continuar a detecção: ${error.message}`, true);
      return;
    }
  }
  scheduleNextFrame();
}

function formatCameraError(error) {
  if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
    return 'Permita o acesso à câmera nas configurações do navegador e tente novamente.';
  }
  if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
    return 'Nenhuma câmera foi encontrada neste dispositivo.';
  }
  if (error.name === 'NotReadableError' || error.name === 'TrackStartError') {
    return 'A câmera parece estar em uso por outro aplicativo. Feche-o e tente novamente.';
  }
  if (error.name === 'OverconstrainedError') {
    return 'Não foi possível ajustar a resolução da câmera neste dispositivo.';
  }
  return `Não foi possível iniciar: ${error.message}`;
}

async function startTraining() {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus('A câmera exige uma conexão segura (HTTPS ou localhost) e um navegador compatível.', true);
    return;
  }

  elements.start.disabled = true;
  preparePunchAudio();
  setStatus('Solicitando acesso à câmera…');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: 'user',
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 60 },
      },
    });
    elements.video.srcObject = stream;
    await elements.video.play();
    syncCanvasSize();
    elements.frame.classList.add('is-live');
    elements.cameraLabel.textContent = 'CÂMERA ATIVA';
    elements.stop.disabled = false;
    lastVideoTime = -1;
    lastDetectTimestamp = 0;
    setStatus('Carregando o modelo de pose. Fique visível e mantenha os braços no enquadramento.');
    landmarker = await getLandmarker();
    if (!stream) return;
    sessionStartedAt = Date.now();
    clearInterval(sessionTimerId);
    sessionTimerId = setInterval(updateSessionClock, 250);
    updateSessionClock();
    updateGuardBadge(punchDetector.getState(), false);
    setStatus('Para melhor captura, deixe a câmera na altura do peito e a luz na sua frente; mantenha cabeça e punhos visíveis.');
    scheduleNextFrame();
  } catch (error) {
    stopTraining();
    setStatus(formatCameraError(error), true);
  } finally {
    if (!stream) elements.start.disabled = false;
  }
}

function stopTraining() {
  if (animationFrame) cancelAnimationFrame(animationFrame);
  animationFrame = undefined;
  if (videoFrameCallbackId !== undefined && typeof elements.video.cancelVideoFrameCallback === 'function') {
    elements.video.cancelVideoFrameCallback(videoFrameCallbackId);
  }
  videoFrameCallbackId = undefined;
  clearInterval(sessionTimerId);
  sessionTimerId = undefined;
  if (sessionStartedAt) {
    accumulatedSessionMs += Date.now() - sessionStartedAt;
    sessionStartedAt = 0;
  }
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = undefined;
  elements.video.pause();
  elements.video.srcObject = null;
  elements.frame.classList.remove('is-live');
  elements.cameraLabel.textContent = 'CÂMERA DESLIGADA';
  elements.guardIndicator.hidden = true;
  elements.guardIndicator.classList.remove('is-guarded', 'is-low-quality');
  elements.stop.disabled = true;
  elements.start.disabled = false;
  lastVideoTime = -1;
  lastDetectTimestamp = 0;
  updateSessionClock();
  resetOverlay();
  punchDetector.reset();
}

function resetCounts() {
  counts.jab = 0;
  counts.cross = 0;
  counts.hook = 0;
  elements.jab.textContent = '0';
  elements.cross.textContent = '0';
  elements.hook.textContent = '0';
  elements.total.textContent = '0';
  accumulatedSessionMs = 0;
  sessionStartedAt = stream && landmarker ? Date.now() : 0;
  updateSessionClock();
  elements.lastPunch.hidden = true;
  elements.targetMessage.textContent = 'Pronto para o primeiro golpe';
  elements.targetFigure.classList.remove('hit-jab', 'hit-cross', 'hit-hook', 'is-hit');
  resetOverlay();
  punchDetector.reset();
  setStatus(stream ? 'Contagem zerada. Continue seu treino.' : 'Contagem zerada. Inicie o treino quando estiver pronto.');
}

elements.start.addEventListener('click', startTraining);
elements.stop.addEventListener('click', () => {
  stopTraining();
  setStatus('Treino encerrado. Sua contagem e tempo continuam nesta página.');
});
elements.reset.addEventListener('click', resetCounts);
elements.stance.addEventListener('change', () => {
  savePreference(STORAGE_KEYS.stance, elements.stance.value);
  punchDetector.reset();
  wristTrails.left.length = 0;
  wristTrails.right.length = 0;
  if (stream) {
    setStatus(`Base alterada para ${elements.stance.value === 'orthodox' ? 'Ortodoxa' : 'Canhota'}. Recalibrando guarda.`);
  }
});
if (elements.sensitivity) {
  elements.sensitivity.addEventListener('change', () => {
    const level = elements.sensitivity.value;
    savePreference(STORAGE_KEYS.sensitivity, level);
    punchDetector.setSensitivity(level);
    punchDetector.reset();
    wristTrails.left.length = 0;
    wristTrails.right.length = 0;
    const label = (SENSITIVITY_LABELS[level] || SENSITIVITY_LABELS.medium).name;
    if (stream) {
      updateGuardBadge(punchDetector.getState(), false);
      setStatus(`Sensibilidade alterada para ${label}. Recalibrando guarda.`);
    }
  });
}
elements.sound.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  elements.sound.setAttribute('aria-pressed', String(soundEnabled));
  elements.sound.setAttribute('aria-label', soundEnabled ? 'Som ligado' : 'Som desligado');
  elements.sound.title = soundEnabled ? 'Desativar som' : 'Ativar som';
  if (soundEnabled) preparePunchAudio();
});
window.addEventListener('beforeunload', stopTraining);
