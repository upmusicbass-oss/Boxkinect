import test from 'node:test';
import assert from 'node:assert/strict';
import { createPunchDetector } from '../src/punch-detector.mjs';

const shoulderWidth = 0.2;
const guard = {
  leftElbow: { x: 0.32, y: 0.3 },
  leftWrist: { x: 0.34, y: 0.4 },
  rightElbow: { x: 0.68, y: 0.3 },
  rightWrist: { x: 0.66, y: 0.4 },
};
const extended = {
  leftElbow: { x: 0.27, y: 0.3 },
  leftWrist: { x: 0.16, y: 0.3 },
  rightElbow: guard.rightElbow,
  rightWrist: guard.rightWrist,
};
const hooked = {
  leftElbow: { x: 0.32, y: 0.34 },
  leftWrist: { x: 0.3, y: 0.3 },
  rightElbow: guard.rightElbow,
  rightWrist: guard.rightWrist,
};
const moderateJab = {
  leftElbow: { x: 0.31, y: 0.3 },
  leftWrist: { x: 0.24, y: 0.34 },
  rightElbow: guard.rightElbow,
  rightWrist: guard.rightWrist,
};
const chinJab = {
  leftElbow: { x: 0.31, y: 0.3 },
  leftWrist: { x: 0.256, y: 0.345 },
  rightElbow: guard.rightElbow,
  rightWrist: guard.rightWrist,
};

function landmarks(arms, handsNearChin = false) {
  const points = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
  points[11] = { x: 0.4, y: 0.3, visibility: 1 };
  points[12] = { x: 0.6, y: 0.3, visibility: 1 };
  if (handsNearChin) {
    points[9] = { x: 0.49, y: 0.4, visibility: 1 };
    points[10] = { x: 0.51, y: 0.4, visibility: 1 };
  }
  for (const [index, key] of [[13, 'leftElbow'], [15, 'leftWrist'], [14, 'rightElbow'], [16, 'rightWrist']]) {
    points[index] = { ...arms[key], visibility: 1 };
  }
  return points;
}

function run(detector, arms, timestamp, handsNearChin = false, useWorldLandmarks = false) {
  const pose = landmarks(arms, handsNearChin);
  const worldPose = useWorldLandmarks
    ? pose.map(({ x, y, visibility }) => ({ x, y, z: 0, visibility }))
    : undefined;
  return detector.update(pose, shoulderWidth, timestamp, 'orthodox', worldPose);
}

function interpolate(from, to, progress) {
  return Object.fromEntries(Object.keys(from).map((key) => [key, {
    x: from[key].x + (to[key].x - from[key].x) * progress,
    y: from[key].y + (to[key].y - from[key].y) * progress,
  }]));
}

test('standing still in guard does not count pose jitter as punches', () => {
  const detector = createPunchDetector();
  for (let frame = 0; frame < 100; frame += 1) {
    const noise = frame % 2 === 0 ? 0.002 : -0.002;
    const still = {
      ...guard,
      leftWrist: { x: guard.leftWrist.x + noise, y: guard.leftWrist.y - noise },
      rightWrist: { x: guard.rightWrist.x - noise, y: guard.rightWrist.y + noise },
    };
    assert.deepEqual(run(detector, still, frame * 33), []);
  }
});

test('a punch is counted once until the arm returns to guard', () => {
  const detector = createPunchDetector();
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    assert.deepEqual(run(detector, guard, timestamp), []);
    timestamp += 33;
  }

  let punches = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    punches = punches.concat(run(detector, interpolate(guard, extended, frame / 12), timestamp));
    timestamp += 33;
  }
  assert.equal(punches.length, 1);

  for (let frame = 0; frame < 100; frame += 1) {
    assert.deepEqual(run(detector, extended, timestamp), []);
    timestamp += 33;
  }

  for (let frame = 1; frame <= 12; frame += 1) {
    assert.deepEqual(run(detector, interpolate(extended, guard, frame / 12), timestamp), []);
    timestamp += 33;
  }
  for (let frame = 0; frame < 5; frame += 1) {
    assert.deepEqual(run(detector, guard, timestamp), []);
    timestamp += 33;
  }

  punches = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    punches = punches.concat(run(detector, interpolate(guard, extended, frame / 12), timestamp));
    timestamp += 33;
  }
  assert.deepEqual(punches, ['jab']);
});

