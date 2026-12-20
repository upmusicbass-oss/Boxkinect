const LANDMARKS = {
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
};

const SMOOTHING = 0.35;
const GUARD_FRAMES = 4;
const PUNCH_COOLDOWN_MS = 350;

function visiblePoint(landmarks, index) {
  const landmark = landmarks[index];
  return landmark && (landmark.visibility ?? 1) >= 0.55 ? landmark : null;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function angleAtElbow(shoulder, elbow, wrist) {
  const a = Math.atan2(shoulder.y - elbow.y, shoulder.x - elbow.x);
  const b = Math.atan2(wrist.y - elbow.y, wrist.x - elbow.x);
  let degrees = Math.abs((a - b) * 180 / Math.PI);
  if (degrees > 180) degrees = 360 - degrees;
  return degrees;
}

function smoothPoint(previous, current) {
  if (!previous) return { x: current.x, y: current.y };
  return {
    x: previous.x + (current.x - previous.x) * SMOOTHING,
    y: previous.y + (current.y - previous.y) * SMOOTHING,
  };
}

function createArmState() {
  return {
    phase: 'seeking-guard',
    guardFrames: 0,
    reach: null,
    wrist: null,
    angle: null,
    guardReach: null,
    guardWrist: null,
    lastPunch: -Infinity,
  };
}

export function createPunchDetector() {
  const arms = { left: createArmState(), right: createArmState() };

  function reset() {
    Object.assign(arms, { left: createArmState(), right: createArmState() });
  }

  function update(landmarks, shoulderWidth, now, stance) {
    if (!shoulderWidth) return [];
    const punches = [];

    for (const side of ['left', 'right']) {
      const shoulder = visiblePoint(landmarks, LANDMARKS[`${side}Shoulder`]);
      const elbow = visiblePoint(landmarks, LANDMARKS[`${side}Elbow`]);
      const wrist = visiblePoint(landmarks, LANDMARKS[`${side}Wrist`]);
      const state = arms[side];

      if (!shoulder || !elbow || !wrist) {
        Object.assign(state, createArmState());
        continue;
      }

      const reach = distance(shoulder, wrist) / shoulderWidth;
      const angle = angleAtElbow(shoulder, elbow, wrist);
      state.reach = state.reach === null
        ? reach
        : state.reach + (reach - state.reach) * SMOOTHING;
      state.wrist = smoothPoint(state.wrist, wrist);
      state.angle = state.angle === null
        ? angle
        : state.angle + (angle - state.angle) * SMOOTHING;

      const inGuard = state.reach < 0.9 && state.angle >= 45 && state.angle <= 140;
      if (state.phase === 'seeking-guard') {
        state.guardFrames = inGuard ? state.guardFrames + 1 : 0;
        if (state.guardFrames >= GUARD_FRAMES) {
          state.phase = 'armed';
          state.guardReach = state.reach;
          state.guardWrist = { ...state.wrist };
        }
        continue;
      }

      if (state.phase === 'recovering') {
        const returnedToGuard = inGuard
          && state.reach <= state.guardReach + 0.12
          && distance(state.wrist, state.guardWrist) / shoulderWidth < 0.2;
        if (returnedToGuard) {
          state.phase = 'armed';
          state.guardReach = state.reach;
          state.guardWrist = { ...state.wrist };
        }
        continue;
      }

      if (now - state.lastPunch < PUNCH_COOLDOWN_MS) continue;

      const reachChange = state.reach - state.guardReach;
      const wristTravel = distance(state.wrist, state.guardWrist) / shoulderWidth;
      const horizontalTravel = Math.abs(state.wrist.x - state.guardWrist.x) / shoulderWidth;
      let kind = null;
      if (state.reach >= 0.9 && reachChange >= 0.16 && state.angle >= 148) {
        const leadSide = stance === 'orthodox' ? 'left' : 'right';
        kind = side === leadSide ? 'jab' : 'cross';
      } else if (state.angle >= 70 && state.angle <= 125 && reachChange < 0.12 && wristTravel >= 0.45 && horizontalTravel >= 0.18) {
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

  return { update, reset };
}
