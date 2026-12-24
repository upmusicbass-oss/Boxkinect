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

const GUARD_FRAMES = 2;
const RECOVERY_FRAMES = 2;
const QUIET_REARM_FRAMES = 6;
const PUNCH_COOLDOWN_MS = 180;
const VISIBILITY_THRESHOLD = 0.35;
const LANDMARK_GRACE_MS = 380;
const MIN_DT_SEC = 1 / 120;
const MAX_DT_SEC = 0.25;

// One-Euro filter tuned for normalized body-scale units:
// low minCutoff eliminates guard jitter; beta opens up rapidly on fast strikes.
const FILTER_MIN_CUTOFF = 1.6;
const FILTER_BETA = 2.0;
const FILTER_D_CUTOFF = 1.0;

// Scale ratio between shoulder width and torso height (shoulder-to-hip) for side-on fallback.
const SHOULDER_TO_TORSO_RATIO = 0.72;

// Hysteresis for chin-guard detection prevents UI badge flickering.
const CHIN_GUARD_ENTER_RATIO = 1.6;
const CHIN_GUARD_EXIT_RATIO = 1.85;

// Punch & recovery thresholds in body-scale units (shoulder widths).
const GUARD_REARM_REACH_MARGIN = 0.22;
const GUARD_REARM_REL_DIST = 0.32;
const GUARD_RETRACT_MIN = 0.14;
const GUARD_RETRACT_FRACTION = 0.45;
const BASELINE_MAX_SPEED = 0.5;
const BASELINE_MAX_TRAVEL = 0.055;
const CHIN_BASELINE_MAX_TRAVEL = 0.05;
const RECOVERY_MAX_SPEED = 0.95;

export const SENSITIVITY_PRESETS = {
  high: {
    travelScale: 1,
    reachScale: 1,
    depthScale: 1,
    speedScale: 1,
    angleScale: 1,
    minStraightSpeed: 0.25,
  },
  medium: {
    travelScale: 1.32,
    reachScale: 1.28,
    depthScale: 1.35,
    speedScale: 1.25,
    angleScale: 1.15,
    minStraightSpeed: 0.55,
  },
  low: {
    travelScale: 1.7,
    reachScale: 1.55,
    depthScale: 1.75,
    speedScale: 1.55,
    angleScale: 1.3,
    minStraightSpeed: 0.95,
  },
};

