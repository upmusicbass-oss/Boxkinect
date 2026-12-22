import { createPunchDetector } from './punch-detector.mjs';

const MODEL_URL = './vendor/mediapipe/pose_landmarker_lite.task';
const WASM_URL = './vendor/mediapipe/wasm';
const VISION_MODULE_URL = '../vendor/mediapipe/vision_bundle.mjs';
const LANDMARKS = { leftShoulder: 11, rightShoulder: 12, leftElbow: 13, rightElbow: 14, leftWrist: 15, rightWrist: 16 };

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
  elapsed: document.querySelector('#session-time'),
  total: document.querySelector('#total-count'),
  jab: document.querySelector('#jab-count'),
  cross: document.querySelector('#cross-count'),
  hook: document.querySelector('#hook-count'),
  lastPunch: document.querySelector('#last-punch'),
  lastPunchName: document.querySelector('#last-punch-name'),
};

const context = elements.canvas.getContext('2d');
const counts = { jab: 0, cross: 0, hook: 0 };
const punchDetector = createPunchDetector();
let landmarkerPromise;
let landmarker;
let stream;
let animationFrame;
let sessionStartedAt = 0;
let lastVideoTime = -1;
let punchFlashTimeout;
let audioContext;
let soundEnabled = true;

function setStatus(message, isError = false) {
  elements.status.textContent = message;
  elements.status.classList.toggle('error', isError);
}

function point(landmarks, index) {
  const landmark = landmarks[index];
  return landmark && (landmark.visibility ?? 1) >= 0.3 ? landmark : null;
}

function drawPose(landmarks) {
  const width = elements.canvas.width;
  const height = elements.canvas.height;
  context.clearRect(0, 0, width, height);
  const links = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24]];
  context.lineWidth = Math.max(3, width / 240);
  context.lineCap = 'round';
  context.strokeStyle = '#d9ff61';
  for (const [fromIndex, toIndex] of links) {
    const from = point(landmarks, fromIndex);
    const to = point(landmarks, toIndex);
    if (!from || !to) continue;
    context.beginPath();
    context.moveTo(from.x * width, from.y * height);
    context.lineTo(to.x * width, to.y * height);
    context.stroke();
  }
  context.fillStyle = '#ffffff';
  for (const index of [11, 12, 13, 14, 15, 16]) {
    const joint = point(landmarks, index);
    if (!joint) continue;
    context.beginPath();
    context.arc(joint.x * width, joint.y * height, Math.max(3, width / 150), 0, Math.PI * 2);
    context.fill();
  }
}

