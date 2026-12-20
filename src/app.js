const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
const WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22/wasm';
const VISION_MODULE_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22/+esm';
const LANDMARKS = { leftShoulder: 11, rightShoulder: 12, leftElbow: 13, rightElbow: 14, leftWrist: 15, rightWrist: 16 };
const PUNCH_COOLDOWN_MS = 480;

const elements = {
  video: document.querySelector('#camera'),
  canvas: document.querySelector('#overlay'),
  frame: document.querySelector('#camera-frame'),
  cameraLabel: document.querySelector('#camera-label'),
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
const armState = { left: { reach: null, wrist: null, lastPunch: 0 }, right: { reach: null, wrist: null, lastPunch: 0 } };
let landmarkerPromise;
let landmarker;
let stream;
let animationFrame;
let sessionStartedAt = 0;
let lastVideoTime = -1;
let punchFlashTimeout;

function setStatus(message, isError = false) {
  elements.status.textContent = message;
  elements.status.classList.toggle('error', isError);
}

function point(landmarks, index) {
  const landmark = landmarks[index];
  return landmark && (landmark.visibility ?? 1) >= 0.45 ? landmark : null;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function elbowAngle(shoulder, elbow, wrist) {
  const a = Math.atan2(shoulder.y - elbow.y, shoulder.x - elbow.x);
  const b = Math.atan2(wrist.y - elbow.y, wrist.x - elbow.x);
  let degrees = Math.abs((a - b) * 180 / Math.PI);
  if (degrees > 180) degrees = 360 - degrees;
  return degrees;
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

function recordPunch(kind) {
  counts[kind] += 1;
  elements.jab.textContent = counts.jab;
  elements.cross.textContent = counts.cross;
  elements.hook.textContent = counts.hook;
  elements.total.textContent = counts.jab + counts.cross + counts.hook;
  const labels = { jab: 'JAB', cross: 'DIRETO', hook: 'GANCHO' };
  elements.lastPunchName.textContent = labels[kind];
  elements.lastPunch.hidden = false;
  clearTimeout(punchFlashTimeout);
  punchFlashTimeout = setTimeout(() => { elements.lastPunch.hidden = true; }, 1050);
}

function classifyArms(landmarks, shoulderWidth, now) {
  if (!shoulderWidth) return;
  for (const side of ['left', 'right']) {
    const shoulder = point(landmarks, LANDMARKS[`${side}Shoulder`]);
    const elbow = point(landmarks, LANDMARKS[`${side}Elbow`]);
    const wrist = point(landmarks, LANDMARKS[`${side}Wrist`]);
    const state = armState[side];
    if (!shoulder || !elbow || !wrist) {
      state.reach = null;
      state.wrist = null;
      continue;
    }

    const reach = distance(shoulder, wrist) / shoulderWidth;
    const horizontalTravel = state.wrist ? Math.abs(wrist.x - state.wrist.x) / shoulderWidth : 0;
    const extension = state.reach === null ? 0 : reach - state.reach;
    const angle = elbowAngle(shoulder, elbow, wrist);
    const coolingDown = now - state.lastPunch < PUNCH_COOLDOWN_MS;
    if (!coolingDown && reach > 0.62 && extension > 0.055) {
      let kind = null;
      if (angle >= 148) {
        const leadSide = elements.stance.value === 'orthodox' ? 'left' : 'right';
        kind = side === leadSide ? 'jab' : 'cross';
      } else if (angle >= 72 && angle <= 147 && horizontalTravel > 0.025) {
        kind = 'hook';
      }
      if (kind) {
        recordPunch(kind);
        state.lastPunch = now;
      }
    }
    state.reach = reach;
    state.wrist = wrist;
  }
}

async function createLandmarker(delegate) {
  const { FilesetResolver, PoseLandmarker } = await import(VISION_MODULE_URL);
  const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
  return PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'VIDEO',
    numPoses: 1,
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
        classifyArms(landmarks, left && right ? distance(left, right) : 0, performance.now());
      } else {
        context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
        for (const side of Object.values(armState)) { side.reach = null; side.wrist = null; }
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
  setStatus('Solicitando acesso à câmera…');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } } });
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
    setStatus('Treino ativo. Movimente-se em um espaço livre.');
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
  elements.stop.disabled = true;
  elements.start.disabled = false;
  sessionStartedAt = 0;
  lastVideoTime = -1;
  context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
  for (const side of Object.values(armState)) { side.reach = null; side.wrist = null; }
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
  for (const side of Object.values(armState)) { side.reach = null; side.wrist = null; side.lastPunch = 0; }
  sessionStartedAt = stream ? Date.now() : 0;
  setStatus(stream ? 'Contagem zerada. Continue seu treino.' : 'Contagem zerada. Inicie o treino quando estiver pronto.');
}

elements.start.addEventListener('click', startTraining);
elements.stop.addEventListener('click', () => {
  stopTraining();
  setStatus('Treino encerrado. Sua contagem continua nesta página.');
});
elements.reset.addEventListener('click', resetCounts);
window.addEventListener('beforeunload', stopTraining);