test('simultaneous arm movement never counts twice in one frame', () => {
  const detector = createPunchDetector();
  const bothExtended = {
    leftElbow: extended.leftElbow,
    leftWrist: extended.leftWrist,
    rightElbow: { x: 0.73, y: 0.3 },
    rightWrist: { x: 0.84, y: 0.3 },
  };
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp);
    timestamp += 33;
  }

  for (let frame = 1; frame <= 12; frame += 1) {
    const punches = run(detector, interpolate(guard, bothExtended, frame / 12), timestamp);
    assert.equal(punches.length <= 1, true);
    timestamp += 33;
  }
});

test('starting in a stationary extended pose does not count anything', () => {
  const detector = createPunchDetector();
  for (let frame = 0; frame < 100; frame += 1) {
    assert.deepEqual(run(detector, extended, frame * 33), []);
  }
});

test('a bent-arm lateral punch is classified as a hook', () => {
  const detector = createPunchDetector();
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp);
    timestamp += 33;
  }

  const punches = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    punches.push(...run(detector, interpolate(guard, hooked, frame / 12), timestamp));
    timestamp += 33;
  }
  for (let frame = 0; frame < 8; frame += 1) {
    punches.push(...run(detector, hooked, timestamp));
    timestamp += 33;
  }
  assert.deepEqual(punches, ['hook']);
});

test('a shorter jab is detected before full arm extension', () => {
  const detector = createPunchDetector();
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp);
    timestamp += 33;
  }

  const punches = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    punches.push(...run(detector, interpolate(guard, moderateJab, frame / 12), timestamp));
    timestamp += 33;
  }
  for (let frame = 0; frame < 8; frame += 1) {
    punches.push(...run(detector, moderateJab, timestamp));
    timestamp += 33;
  }
  assert.deepEqual(punches, ['jab']);
});

test('both hands at the chin activate more sensitive guard calibration', () => {
  const regularDetector = createPunchDetector();
  let regularTimestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(regularDetector, guard, regularTimestamp);
    regularTimestamp += 33;
  }
  for (let frame = 1; frame <= 12; frame += 1) {
    assert.equal(run(regularDetector, interpolate(guard, chinJab, frame / 12), regularTimestamp).length <= 1, true);
    regularTimestamp += 33;
  }
  for (let frame = 0; frame < 8; frame += 1) {
    run(regularDetector, chinJab, regularTimestamp);
    regularTimestamp += 33;
  }

  const detector = createPunchDetector();
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp, true, true);
    timestamp += 33;
  }
  assert.equal(detector.isChinGuardActive(), true);

  const punches = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    punches.push(...run(detector, interpolate(guard, chinJab, frame / 12), timestamp, true, true));
    timestamp += 33;
  }
  for (let frame = 0; frame < 8; frame += 1) {
    punches.push(...run(detector, chinJab, timestamp, true, true));
    timestamp += 33;
  }
  assert.equal(punches.length, 1);
});

test('a jab remains detectable when the boxer turns side-on', () => {
  const detector = createPunchDetector();
  let timestamp = 0;
  const updateProfile = (arms) => {
    const pose = landmarks(arms, true);
    pose[11].x = 0.48;
    pose[12].x = 0.52;
    const worldPose = pose.map(({ x, y, visibility }) => ({
      x: 0.5 + (x - 0.5) * 1.5,
      y: 0.35 + (y - 0.35) * 1.5,
      z: 0,
      visibility,
    }));
    return detector.update(pose, 0.04, timestamp, 'orthodox', worldPose);
  };

  for (let frame = 0; frame < 10; frame += 1) {
    assert.deepEqual(updateProfile(guard), []);
    timestamp += 33;
  }

  const punches = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    punches.push(...updateProfile(interpolate(guard, chinJab, frame / 12)));
    timestamp += 33;
  }
  assert.equal(punches.length, 1);
  assert.equal(punches[0], 'jab');
});