function preparePunchAudio() {
  if (!soundEnabled || audioContext) return;
  const AudioContextClass = window.AudioContext;
  if (!AudioContextClass) {
    soundEnabled = false;
    elements.sound.disabled = true;
    elements.sound.setAttribute('aria-pressed', 'false');
    elements.sound.setAttribute('aria-label', 'Som indisponível neste navegador');
    setStatus('Áudio não está disponível neste navegador; o treino continuará sem som.');
    return;
  }
  audioContext = new AudioContextClass();
  audioContext.resume().catch(() => {
    setStatus('O navegador bloqueou o áudio. Toque no botão de som para ativá-lo.');
  });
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

    const length = Math.floor(audioContext.sampleRate * 0.07);
    const noiseBuffer = audioContext.createBuffer(1, length, audioContext.sampleRate);
    const noiseData = noiseBuffer.getChannelData(0);
    for (let index = 0; index < length; index += 1) {
      noiseData[index] = (Math.random() * 2 - 1) * (1 - index / length);
    }
    const noise = audioContext.createBufferSource();
    const noiseGain = audioContext.createGain();
    noise.buffer = noiseBuffer;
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
    minPoseDetectionConfidence: 0.4,
    minPosePresenceConfidence: 0.4,
    minTrackingConfidence: 0.4,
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

function renderFrame() {
  if (!stream) return;
  if (elements.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && elements.video.currentTime !== lastVideoTime) {
    lastVideoTime = elements.video.currentTime;
    try {
      const pose = landmarker.detectForVideo(elements.video, performance.now());
      if (pose.landmarks?.length) {
        const landmarks = pose.landmarks[0];
        drawPose(landmarks);
        const left = point(landmarks, LANDMARKS.leftShoulder);
        const right = point(landmarks, LANDMARKS.rightShoulder);
        const shoulderWidth = left && right ? Math.hypot(left.x - right.x, left.y - right.y) : 0;
        for (const punch of punchDetector.update(landmarks, shoulderWidth, performance.now(), elements.stance.value, pose.worldLandmarks?.[0])) {
          recordPunch(punch);
        }
        const chinGuardActive = punchDetector.isChinGuardActive();
        elements.guardIndicator.hidden = false;
        elements.guardIndicator.style.display = 'flex';
        elements.guardText.textContent = chinGuardActive ? 'GUARDA · MAX' : 'SENSIBILIDADE MAX';
        elements.guardIndicator.classList.toggle('is-guarded', chinGuardActive);
        elements.guardIndicator.style.borderColor = chinGuardActive ? '#d9ff6166' : '#ffffff20';
        elements.guardIndicator.style.background = chinGuardActive ? '#14170fdb' : '#111318bb';
      } else {
        context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
        punchDetector.reset();
        elements.guardIndicator.hidden = false;
        elements.guardIndicator.style.display = 'flex';
        elements.guardText.textContent = 'SENSIBILIDADE MAX';
        elements.guardIndicator.classList.remove('is-guarded');
        elements.guardIndicator.style.borderColor = '#ffffff20';
        elements.guardIndicator.style.background = '#111318bb';
      }
      if (sessionStartedAt) {
        const seconds = Math.floor((Date.now() - sessionStartedAt) / 1000);
        elements.elapsed.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
      }
    } catch (error) {
      stopTraining();
      setStatus(`Não foi possível continuar a detecção: ${error.message}`, true);
      return;
    }
  }
  animationFrame = requestAnimationFrame(renderFrame);
}

async function startTraining() {
  elements.start.disabled = true;
  preparePunchAudio();
  setStatus('Solicitando acesso à câmera…');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
    elements.video.srcObject = stream;
    await elements.video.play();
    elements.canvas.width = elements.video.videoWidth;
    elements.canvas.height = elements.video.videoHeight;
    elements.frame.classList.add('is-live');
    elements.cameraLabel.textContent = 'CÂMERA ATIVA';
    elements.stop.disabled = false;
    sessionStartedAt = Date.now();
    lastVideoTime = -1;
    setStatus('Carregando o modelo de pose. Fique visível e mantenha os braços no enquadramento.');
    landmarker = await getLandmarker();
    if (!stream) return;
    elements.guardIndicator.hidden = false;
    elements.guardIndicator.style.display = 'flex';
    setStatus('Para melhor captura, deixe a câmera na altura do peito e a luz na sua frente; mantenha cabeça e punhos visíveis.');
    renderFrame();
  } catch (error) {
    stopTraining();
    const message = error.name === 'NotAllowedError' ? 'Permita o acesso à câmera nas configurações do navegador e tente novamente.' : error.name === 'NotFoundError' ? 'Nenhuma câmera foi encontrada neste dispositivo.' : `Não foi possível iniciar: ${error.message}`;
    setStatus(message, true);
  } finally {
    if (!stream) elements.start.disabled = false;
  }
}

function stopTraining() {
  if (animationFrame) cancelAnimationFrame(animationFrame);
  animationFrame = undefined;
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = undefined;
  elements.video.pause();
  elements.video.srcObject = null;
  elements.frame.classList.remove('is-live');
  elements.cameraLabel.textContent = 'CÂMERA DESLIGADA';
  elements.guardIndicator.hidden = true;
  elements.guardIndicator.style.display = 'none';
  elements.guardIndicator.classList.remove('is-guarded');
  elements.guardIndicator.style.borderColor = '';
  elements.guardIndicator.style.background = '';
  elements.stop.disabled = true;
  elements.start.disabled = false;
  sessionStartedAt = 0;
  lastVideoTime = -1;
  context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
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
  elements.elapsed.textContent = '00:00';
  elements.lastPunch.hidden = true;
  elements.targetMessage.textContent = 'Pronto para o primeiro golpe';
  elements.targetFigure.classList.remove('hit-jab', 'hit-cross', 'hit-hook', 'is-hit');
  punchDetector.reset();
  sessionStartedAt = stream ? Date.now() : 0;
  setStatus(stream ? 'Contagem zerada. Continue seu treino.' : 'Contagem zerada. Inicie o treino quando estiver pronto.');
}

elements.start.addEventListener('click', startTraining);
elements.stop.addEventListener('click', () => {
  stopTraining();
  setStatus('Treino encerrado. Sua contagem continua nesta página.');
});
elements.reset.addEventListener('click', resetCounts);
elements.sound.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  elements.sound.setAttribute('aria-pressed', String(soundEnabled));
  elements.sound.setAttribute('aria-label', soundEnabled ? 'Som ligado' : 'Som desligado');
  elements.sound.title = soundEnabled ? 'Desativar som' : 'Ativar som';
  if (soundEnabled) preparePunchAudio();
});
window.addEventListener('beforeunload', stopTraining);
