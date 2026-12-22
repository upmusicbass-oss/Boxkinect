const LANDMARKS = {
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
};

const SMOOTHING = 0.65;
const GUARD_FRAMES = 1;
const PUNCH_COOLDOWN_MS = 180;
const VISIBILITY_THRESHOLD = 0.3;
const LANDMARK_GRACE_MS = 360;

function visiblePoint(landmarks, index) {
  const landmark = landmarks[index];
  return landmark && (landmark.visibility ?? 1) >= VISIBILITY_THRESHOLD ? landmark : null;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function wristTravelFromBaseline(wrist, baseline, shoulderWidth) {
  return baseline ? distance(wrist, baseline) / shoulderWidth : 0;
}

function horizontalTravelAfterBaseline(wrist, baseline, shoulderWidth) {
  return baseline ? Math.abs(wrist.x - baseline.x) / shoulderWidth : 0;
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
    lastSeenAt: null,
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
    if (!Number.isFinite(shoulderWidth) || shoulderWidth <= 0.02) {
      chinGuardActive = false;
      return [];
    }
    const punches = [];
    const worldLeftShoulder = visiblePoint(worldLandmarks ?? [], LANDMARKS.leftShoulder);
    const worldRightShoulder = visiblePoint(worldLandmarks ?? [], LANDMARKS.rightShoulder);
    const worldShoulderWidth = worldLeftShoulder && worldRightShoulder
      ? distance3d(worldLeftShoulder, worldRightShoulder)
      : 0;
    const movementScale = Math.max(shoulderWidth, worldShoulderWidth, 0.12);
    const mouthLeft = visiblePoint(landmarks, 9);
    const mouthRight = visiblePoint(landmarks, 10);
    const leftWrist = visiblePoint(landmarks, LANDMARKS.leftWrist);
    const rightWrist = visiblePoint(landmarks, LANDMARKS.rightWrist);
    const mouth = mouthLeft && mouthRight
      ? { x: (mouthLeft.x + mouthRight.x) / 2, y: (mouthLeft.y + mouthRight.y) / 2 }
      : visiblePoint(landmarks, 0);
    const bothHandsNearChin = Boolean(mouth && leftWrist && rightWrist
      && distance(leftWrist, mouth) / movementScale <= 1.6
      && distance(rightWrist, mouth) / movementScale <= 1.6);
    chinGuardActive = bothHandsNearChin;

    for (const side of ['left', 'right']) {
      const shoulder = visiblePoint(landmarks, LANDMARKS[`${side}Shoulder`]);
      const elbow = visiblePoint(landmarks, LANDMARKS[`${side}Elbow`]);
      const wrist = visiblePoint(landmarks, LANDMARKS[`${side}Wrist`]);
      const state = arms[side];
      const worldShoulder = visiblePoint(worldLandmarks ?? [], LANDMARKS[`${side}Shoulder`]);
      const worldElbow = visiblePoint(worldLandmarks ?? [], LANDMARKS[`${side}Elbow`]);
      const worldWrist = visiblePoint(worldLandmarks ?? [], LANDMARKS[`${side}Wrist`]);

      if (!shoulder || !elbow || !wrist) {
        if (state.lastSeenAt === null || now - state.lastSeenAt > LANDMARK_GRACE_MS) {
          Object.assign(state, createArmState());
        }
        continue;
      }
      if (state.lastSeenAt !== null && now - state.lastSeenAt > LANDMARK_GRACE_MS) {
        Object.assign(state, createArmState());
      }
      state.lastSeenAt = now;

      const useWorldCoordinates = (state.chinGuard || bothHandsNearChin)
        && worldShoulderWidth
        && worldShoulder
        && worldElbow
        && worldWrist;
      const reach = useWorldCoordinates
        ? distance3d(worldShoulder, worldWrist) / Math.max(worldShoulderWidth, 0.12)
        : distance(shoulder, wrist) / movementScale;
      const angle = useWorldCoordinates
        ? angleAtElbow3d(worldShoulder, worldElbow, worldWrist)
        : angleAtElbow(shoulder, elbow, wrist);
      state.reach = state.reach === null
        ? reach
        : state.reach + (reach - state.reach) * SMOOTHING;
      const previousWrist = state.wrist;
      state.wrist = smoothPoint(state.wrist, wrist);
      const wristStep = previousWrist ? distance(state.wrist, previousWrist) / movementScale : 0;
      state.worldWrist = smoothWorldPoint(state.worldWrist, worldWrist);
      state.angle = state.angle === null
        ? angle
        : state.angle + (angle - state.angle) * SMOOTHING;

      const inGuard = (bothHandsNearChin
        || (state.reach < 1.25 && state.angle >= 25 && state.angle <= 170));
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
          && distance(state.wrist, state.guardWrist) / movementScale < 0.28;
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

      if (state.phase === 'armed') {
        const armedWorldTravel = state.worldWrist && state.guardWorldWrist && worldShoulderWidth
          ? distance3d(state.worldWrist, state.guardWorldWrist) / worldShoulderWidth
          : 0;
        const armedDepthTravel = state.worldWrist && state.guardWorldWrist && worldShoulderWidth
          ? Math.abs(state.worldWrist.z - state.guardWorldWrist.z) / worldShoulderWidth
          : 0;
        const armedHorizontalTravel = horizontalTravelAfterBaseline(state.wrist, state.guardWrist, movementScale);
        const scaledArmedWristTravel = wristTravelFromBaseline(state.wrist, state.guardWrist, movementScale);
        if (!state.chinGuard && scaledArmedWristTravel >= 0.055 && armedHorizontalTravel >= 0.04) {
          if (!punches.length) punches.push('hook');
          state.phase = 'recovering';
          state.lastPunch = now;
          continue;
        }
        if (state.chinGuard && bothHandsNearChin
          && wristStep < 0.018
          && wristTravelFromBaseline(state.wrist, state.guardWrist, movementScale) < 0.05
          && armedWorldTravel < 0.06
          && armedDepthTravel < 0.04) {
          state.guardReach = state.reach;
          state.guardWrist = { ...state.wrist };
          state.guardWorldWrist = state.worldWrist && { ...state.worldWrist };
          state.guardAngle = state.angle;
          continue;
        }
        if (!state.chinGuard && inGuard
          && wristTravelFromBaseline(state.wrist, state.guardWrist, movementScale) < 0.05
          && Math.abs(state.reach - state.guardReach) < 0.03
          && horizontalTravelAfterBaseline(state.wrist, state.guardWrist, movementScale) < 0.08) {
          state.guardReach = state.reach;
          state.guardWrist = { ...state.wrist };
          state.guardAngle = state.angle;
          continue;
        }
      }

      if (now - state.lastPunch < PUNCH_COOLDOWN_MS) continue;

      const reachChange = state.reach - state.guardReach;
      const wristTravel = distance(state.wrist, state.guardWrist) / movementScale;
      const horizontalTravel = Math.abs(state.wrist.x - state.guardWrist.x) / movementScale;
      const worldTravel = state.worldWrist && state.guardWorldWrist && worldShoulderWidth
        ? distance3d(state.worldWrist, state.guardWorldWrist) / worldShoulderWidth
        : 0;
      const depthTravel = state.worldWrist && state.guardWorldWrist && worldShoulderWidth
        ? Math.abs(state.worldWrist.z - state.guardWorldWrist.z) / worldShoulderWidth
        : 0;
      let kind = null;
      if (state.chinGuard) {
        const movementDetected = wristTravel >= 0.07 || worldTravel >= 0.06 || state.angle - state.guardAngle >= 8;
        const strikeDetected = reachChange >= 0.015 || wristTravel >= 0.08 || worldTravel >= 0.06;
        if (movementDetected && strikeDetected) {
          if (reachChange >= 0.02 || state.angle >= 105 || state.angle - state.guardAngle >= 12 || depthTravel >= 0.04) {
            const leadSide = stance === 'orthodox' ? 'left' : 'right';
            kind = side === leadSide ? 'jab' : 'cross';
          } else if (state.angle >= 35 && state.angle <= 155 && (horizontalTravel >= 0.04 || wristTravel >= 0.08 || depthTravel >= 0.04)) {
            kind = 'hook';
          }
        }
      } else if (reachChange >= 0.015 || state.angle >= 115) {
        const leadSide = stance === 'orthodox' ? 'left' : 'right';
        kind = side === leadSide ? 'jab' : 'cross';
      } else if (horizontalTravel >= 0.04 && wristTravel >= 0.055) {
        kind = 'hook';
      } else if (wristTravel >= 0.055 || worldTravel >= 0.045 || depthTravel >= 0.035) {
        kind = side === (stance === 'orthodox' ? 'left' : 'right') ? 'jab' : 'cross';
      }

      if (kind) {
        if (!punches.length) punches.push(kind);
        state.phase = 'recovering';
        state.lastPunch = now;
      }
    }

    return punches;
  }

  return { update, reset, isChinGuardActive: () => chinGuardActive };
}