function resolveSensitivity(value) {
  return Object.hasOwn(SENSITIVITY_PRESETS, value) ? value : 'high';
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function visiblePoint(landmarks, index, minVisibility = VISIBILITY_THRESHOLD) {
  if (!landmarks) return null;
  const landmark = landmarks[index];
  if (!landmark) return null;
  if (!Number.isFinite(landmark.x) || !Number.isFinite(landmark.y)) return null;
  return (landmark.visibility ?? 1) >= minVisibility ? landmark : null;
}

function distance2d(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function distance3d(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

function angleAtElbow2d(shoulder, elbow, wrist) {
  const ax = shoulder.x - elbow.x;
  const ay = shoulder.y - elbow.y;
  const bx = wrist.x - elbow.x;
  const by = wrist.y - elbow.y;
  const magnitude = Math.hypot(ax, ay) * Math.hypot(bx, by);
  if (!magnitude) return 0;
  return Math.acos(clamp((ax * bx + ay * by) / magnitude, -1, 1)) * 180 / Math.PI;
}

function angleAtElbow3d(shoulder, elbow, wrist) {
  const ax = shoulder.x - elbow.x;
  const ay = shoulder.y - elbow.y;
  const az = (shoulder.z ?? 0) - (elbow.z ?? 0);
  const bx = wrist.x - elbow.x;
  const by = wrist.y - elbow.y;
  const bz = (wrist.z ?? 0) - (elbow.z ?? 0);
  const magnitude = Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz);
  if (!magnitude) return 0;
  return Math.acos(clamp((ax * bx + ay * by + az * bz) / magnitude, -1, 1)) * 180 / Math.PI;
}

function smoothingAlpha(dt, cutoff) {
  const r = 2 * Math.PI * cutoff * dt;
  return r / (r + 1);
}

function createScalarFilter(minCutoff = FILTER_MIN_CUTOFF, beta = FILTER_BETA, dCutoff = FILTER_D_CUTOFF) {
  let value = null;
  let derivative = 0;

  return {
    filter(next, dt) {
      if (!Number.isFinite(next)) return value;
      if (value === null) {
        value = next;
        derivative = 0;
        return value;
      }
      const safeDt = clamp(dt, MIN_DT_SEC, MAX_DT_SEC);
      const rawDerivative = (next - value) / safeDt;
      const dAlpha = smoothingAlpha(safeDt, dCutoff);
      derivative += dAlpha * (rawDerivative - derivative);
      const cutoff = minCutoff + beta * Math.abs(derivative);
      const alpha = smoothingAlpha(safeDt, cutoff);
      value += alpha * (next - value);
      return value;
    },
    get current() {
      return value;
    },
    reset() {
      value = null;
      derivative = 0;
    },
  };
}

function createPointFilter(is3d = false) {
  const fx = createScalarFilter();
  const fy = createScalarFilter();
  const fz = is3d ? createScalarFilter() : null;

  return {
    filter(point, dt) {
      if (!point) return null;
      const x = fx.filter(point.x, dt);
      const y = fy.filter(point.y, dt);
      if (is3d) {
        const z = fz.filter(point.z ?? 0, dt);
        return { x, y, z };
      }
      return { x, y };
    },
    reset() {
      fx.reset();
      fy.reset();
      fz?.reset();
    },
  };
}

function torsoHeight(landmarks, is3d = false) {
  const distFn = is3d ? distance3d : distance2d;
  const segments = [];
  const ls = visiblePoint(landmarks, LANDMARKS.leftShoulder);
  const lh = visiblePoint(landmarks, LANDMARKS.leftHip);
  if (ls && lh) segments.push(distFn(ls, lh));
  const rs = visiblePoint(landmarks, LANDMARKS.rightShoulder);
  const rh = visiblePoint(landmarks, LANDMARKS.rightHip);
  if (rs && rh) segments.push(distFn(rs, rh));
  if (!segments.length) return 0;
  return segments.reduce((sum, v) => sum + v, 0) / segments.length;
}

function createArmState() {
  return {
    phase: 'seeking-guard',
    guardFrames: 0,
    recoveryFrames: 0,
    quietRecoveryFrames: 0,
    chinGuard: false,
    // Separate 2D and 3D filtered signals so coordinate spaces never jump mid-punch.
    relWrist2dFilter: createPointFilter(false),
    angle2dFilter: createScalarFilter(2.2, 0.08, 1.0),
    relWrist3dFilter: createPointFilter(true),
    angle3dFilter: createScalarFilter(2.2, 0.08, 1.0),
    relWrist2d: null,
    reach2d: null,
    angle2d: null,
    relWrist3d: null,
    reach3d: null,
    angle3d: null,
    hasWorld: false,
    // Guard baselines for both coordinate spaces.
    guardRelWrist2d: null,
    guardReach2d: null,
    guardAngle2d: null,
    guardRelWrist3d: null,
    guardReach3d: null,
    guardAngle3d: null,
    // Peak extension reached during the current strike (for dynamic recovery).
    peakReach2d: null,
    peakReach3d: null,
    speed: 0,
    visibility: 0,
    lastPunch: -Infinity,
    lastPunchKind: null,
    lastSeenAt: null,
    lastUpdateAt: null,
  };
}

function snapshotBaseline(state) {
  state.guardRelWrist2d = state.relWrist2d ? { ...state.relWrist2d } : null;
  state.guardReach2d = state.reach2d;
  state.guardAngle2d = state.angle2d;
  if (state.hasWorld && state.relWrist3d) {
    state.guardRelWrist3d = { ...state.relWrist3d };
    state.guardReach3d = state.reach3d;
    state.guardAngle3d = state.angle3d;
  } else {
    state.guardRelWrist3d = null;
    state.guardReach3d = null;
    state.guardAngle3d = null;
  }
  state.peakReach2d = state.reach2d;
  state.peakReach3d = state.hasWorld ? state.reach3d : null;
}

function blendBaseline(state, alpha = 0.25) {
  if (state.relWrist2d && state.guardRelWrist2d) {
    state.guardRelWrist2d = {
      x: state.guardRelWrist2d.x + (state.relWrist2d.x - state.guardRelWrist2d.x) * alpha,
      y: state.guardRelWrist2d.y + (state.relWrist2d.y - state.guardRelWrist2d.y) * alpha,
    };
    state.guardReach2d += (state.reach2d - state.guardReach2d) * alpha;
    state.guardAngle2d += (state.angle2d - state.guardAngle2d) * alpha;
  }
  if (state.hasWorld && state.relWrist3d) {
    if (!state.guardRelWrist3d) {
      state.guardRelWrist3d = { ...state.relWrist3d };
      state.guardReach3d = state.reach3d;
      state.guardAngle3d = state.angle3d;
    } else {
      state.guardRelWrist3d = {
        x: state.guardRelWrist3d.x + (state.relWrist3d.x - state.guardRelWrist3d.x) * alpha,
        y: state.guardRelWrist3d.y + (state.relWrist3d.y - state.guardRelWrist3d.y) * alpha,
        z: state.guardRelWrist3d.z + (state.relWrist3d.z - state.guardRelWrist3d.z) * alpha,
      };
      state.guardReach3d += (state.reach3d - state.guardReach3d) * alpha;
      state.guardAngle3d += (state.angle3d - state.guardAngle3d) * alpha;
    }
  }
}

function isPointNearGuard(relWrist, reach, angle, chinGuard) {
  if (chinGuard) return true;
  if (reach === null || angle === null) return false;
  return reach < 1.15 && angle >= 25 && angle <= 166;
}

export function createPunchDetector(options = {}) {
  const arms = { left: createArmState(), right: createArmState() };
  let sensitivity = resolveSensitivity(options.sensitivity);
  let chinGuardActive = false;
  let lastPoseSeenAt = null;
  let lastFrontalImageScale = 0;
  let smoothWorldScale = 0;
  let trackingQuality = 'lost';

  function reset() {
    Object.assign(arms, { left: createArmState(), right: createArmState() });
    chinGuardActive = false;
    lastPoseSeenAt = null;
    lastFrontalImageScale = 0;
    smoothWorldScale = 0;
    trackingQuality = 'lost';
  }

  function setSensitivity(next) {
    sensitivity = resolveSensitivity(next);
  }

  function getSensitivity() {
    return sensitivity;
  }

  function handleMissing(now) {
    if (lastPoseSeenAt !== null && now - lastPoseSeenAt > LANDMARK_GRACE_MS) {
      reset();
    } else {
      trackingQuality = lastPoseSeenAt === null ? 'lost' : 'low';
      arms.left.speed = 0;
      arms.right.speed = 0;
    }
  }

  function update(landmarks, shoulderWidth, now, stance = 'orthodox', worldLandmarks) {
    if (!landmarks || !landmarks.length) {
      handleMissing(now);
      return [];
    }

    const preset = SENSITIVITY_PRESETS[sensitivity];
    const leftShoulder = visiblePoint(landmarks, LANDMARKS.leftShoulder);
    const rightShoulder = visiblePoint(landmarks, LANDMARKS.rightShoulder);
    const rawImageShoulder = Number.isFinite(shoulderWidth) && shoulderWidth > 0
      ? shoulderWidth
      : (leftShoulder && rightShoulder ? distance2d(leftShoulder, rightShoulder) : 0);
    const imageTorsoScale = torsoHeight(landmarks, false) * SHOULDER_TO_TORSO_RATIO;

    // Maintain a frontal scale reference so turning side-on never blows up 2D ratios.
    if (rawImageShoulder > 0.06 && (!imageTorsoScale || rawImageShoulder >= imageTorsoScale * 0.6)) {
      lastFrontalImageScale = lastFrontalImageScale
        ? lastFrontalImageScale + (rawImageShoulder - lastFrontalImageScale) * 0.12
        : rawImageShoulder;
    }

    // Separate metric 3D world scale (never mixed with normalized 2D image coordinates).
    const worldLeftShoulder = visiblePoint(worldLandmarks, LANDMARKS.leftShoulder);
    const worldRightShoulder = visiblePoint(worldLandmarks, LANDMARKS.rightShoulder);
    const rawWorldShoulder = worldLeftShoulder && worldRightShoulder
      ? distance3d(worldLeftShoulder, worldRightShoulder)
      : 0;
    const worldTorsoScale = torsoHeight(worldLandmarks, true) * SHOULDER_TO_TORSO_RATIO;
    const rawWorldScale = Math.max(rawWorldShoulder, worldTorsoScale);
    if (rawWorldScale > 0.02) {
      smoothWorldScale = smoothWorldScale
        ? smoothWorldScale + (rawWorldScale - smoothWorldScale) * 0.1
        : rawWorldScale;
    }
    const worldScale = smoothWorldScale > 0.02 ? smoothWorldScale : rawWorldScale;

    const imageScale = Math.max(rawImageShoulder, imageTorsoScale, lastFrontalImageScale * 0.72, 0.12);
    const hasValidScale = rawImageShoulder > 0.02 || imageTorsoScale > 0.02 || rawWorldScale > 0.02;
    if (!Number.isFinite(imageScale) || !hasValidScale) {
      handleMissing(now);
      return [];
    }

    lastPoseSeenAt = now;

    // Chin guard check using pure 2D image scale with hysteresis.
    const mouthLeft = visiblePoint(landmarks, LANDMARKS.mouthLeft);
    const mouthRight = visiblePoint(landmarks, LANDMARKS.mouthRight);
    const mouth = mouthLeft && mouthRight
      ? { x: (mouthLeft.x + mouthRight.x) / 2, y: (mouthLeft.y + mouthRight.y) / 2 }
      : visiblePoint(landmarks, LANDMARKS.nose);
    const leftWrist2d = visiblePoint(landmarks, LANDMARKS.leftWrist);
    const rightWrist2d = visiblePoint(landmarks, LANDMARKS.rightWrist);
    const chinThreshold = chinGuardActive ? CHIN_GUARD_EXIT_RATIO : CHIN_GUARD_ENTER_RATIO;
    const bothHandsNearChin = Boolean(
      mouth && leftWrist2d && rightWrist2d
      && distance2d(leftWrist2d, mouth) / imageScale <= chinThreshold
      && distance2d(rightWrist2d, mouth) / imageScale <= chinThreshold,
    );
    chinGuardActive = bothHandsNearChin;

    const leadSide = stance === 'orthodox' ? 'left' : 'right';
    const candidates = [];
    let trackedArms = 0;
    let totalVisibility = 0;

    for (const side of ['left', 'right']) {
      const otherSide = side === 'left' ? 'right' : 'left';
      const shoulder = visiblePoint(landmarks, LANDMARKS[`${side}Shoulder`]);
      const otherShoulder = visiblePoint(landmarks, LANDMARKS[`${otherSide}Shoulder`]);
      const elbow = visiblePoint(landmarks, LANDMARKS[`${side}Elbow`]);
      const wrist = visiblePoint(landmarks, LANDMARKS[`${side}Wrist`]);
      const state = arms[side];

      if (!shoulder || !elbow || !wrist) {
        if (state.lastSeenAt === null || now - state.lastSeenAt > LANDMARK_GRACE_MS) {
          Object.assign(state, createArmState());
        } else {
          state.speed *= 0.7;
        }
        continue;
      }

      if (state.lastSeenAt !== null && now - state.lastSeenAt > LANDMARK_GRACE_MS) {
        Object.assign(state, createArmState());
      }

      const dt = state.lastUpdateAt !== null
        ? clamp((now - state.lastUpdateAt) / 1000, MIN_DT_SEC, MAX_DT_SEC)
        : 1 / 30;
      state.lastSeenAt = now;
      state.lastUpdateAt = now;

      const avgVis = ((shoulder.visibility ?? 1) + (elbow.visibility ?? 1) + (wrist.visibility ?? 1)) / 3;
      state.visibility = avgVis;
      trackedArms += 1;
      totalVisibility += avgVis;

      // Shoulder-relative 2D coordinates cancel out footwork, bobbing, and body translation.
      const prevRel2d = state.relWrist2d;
      const rawRel2d = {
        x: (wrist.x - shoulder.x) / imageScale,
        y: (wrist.y - shoulder.y) / imageScale,
      };
      state.relWrist2d = state.relWrist2dFilter.filter(rawRel2d, dt);
      state.reach2d = Math.hypot(state.relWrist2d.x, state.relWrist2d.y);
      state.angle2d = state.angle2dFilter.filter(angleAtElbow2d(shoulder, elbow, wrist), dt);

      const speed2d = prevRel2d ? distance2d(state.relWrist2d, prevRel2d) / dt : 0;

      // Shoulder-relative 3D world coordinates when valid.
      const worldShoulder = visiblePoint(worldLandmarks, LANDMARKS[`${side}Shoulder`]);
      const worldOtherShoulder = visiblePoint(worldLandmarks, LANDMARKS[`${otherSide}Shoulder`]);
      const worldElbow = visiblePoint(worldLandmarks, LANDMARKS[`${side}Elbow`]);
      const worldWrist = visiblePoint(worldLandmarks, LANDMARKS[`${side}Wrist`]);
      const hasWorld = Boolean(worldScale > 0.02 && worldShoulder && worldElbow && worldWrist);
      const prevRel3d = state.hasWorld ? state.relWrist3d : null;
      state.hasWorld = hasWorld;

      let speed3d = 0;
      if (hasWorld) {
        const rawRel3d = {
          x: (worldWrist.x - worldShoulder.x) / worldScale,
          y: (worldWrist.y - worldShoulder.y) / worldScale,
          z: ((worldWrist.z ?? 0) - (worldShoulder.z ?? 0)) / worldScale,
        };
        state.relWrist3d = state.relWrist3dFilter.filter(rawRel3d, dt);
        state.reach3d = Math.hypot(state.relWrist3d.x, state.relWrist3d.y, state.relWrist3d.z);
        state.angle3d = state.angle3dFilter.filter(angleAtElbow3d(worldShoulder, worldElbow, worldWrist), dt);
        speed3d = prevRel3d ? distance3d(state.relWrist3d, prevRel3d) / dt : 0;
      } else {
        state.relWrist3d = null;
        state.reach3d = null;
        state.angle3d = null;
        state.relWrist3dFilter.reset();
        state.angle3dFilter.reset();
      }

      const speed = Math.max(speed2d, speed3d);
      state.speed = speed;

      const activeReach = hasWorld ? state.reach3d : state.reach2d;
      const activeAngle = hasWorld ? state.angle3d : state.angle2d;
      const inGuard = isPointNearGuard(
        hasWorld ? state.relWrist3d : state.relWrist2d,
        activeReach,
        activeAngle,
        bothHandsNearChin,
      );

      if (state.phase === 'seeking-guard') {
        state.guardFrames = inGuard ? state.guardFrames + 1 : 0;
        if (state.guardFrames >= GUARD_FRAMES) {
          state.phase = 'armed';
          state.chinGuard = bothHandsNearChin;
          snapshotBaseline(state);
        }
        continue;
      }

      if (state.phase === 'recovering') {
        // Track peak extension reached during the punch so recovery works even if the boxer steps away.
        if (state.reach2d !== null) {
          state.peakReach2d = Math.max(state.peakReach2d ?? state.reach2d, state.reach2d);
        }
        if (hasWorld && state.reach3d !== null) {
          state.peakReach3d = Math.max(state.peakReach3d ?? state.reach3d, state.reach3d);
        }

        if (now - state.lastPunch < PUNCH_COOLDOWN_MS) {
          state.recoveryFrames = 0;
          state.quietRecoveryFrames = 0;
          continue;
        }

        const relDist2d = state.guardRelWrist2d ? distance2d(state.relWrist2d, state.guardRelWrist2d) : Infinity;
        const relDist3d = hasWorld && state.guardRelWrist3d
          ? distance3d(state.relWrist3d, state.guardRelWrist3d)
          : Infinity;
        const guardBaseReach = hasWorld && state.guardReach3d !== null ? state.guardReach3d : state.guardReach2d;
        const nearBaseline = Math.min(relDist2d, relDist3d) < GUARD_REARM_REL_DIST
          && activeReach <= guardBaseReach + GUARD_REARM_REACH_MARGIN;

        const peakReach = hasWorld && state.peakReach3d !== null ? state.peakReach3d : state.peakReach2d;
        const extension = Math.max(0, (peakReach ?? activeReach) - (guardBaseReach ?? activeReach));
        const retracted = (peakReach ?? activeReach) - activeReach;
        const retractedEnough = extension >= 0.08
          && retracted >= Math.max(GUARD_RETRACT_MIN, extension * GUARD_RETRACT_FRACTION);

        const returnedToGuard = ((nearBaseline && inGuard)
          || (retractedEnough && inGuard))
          && speed <= RECOVERY_MAX_SPEED;

        // Fallback so compact hooks or guard shifts never leave an arm stuck in recovering.
        const settledInGuard = inGuard
          && activeReach < 0.95
          && activeAngle <= 145
          && speed <= BASELINE_MAX_SPEED;
        state.quietRecoveryFrames = settledInGuard ? state.quietRecoveryFrames + 1 : 0;

        state.recoveryFrames = returnedToGuard ? state.recoveryFrames + 1 : 0;
        if (state.recoveryFrames >= RECOVERY_FRAMES || state.quietRecoveryFrames >= QUIET_REARM_FRAMES) {
          state.phase = 'armed';
          state.recoveryFrames = 0;
          state.quietRecoveryFrames = 0;
          state.chinGuard = bothHandsNearChin;
          snapshotBaseline(state);
        }
        continue;
      }

      // Phase === 'armed'
      if (bothHandsNearChin && !state.chinGuard) {
        state.chinGuard = true;
      }

      const useWorldBaseline = hasWorld && state.guardRelWrist3d !== null && state.guardReach3d !== null;
      const dx2d = state.guardRelWrist2d ? state.relWrist2d.x - state.guardRelWrist2d.x : 0;
      const dy2d = state.guardRelWrist2d ? state.relWrist2d.y - state.guardRelWrist2d.y : 0;
      const travel2d = Math.hypot(dx2d, dy2d);
      const horiz2d = Math.abs(dx2d);
      const vert2d = Math.abs(dy2d);
      const reachDelta2d = state.guardReach2d !== null ? state.reach2d - state.guardReach2d : 0;
      const angleDelta2d = state.guardAngle2d !== null ? state.angle2d - state.guardAngle2d : 0;

      const dx3d = useWorldBaseline ? state.relWrist3d.x - state.guardRelWrist3d.x : 0;
      const dy3d = useWorldBaseline ? state.relWrist3d.y - state.guardRelWrist3d.y : 0;
      const travel3d = useWorldBaseline ? distance3d(state.relWrist3d, state.guardRelWrist3d) : 0;
      const horiz3d = Math.abs(dx3d);
      const vert3d = Math.abs(dy3d);
      const depthForward3d = useWorldBaseline ? -(state.relWrist3d.z - state.guardRelWrist3d.z) : 0;
      const depthAbs3d = useWorldBaseline ? Math.abs(state.relWrist3d.z - state.guardRelWrist3d.z) : 0;
      const reachDelta3d = useWorldBaseline ? state.reach3d - state.guardReach3d : 0;
      const angleDelta3d = useWorldBaseline ? state.angle3d - state.guardAngle3d : 0;

      const primaryTravel = useWorldBaseline ? Math.max(travel3d, travel2d * 0.9) : travel2d;
      const primaryReachDelta = useWorldBaseline ? reachDelta3d : reachDelta2d;
      const primaryAngleDelta = useWorldBaseline ? angleDelta3d : angleDelta2d;
      const primaryAngle = useWorldBaseline ? state.angle3d : state.angle2d;
      const primaryHoriz = useWorldBaseline ? Math.max(horiz3d, horiz2d * 0.85) : horiz2d;
      const primaryVert = useWorldBaseline ? Math.max(vert3d, vert2d * 0.85) : vert2d;
      const primaryDy = useWorldBaseline ? dy3d : dy2d;

      // Inward horizontal sweep toward/across the chest midline (coordinate-system agnostic).
      const inwardSign2d = otherShoulder ? Math.sign(otherShoulder.x - shoulder.x) : 0;
      const inwardSign3d = worldOtherShoulder && worldShoulder
        ? Math.sign(worldOtherShoulder.x - worldShoulder.x)
        : inwardSign2d;
      const inwardSweep = useWorldBaseline
        ? Math.max(dx3d * inwardSign3d, dx2d * inwardSign2d * 0.85)
        : dx2d * inwardSign2d;

      // Adapt baseline slowly only while the hand is quiet in guard.
      const maxBaselineTravel = state.chinGuard ? CHIN_BASELINE_MAX_TRAVEL : BASELINE_MAX_TRAVEL;
      if (inGuard && speed < BASELINE_MAX_SPEED && primaryTravel < maxBaselineTravel && depthAbs3d < 0.04) {
        blendBaseline(state, 0.35);
        continue;
      }

      if (now - state.lastPunch < PUNCH_COOLDOWN_MS) continue;

      // Ignore casual downward guard drops (lowering arms to rest or touch controls).
      const downwardDrop = primaryDy > 0.06
        && primaryDy > primaryHoriz * 1.5
        && depthForward3d < 0.06 * preset.depthScale
        && speed < 1.35;
      if (downwardDrop) {
        blendBaseline(state, 0.2);
        continue;
      }

      const minTravel = (state.chinGuard ? 0.085 : 0.1) * preset.travelScale;
      const minReach = (state.chinGuard ? 0.055 : 0.07) * preset.reachScale;
      const minDepthForward = 0.06 * preset.depthScale;
      const minAngleDelta = 16 * preset.angleScale;
      const minHookTravel = 0.14 * preset.travelScale;
      const minHookSpeed = 0.55 * preset.speedScale;

      const bentElbow = primaryAngle >= 30 && primaryAngle <= 125;
      const elbowNotSnappingStraight = primaryAngleDelta < 28;
      const lateralDominatesDepth = !useWorldBaseline || horiz3d >= depthForward3d * 0.9;
      const inwardHookArc = bentElbow
        && elbowNotSnappingStraight
        && inwardSweep >= Math.max(0.11 * preset.travelScale, primaryTravel * 0.45)
        && primaryTravel >= minHookTravel
        && lateralDominatesDepth
        && speed >= minHookSpeed;

      const isExtending = primaryReachDelta >= 0.03 * preset.reachScale && primaryAngleDelta >= 12 * preset.angleScale;
      const hasStrikeSpeed = speed >= preset.minStraightSpeed;
      const forwardThrust = useWorldBaseline
        && hasStrikeSpeed
        && depthForward3d >= minDepthForward
        && travel3d >= 0.07 * preset.travelScale;
      const extensionStrike = hasStrikeSpeed
        && primaryReachDelta >= minReach
        && (primaryTravel >= minTravel * 0.85 || primaryAngleDelta >= minAngleDelta);
      const lateralArcStrike = !isExtending
        && primaryTravel >= minHookTravel
        && (primaryHoriz >= 0.075 * preset.travelScale || primaryVert >= 0.09 * preset.travelScale)
        && primaryReachDelta < 0.04
        && primaryAngle >= 30 && primaryAngle <= 130
        && speed >= minHookSpeed;

      if (!inwardHookArc && !forwardThrust && !extensionStrike && !lateralArcStrike) {
        continue;
      }

      // Classify curved lateral (hook) vs straight (jab/cross).
      // Bent-elbow inward sweep takes priority so real hooks with moderate forward reach are not misclassified.
      const bentInwardSweep = bentElbow
        && elbowNotSnappingStraight
        && inwardSweep >= Math.max(0.1 * preset.travelScale, primaryTravel * 0.45)
        && lateralDominatesDepth;
      const straightSignal = !bentInwardSweep && (
        forwardThrust
        || primaryAngle >= 122
        || (primaryReachDelta >= 0.07 * preset.reachScale && (primaryAngleDelta >= 18 * preset.angleScale || primaryAngle >= 112))
      );
      const compactHookSignal = !forwardThrust
        && !straightSignal
        && primaryAngle >= 30
        && primaryAngle <= 130
        && primaryReachDelta < 0.04
        && (primaryHoriz >= 0.06 * preset.travelScale || primaryVert >= 0.08 * preset.travelScale);

      let kind = null;
      if (inwardHookArc || bentInwardSweep || compactHookSignal) {
        kind = 'hook';
      } else if (straightSignal) {
        kind = side === leadSide ? 'jab' : 'cross';
      } else if (lateralArcStrike) {
        kind = 'hook';
      }

      if (kind) {
        const score = primaryTravel
          + Math.max(0, primaryReachDelta) * 1.4
          + Math.max(0, depthForward3d) * 1.5
          + Math.max(0, inwardSweep) * 0.9;
        candidates.push({ side, kind, score });
      }
    }

    // Update overall tracking quality summary for UI feedback.
    if (trackedArms === 0) {
      trackingQuality = 'low';
    } else {
      const meanVis = totalVisibility / trackedArms;
      if (trackedArms === 2 && meanVis >= 0.72 && imageScale >= 0.11) {
        trackingQuality = 'good';
      } else if (meanVis >= 0.5 && imageScale >= 0.08) {
        trackingQuality = 'fair';
      } else {
        trackingQuality = 'low';
      }
    }

    if (!candidates.length) return [];

    // Award the strongest strike on this frame without locking the opposite arm,
    // so rapid 1-2 combos can still register on the following frame.
    candidates.sort((a, b) => b.score - a.score);
    const winner = candidates[0];
    const winnerArm = arms[winner.side];
    winnerArm.phase = 'recovering';
    winnerArm.recoveryFrames = 0;
    winnerArm.quietRecoveryFrames = 0;
    winnerArm.lastPunch = now;
    winnerArm.lastPunchKind = winner.kind;
    winnerArm.peakReach2d = winnerArm.reach2d;
    winnerArm.peakReach3d = winnerArm.hasWorld ? winnerArm.reach3d : null;

    return [winner.kind];
  }

  function getState() {
    return {
      sensitivity,
      chinGuardActive,
      trackingQuality,
      arms: {
        left: {
          phase: arms.left.phase,
          speed: arms.left.speed,
          visibility: arms.left.visibility,
          lastPunch: arms.left.lastPunch,
          lastPunchKind: arms.left.lastPunchKind,
        },
        right: {
          phase: arms.right.phase,
          speed: arms.right.speed,
          visibility: arms.right.visibility,
          lastPunch: arms.right.lastPunch,
          lastPunchKind: arms.right.lastPunchKind,
        },
      },
    };
  }

  return {
    update,
    reset,
    setSensitivity,
    getSensitivity,
    isChinGuardActive: () => chinGuardActive,
    getState,
  };
}