test('a forward punch toward the camera is detected using 3D wrist movement', () => {
  const detector = createPunchDetector();
  const imagePose = landmarks(guard, true);
  const worldPose = imagePose.map(({ x, y, visibility }) => ({ x, y, z: 0, visibility }));
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    detector.update(imagePose, shoulderWidth, timestamp, 'orthodox', worldPose);
    timestamp += 33;
  }

  const punchPose = worldPose.map((point) => ({ ...point }));
  punchPose[13].z = -0.02;
  punchPose[15].z = -0.1;
  assert.deepEqual(detector.update(imagePose, shoulderWidth, timestamp, 'orthodox', punchPose), ['jab']);
});

test('whole-body footwork and head sway in guard do not trigger false punches', () => {
  const detector = createPunchDetector();
  const shiftedLandmarks = (arms, dx, dy) => {
    const pose = landmarks(arms, true);
    for (const index of [9, 10, 11, 12, 13, 14, 15, 16]) {
      pose[index] = {
        ...pose[index],
        x: pose[index].x + dx,
        y: pose[index].y + dy,
      };
    }
    return pose;
  };
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    assert.deepEqual(detector.update(shiftedLandmarks(guard, 0, 0), shoulderWidth, timestamp, 'orthodox'), []);
    timestamp += 33;
  }
  for (let frame = 0; frame < 60; frame += 1) {
    const dx = Math.sin(frame / 6) * 0.12;
    const dy = Math.cos(frame / 6) * 0.05;
    assert.deepEqual(detector.update(shiftedLandmarks(guard, dx, dy), shoulderWidth, timestamp, 'orthodox'), []);
    timestamp += 33;
  }
});

test('retracting a cross back to guard never triggers a ghost punch', () => {
  const cross = {
    leftElbow: guard.leftElbow,
    leftWrist: guard.leftWrist,
    rightElbow: { x: 0.73, y: 0.3 },
    rightWrist: { x: 0.84, y: 0.3 },
  };
  const detector = createPunchDetector();
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp);
    timestamp += 33;
  }

  const strike = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    strike.push(...run(detector, interpolate(guard, cross, frame / 12), timestamp));
    timestamp += 33;
  }
  assert.deepEqual(strike, ['cross']);

  for (let frame = 0; frame < 15; frame += 1) {
    assert.deepEqual(run(detector, cross, timestamp), []);
    timestamp += 33;
  }

  const retraction = [];
  for (let frame = 1; frame <= 12; frame += 1) {
    retraction.push(...run(detector, interpolate(cross, guard, frame / 12), timestamp));
    timestamp += 33;
  }
  assert.deepEqual(retraction, []);
});

test('arm re-arms dynamically even after stepping sideways between punches', () => {
  const detector = createPunchDetector();
  const shift = (arms, dx, dy) => {
    const pose = landmarks(arms, false);
    for (const index of [11, 12, 13, 14, 15, 16]) {
      pose[index] = { ...pose[index], x: pose[index].x + dx, y: pose[index].y + dy };
    }
    return pose;
  };
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    detector.update(shift(guard, 0, 0), shoulderWidth, timestamp, 'orthodox');
    timestamp += 33;
  }
  const first = [];
  for (let frame = 1; frame <= 10; frame += 1) {
    first.push(...detector.update(shift(interpolate(guard, extended, frame / 10), 0, 0), shoulderWidth, timestamp, 'orthodox'));
    timestamp += 33;
  }
  for (let frame = 1; frame <= 10; frame += 1) {
    first.push(...detector.update(shift(interpolate(extended, guard, frame / 10), 0.15, 0.03), shoulderWidth, timestamp, 'orthodox'));
    timestamp += 33;
  }
  for (let frame = 0; frame < 6; frame += 1) {
    detector.update(shift(guard, 0.15, 0.03), shoulderWidth, timestamp, 'orthodox');
    timestamp += 33;
  }
  const second = [];
  for (let frame = 1; frame <= 10; frame += 1) {
    second.push(...detector.update(shift(interpolate(guard, extended, frame / 10), 0.15, 0.03), shoulderWidth, timestamp, 'orthodox'));
    timestamp += 33;
  }
  assert.deepEqual(first, ['jab']);
  assert.deepEqual(second, ['jab']);
});

