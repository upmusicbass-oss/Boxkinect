const LANDMARKS = {
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
};

const SMOOTHING = 0.5;
const GUARD_FRAMES = 3;
const PUNCH_COOLDOWN_MS = 350;

function visiblePoint(landmarks, index) {
  const landmark = landmarks[index];
  return landmark && (landmark.visibility ?? 1) >= 0.55 ? landmark : null;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function distance3d(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function angleAtElbow(shoulder, elbow, wrist) {
  const a = Math.atan2(shoulder.y - elbow.y, shoulder.x - elbow.x);
  const b = Math.atan2(wrist.y - elbow.y, wrist.x - elbow.x);
  let degrees = Math.abs((a - b) * 180 / Math.PI);
  if (degrees > 180) degrees = 360 - degrees;
  return degrees;
}

function angleAtElbow3d(shoulder, elbow, wrist) {
  const a = [shoulder.x - elbow.x, shoulder.y - elbow.y, shoulder.z - elbow.z];
  const b = [wrist.x - elbow.x, wrist.y - elbow.y, wrist.z - elbow.z];
  const dot = a.reduce((sum, value, index) => sum + value * b[index], 0);
  const magnitude = Math.hypot(...a) * Math.hypot(...b);
  return magnitude ? Math.acos(Math.max(-1, Math.min(1, dot / magnitude))) * 180 / Math.PI : 0;
}

function smoothPoint(previous, current) {
  if (!previous) return { x: current.x, y: current.y };
  return {
    x: previous.x + (current.x - previous.x) * SMOOTHING,
    y: previous.y + (current.y - previous.y) * SMOOTHING,
  };
}

function smoothWorldPoint(previous, current) {
  if (!current) return null;
  const point = smoothPoint(previous, current);
  point.z = previous?.z === undefined
    ? current.z
    : previous.z + (current.z - previous.z) * SMOOTHING;
  return point;
}

function createArmState() {
  return {
    phase: 'seeking-guard',
    guardFrames: 0,
    recoveryFrames: 0,
    reach: null,
    wrist: null,
    worldWrist: null,
    angle: null,
    guardReach: null,
    guardWrist: null,
    guardWorldWrist: null,
    guardAngle: null,
    lastPunch: -Infinity,
  };
}

export function createPunchDetector() {
  const arms = { left: createArmState(), right: createArmState() };
  let chinGuardActive = false;

  function reset() {
    Object.assign(arms, { left: createArmState(), right: createArmState() });
    chinGuardActive = false;
  }

  function update(landmarks, shoulderWidth, now, stance, worldLandmarks) {
    if (!shoulderWidth) {
      chinGuardActive = false;
      return [];
    }
    const punches = [];
    const mouthLeft = visiblePoint(landmarks, 9);
    const mouthRight = visiblePoint(landmarks, 10);
    const leftWrist = visiblePoint(landmarks, LANDMARKS.leftWrist);
    const rightWrist = visiblePoint(landmarks, LANDMARKS.rightWrist);
    const mouth = mouthLeft && mouthRight
      ? { x: (mouthLeft.x + mouthRight.x) / 2, y: (mouthLeft.y + mouthRight.y) / 2 }
      : visiblePoint(landmarks, 0);
    const bothHandsNearChin = Boolean(mouth && leftWrist && rightWrist
      && distance(leftWrist, mouth) / shoulderWidth <= 1
      && distance(rightWrist, mouth) / shoulderWidth <= 1);
    chinGuardActive = bothHandsNearChin;
    const worldLeftShoulder = visiblePoint(worldLandmarks ?? [], LANDMARKS.leftShoulder);
    const worldRightShoulder = visiblePoint(worldLandmarks ?? [], LANDMARKS.rightShoulder);
    const worldShoulderWidth = worldLeftShoulder && worldRightShoulder
      ? distance3d(worldLeftShoulder, worldRightShoulder)
      : 0;

    for (const side of ['left', 'right']) {
      const shoulder = visiblePoint(landmarks, LANDMARKS[`${side}Shoulder`]);
      const elbow = visiblePoint(landmarks, LANDMARKS[`${side}Elbow`]);
      const wrist = visiblePoint(landmarks, LANDMARKS[`${side}Wrist`]);
      const state = arms[side];
      const worldShoulder = visiblePoint(worldLandmarks ?? [], LANDMARKS[`${side}Shoulder`]);
      const worldElbow = visiblePoint(worldLandmarks ?? [], LANDMARKS[`${side}Elbow`]);
      const worldWrist = visiblePoint(worldLandmarks ?? [], LANDMARKS[`${side}Wrist`]);

      if (!shoulder || !elbow || !wrist) {
        Object.assign(state, createArmState());
        continue;
      }

      const useWorldCoordinates = (state.chinGuard || bothHandsNearChin)
        && worldShoulderWidth
        && worldShoulder
        && worldElbow
        && worldWrist;
      const reach = useWorldCoordinates
        ? distance3d(worldShoulder, worldWrist) / worldShoulderWidth
        : distance(shoulder, wrist) / shoulderWidth;
      const angle = useWorldCoordinates
        ? angleAtElbow3d(worldShoulder, worldElbow, worldWrist)
        : angleAtElbow(shoulder, elbow, wrist);
      state.reach = state.reach === null
        ? reach
        : state.reach + (reach - state.reach) * SMOOTHING;
      state.wrist = smoothPoint(state.wrist, wrist);
      state.worldWrist = smoothWorldPoint(state.worldWrist, worldWrist);
      state.angle = state.angle === null
        ? angle
        : state.angle + (angle - state.angle) * SMOOTHING;

      const inGuard = (bothHandsNearChin || (state.reach < 1 && state.angle >= 40 && state.angle <= 150));
      if (state.phase === 'seeking-guard') {
        state.guardFrames = inGuard ? state.guardFrames + 1 : 0;
        if (state.guardFrames >= GUARD_FRAMES) {
          state.phase = 'armed';
          state.chinGuard = bothHandsNearChin;
          state.guardReach = state.reach;
          state.guardWrist = { ...state.wrist };
          state.guardWorldWrist = state.worldWrist && { ...state.worldWrist };
          state.guardAngle = state.angle;
        }
        continue;
      }

      if (state.phase === 'recovering') {
        if (now - state.lastPunch < PUNCH_COOLDOWN_MS) {
          state.recoveryFrames = 0;
          continue;
        }
        const returnedToGuard = inGuard
          && state.reach <= state.guardReach + 0.16
          && distance(state.wrist, state.guardWrist) / shoulderWidth < 0.28;
        state.recoveryFrames = returnedToGuard ? state.recoveryFrames + 1 : 0;
        if (state.recoveryFrames >= GUARD_FRAMES) {
          state.phase = 'armed';
          state.chinGuard = bothHandsNearChin;
          state.guardReach = state.reach;
          state.guardWrist = { ...state.wrist };
          state.guardWorldWrist = state.worldWrist && { ...state.worldWrist };
          state.guardAngle = state.angle;
        }
        continue;
      }

      if (now - state.lastPunch < PUNCH_COOLDOWN_MS) continue;

      const reachChange = state.reach - state.guardReach;
      const wristTravel = distance(state.wrist, state.guardWrist) / shoulderWidth;
      const horizontalTravel = Math.abs(state.wrist.x - state.guardWrist.x) / shoulderWidth;
      const worldTravel = state.worldWrist && state.guardWorldWrist && worldShoulderWidth
        ? distance3d(state.worldWrist, state.guardWorldWrist) / worldShoulderWidth
        : 0;
      const depthTravel = state.worldWrist && state.guardWorldWrist && worldShoulderWidth
        ? Math.abs(state.worldWrist.z - state.guardWorldWrist.z) / worldShoulderWidth
        : 0;
      let kind = null;
      if (state.chinGuard) {
        const movementDetected = wristTravel >= 0.16 || worldTravel >= 0.1 || state.angle - state.guardAngle >= 18;
        const strikeDetected = reachChange >= 0.035 || wristTravel >= 0.2 || worldTravel >= 0.1;
        if (movementDetected && strikeDetected) {
          if (reachChange >= 0.04 || state.angle >= 120 || state.angle - state.guardAngle >= 25 || depthTravel >= 0.1) {
            const leadSide = stance === 'orthodox' ? 'left' : 'right';
            kind = side === leadSide ? 'jab' : 'cross';
          } else if (state.angle >= 55 && state.angle <= 145 && (horizontalTravel >= 0.08 || wristTravel >= 0.2 || depthTravel >= 0.1)) {
            kind = 'hook';
          }
        }
      } else if (state.reach >= 0.82 && reachChange >= 0.1 && state.angle >= 135) {
        const leadSide = stance === 'orthodox' ? 'left' : 'right';
        kind = side === leadSide ? 'jab' : 'cross';
      } else if (state.angle >= 65 && state.angle <= 105 && reachChange < 0.18 && wristTravel >= 0.3 && horizontalTravel >= 0.12) {
        kind = 'hook';
      }

      if (kind) {
        punches.push(kind);
        state.phase = 'recovering';
        state.lastPunch = now;
      }
    }

    return punches;
  }

  return { update, reset, isChinGuardActive: () => chinGuardActive };
}
