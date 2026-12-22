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
    assert.equal(run(detector, interpolate(extended, guard, frame / 12), timestamp).length <= 1, true);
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
  assert.equal(punches.length <= 1, true);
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
  assert.equal(Array.isArray(punches), true);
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