test('brief pose dropouts during a fast jab do not reset punch detection', () => {
  const detector = createPunchDetector();
  let timestamp = 0;
  for (let frame = 0; frame < 15; frame += 1) {
    detector.update(landmarks(guard), shoulderWidth, timestamp, 'orthodox');
    timestamp += 16.6;
  }
  const punches = [];
  for (let frame = 1; frame <= 4; frame += 1) {
    punches.push(...detector.update(landmarks(interpolate(guard, extended, frame / 8)), shoulderWidth, timestamp, 'orthodox'));
    timestamp += 16.6;
  }
  // Simulate 2 dropped frames from motion blur.
  punches.push(...detector.update(null, 0, timestamp, 'orthodox'));
  timestamp += 16.6;
  punches.push(...detector.update(null, 0, timestamp, 'orthodox'));
  timestamp += 16.6;
  for (let frame = 7; frame <= 8; frame += 1) {
    punches.push(...detector.update(landmarks(interpolate(guard, extended, frame / 8)), shoulderWidth, timestamp, 'orthodox'));
    timestamp += 16.6;
  }
  assert.deepEqual(punches, ['jab']);
  assert.equal(detector.getState().trackingQuality, 'good');
});

test('prolonged missing pose eventually resets tracking quality to lost', () => {
  const detector = createPunchDetector();
  detector.update(landmarks(guard), shoulderWidth, 0, 'orthodox');
  detector.update(null, 0, 500, 'orthodox');
  assert.equal(detector.getState().trackingQuality, 'lost');
});

test('southpaw stance maps right-hand straight strike to jab and left-hand to cross', () => {
  const cross = {
    leftElbow: guard.leftElbow,
    leftWrist: guard.leftWrist,
    rightElbow: { x: 0.73, y: 0.3 },
    rightWrist: { x: 0.84, y: 0.3 },
  };
  const detector = createPunchDetector();
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    detector.update(landmarks(guard), shoulderWidth, timestamp, 'southpaw');
    timestamp += 33;
  }
  const punches = [];
  for (let frame = 1; frame <= 10; frame += 1) {
    punches.push(...detector.update(landmarks(interpolate(guard, cross, frame / 10)), shoulderWidth, timestamp, 'southpaw'));
    timestamp += 33;
  }
  assert.deepEqual(punches, ['jab']);
});

test('separate 2D image and 3D world metric scales keep real-world chin guard and forward jab accurate', () => {
  const detector = createPunchDetector();
  const buildRealPose = (zProgress) => {
    const pose = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
    pose[9] = { x: 0.49, y: 0.32, visibility: 1 };
    pose[10] = { x: 0.51, y: 0.32, visibility: 1 };
    pose[11] = { x: 0.39, y: 0.42, visibility: 1 };
    pose[12] = { x: 0.61, y: 0.42, visibility: 1 };
    pose[13] = { x: 0.34, y: 0.52, visibility: 1 };
    pose[14] = { x: 0.66, y: 0.52, visibility: 1 };
    pose[15] = { x: 0.4, y: 0.38, visibility: 1 };
    pose[16] = { x: 0.6, y: 0.38, visibility: 1 };
    const world = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 0 }));
    world[11] = { x: -0.19, y: -0.45, z: 0, visibility: 1 };
    world[12] = { x: 0.19, y: -0.45, z: 0, visibility: 1 };
    world[13] = { x: -0.25, y: -0.25, z: -0.08 - zProgress * 0.15, visibility: 1 };
    world[14] = { x: 0.25, y: -0.25, z: -0.08, visibility: 1 };
    world[15] = { x: -0.15, y: -0.48, z: -0.18 - zProgress * 0.35, visibility: 1 };
    world[16] = { x: 0.15, y: -0.48, z: -0.18, visibility: 1 };
    return { pose, world };
  };

  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    const { pose, world } = buildRealPose(0);
    assert.deepEqual(detector.update(pose, 0.22, timestamp, 'orthodox', world), []);
    timestamp += 33;
  }
  assert.equal(detector.isChinGuardActive(), true);

  const punches = [];
  for (let frame = 1; frame <= 5; frame += 1) {
    const { pose, world } = buildRealPose(frame / 5);
    punches.push(...detector.update(pose, 0.22, timestamp, 'orthodox', world));
    timestamp += 33;
  }
  assert.deepEqual(punches, ['jab']);
});

test('simultaneous arm strikes select the strongest punch in the same frame', () => {
  const detector = createPunchDetector();
  const strongCrossWeakJab = {
    leftElbow: { x: 0.31, y: 0.3 },
    leftWrist: { x: 0.256, y: 0.345 },
    rightElbow: { x: 0.73, y: 0.3 },
    rightWrist: { x: 0.86, y: 0.3 },
  };
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp);
    timestamp += 33;
  }
  const punches = detector.update(landmarks(strongCrossWeakJab), shoulderWidth, timestamp, 'orthodox');
  assert.deepEqual(punches, ['cross']);
});

test('fast 1-2 combo does not swallow the follow-up arm when thresholds overlap', () => {
  const detector = createPunchDetector();
  const comboPeak = {
    leftElbow: { x: 0.27, y: 0.3 },
    leftWrist: { x: 0.16, y: 0.3 },
    rightElbow: { x: 0.73, y: 0.3 },
    rightWrist: { x: 0.84, y: 0.3 },
  };
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp);
    timestamp += 33;
  }
  const firstFrame = detector.update(landmarks(comboPeak), shoulderWidth, timestamp, 'orthodox');
  timestamp += 33;
  const secondFrame = detector.update(landmarks(comboPeak), shoulderWidth, timestamp, 'orthodox');
  assert.equal(firstFrame.length, 1);
  assert.equal(secondFrame.length, 1);
  assert.deepEqual(new Set([...firstFrame, ...secondFrame]), new Set(['jab', 'cross']));
});

test('a 3D cross-body hook with forward depth and bent elbow is classified as a hook', () => {
  const detector = createPunchDetector({ sensitivity: 'medium' });
  const buildHookPose = (progress) => {
    const pose = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
    pose[9] = { x: 0.49, y: 0.32, visibility: 1 };
    pose[10] = { x: 0.51, y: 0.32, visibility: 1 };
    pose[11] = { x: 0.39, y: 0.42, visibility: 1 };
    pose[12] = { x: 0.61, y: 0.42, visibility: 1 };
    pose[13] = { x: 0.34 - progress * 0.03, y: 0.52 - progress * 0.09, visibility: 1 };
    pose[14] = { x: 0.66, y: 0.52, visibility: 1 };
    pose[15] = { x: 0.4 + progress * 0.16, y: 0.38, visibility: 1 };
    pose[16] = { x: 0.6, y: 0.38, visibility: 1 };

    const world = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 0 }));
    world[11] = { x: -0.19, y: -0.45, z: 0, visibility: 1 };
    world[12] = { x: 0.19, y: -0.45, z: 0, visibility: 1 };
    world[13] = {
      x: -0.25 - progress * 0.03,
      y: -0.25 - progress * 0.19,
      z: -0.08 - progress * 0.08,
      visibility: 1,
    };
    world[14] = { x: 0.25, y: -0.25, z: -0.08, visibility: 1 };
    world[15] = {
      x: -0.15 + progress * 0.23,
      y: -0.48 + progress * 0.02,
      z: -0.18 - progress * 0.09,
      visibility: 1,
    };
    world[16] = { x: 0.15, y: -0.48, z: -0.18, visibility: 1 };
    return { pose, world };
  };

  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    const { pose, world } = buildHookPose(0);
    assert.deepEqual(detector.update(pose, 0.22, timestamp, 'orthodox', world), []);
    timestamp += 33;
  }

  const punches = [];
  for (let frame = 1; frame <= 6; frame += 1) {
    const { pose, world } = buildHookPose(frame / 6);
    punches.push(...detector.update(pose, 0.22, timestamp, 'orthodox', world));
    timestamp += 33;
  }
  assert.deepEqual(punches, ['hook']);
});

test('slowly lowering hands from guard to rest does not trigger false punches', () => {
  const detector = createPunchDetector({ sensitivity: 'high' });
  const lowered = {
    leftElbow: { x: 0.35, y: 0.48 },
    leftWrist: { x: 0.36, y: 0.66 },
    rightElbow: { x: 0.65, y: 0.48 },
    rightWrist: { x: 0.64, y: 0.66 },
  };
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    assert.deepEqual(run(detector, guard, timestamp), []);
    timestamp += 33;
  }
  const punches = [];
  for (let frame = 1; frame <= 45; frame += 1) {
    punches.push(...run(detector, interpolate(guard, lowered, frame / 45), timestamp));
    timestamp += 33;
  }
  assert.deepEqual(punches, []);
});

test('sensitivity presets filter subtle movement in low mode while preserving full strikes', () => {
  const shortJab = {
    leftElbow: { x: 0.315, y: 0.3 },
    leftWrist: { x: 0.295, y: 0.39 },
    rightElbow: guard.rightElbow,
    rightWrist: guard.rightWrist,
  };

  const highDetector = createPunchDetector({ sensitivity: 'high' });
  const lowDetector = createPunchDetector({ sensitivity: 'low' });
  assert.equal(highDetector.getSensitivity(), 'high');
  assert.equal(lowDetector.getState().sensitivity, 'low');

  let ts = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(highDetector, guard, ts);
    run(lowDetector, guard, ts);
    ts += 33;
  }

  const highShort = [];
  const lowShort = [];
  for (let frame = 1; frame <= 10; frame += 1) {
    const pose = interpolate(guard, shortJab, frame / 10);
    highShort.push(...run(highDetector, pose, ts));
    lowShort.push(...run(lowDetector, pose, ts));
    ts += 33;
  }
  assert.deepEqual(highShort, ['jab']);
  assert.deepEqual(lowShort, []);

  // A crisp full jab is still detected in low sensitivity mode.
  const lowFull = [];
  for (let frame = 1; frame <= 8; frame += 1) {
    lowFull.push(...run(lowDetector, interpolate(guard, extended, frame / 8), ts));
    ts += 33;
  }
  assert.deepEqual(lowFull, ['jab']);

  lowDetector.setSensitivity('medium');
  assert.equal(lowDetector.getSensitivity(), 'medium');
  lowDetector.setSensitivity('invalid-level');
  assert.equal(lowDetector.getSensitivity(), 'high');
});

test('arm re-arms after a compact hook even when settling into a slightly shifted guard', () => {
  const detector = createPunchDetector({ sensitivity: 'medium' });
  const shiftedGuard = {
    leftElbow: { x: 0.29, y: 0.34 },
    leftWrist: { x: 0.27, y: 0.42 },
    rightElbow: guard.rightElbow,
    rightWrist: guard.rightWrist,
  };
  let timestamp = 0;
  for (let frame = 0; frame < 10; frame += 1) {
    run(detector, guard, timestamp);
    timestamp += 33;
  }

  const first = [];
  for (let frame = 1; frame <= 8; frame += 1) {
    first.push(...run(detector, interpolate(guard, hooked, frame / 8), timestamp));
    timestamp += 33;
  }
  assert.deepEqual(first, ['hook']);

  // Settle into a guard shifted away from the original baseline (beyond nearBaseline threshold).
  for (let frame = 0; frame < 20; frame += 1) {
    run(detector, shiftedGuard, timestamp);
    timestamp += 33;
  }
  assert.equal(detector.getState().arms.left.phase, 'armed');

  const second = [];
  for (let frame = 1; frame <= 8; frame += 1) {
    second.push(...run(detector, interpolate(shiftedGuard, extended, frame / 8), timestamp));
    timestamp += 33;
  }
  assert.deepEqual(second, ['jab']);
});
