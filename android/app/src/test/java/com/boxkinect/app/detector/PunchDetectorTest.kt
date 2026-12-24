package com.boxkinect.app.detector

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.cos
import kotlin.math.sin

class PunchDetectorTest {

    private data class ArmsPose(
        val leftElbow: PosePoint,
        val leftWrist: PosePoint,
        val rightElbow: PosePoint,
        val rightWrist: PosePoint,
    )

    private val shoulderWidth = 0.2f

    private val guard = ArmsPose(
        leftElbow = PosePoint(0.32f, 0.3f),
        leftWrist = PosePoint(0.34f, 0.4f),
        rightElbow = PosePoint(0.68f, 0.3f),
        rightWrist = PosePoint(0.66f, 0.4f),
    )

    private val extended = ArmsPose(
        leftElbow = PosePoint(0.27f, 0.3f),
        leftWrist = PosePoint(0.16f, 0.3f),
        rightElbow = guard.rightElbow,
        rightWrist = guard.rightWrist,
    )

    private val crossExtended = ArmsPose(
        leftElbow = guard.leftElbow,
        leftWrist = guard.leftWrist,
        rightElbow = PosePoint(0.73f, 0.3f),
        rightWrist = PosePoint(0.84f, 0.3f),
    )

    private val hooked = ArmsPose(
        leftElbow = PosePoint(0.32f, 0.34f),
        leftWrist = PosePoint(0.3f, 0.3f),
        rightElbow = guard.rightElbow,
        rightWrist = guard.rightWrist,
    )

    private fun buildLandmarks(
        arms: ArmsPose,
        handsNearChin: Boolean = false,
        dx: Float = 0f,
        dy: Float = 0f,
    ): List<PosePoint> {
        val points = MutableList(33) { PosePoint(0f, 0f, 0f, 0f) }
        points[11] = PosePoint(0.4f + dx, 0.3f + dy, 0f, 1f)
        points[12] = PosePoint(0.6f + dx, 0.3f + dy, 0f, 1f)
        if (handsNearChin) {
            points[9] = PosePoint(0.49f + dx, 0.4f + dy, 0f, 1f)
            points[10] = PosePoint(0.51f + dx, 0.4f + dy, 0f, 1f)
        }
        points[13] = arms.leftElbow.copy(x = arms.leftElbow.x + dx, y = arms.leftElbow.y + dy, visibility = 1f)
        points[15] = arms.leftWrist.copy(x = arms.leftWrist.x + dx, y = arms.leftWrist.y + dy, visibility = 1f)
        points[14] = arms.rightElbow.copy(x = arms.rightElbow.x + dx, y = arms.rightElbow.y + dy, visibility = 1f)
        points[16] = arms.rightWrist.copy(x = arms.rightWrist.x + dx, y = arms.rightWrist.y + dy, visibility = 1f)
        return points
    }

    private fun lerp(a: PosePoint, b: PosePoint, t: Float) = PosePoint(
        x = a.x + (b.x - a.x) * t,
        y = a.y + (b.y - a.y) * t,
        z = a.z + (b.z - a.z) * t,
        visibility = 1f,
    )

    private fun interpolate(from: ArmsPose, to: ArmsPose, t: Float) = ArmsPose(
        leftElbow = lerp(from.leftElbow, to.leftElbow, t),
        leftWrist = lerp(from.leftWrist, to.leftWrist, t),
        rightElbow = lerp(from.rightElbow, to.rightElbow, t),
        rightWrist = lerp(from.rightWrist, to.rightWrist, t),
    )

    @Test
    fun standingStillWithJitterDoesNotTriggerPunches() {
        val detector = PunchDetector(Sensitivity.HIGH)
        for (frame in 0 until 100) {
            val noise = if (frame % 2 == 0) 0.002f else -0.002f
            val pose = guard.copy(
                leftWrist = PosePoint(guard.leftWrist.x + noise, guard.leftWrist.y - noise),
                rightWrist = PosePoint(guard.rightWrist.x - noise, guard.rightWrist.y + noise),
            )
            assertEquals(emptyList<PunchType>(), detector.update(buildLandmarks(pose), frame * 33L))
        }
    }

    @Test
    fun jabCountsOnceAndRearmsAfterRetracting() {
        val detector = PunchDetector(Sensitivity.MEDIUM)
        var ts = 0L
        repeat(10) {
            assertEquals(emptyList<PunchType>(), detector.update(buildLandmarks(guard), ts))
            ts += 33L
        }

        val first = mutableListOf<PunchType>()
        for (frame in 1..10) {
            first += detector.update(buildLandmarks(interpolate(guard, extended, frame / 10f)), ts)
            ts += 33L
        }
        assertEquals(listOf(PunchType.JAB), first)

        repeat(40) {
            assertEquals(emptyList<PunchType>(), detector.update(buildLandmarks(extended), ts))
            ts += 33L
        }

        for (frame in 1..12) {
            assertEquals(emptyList<PunchType>(), detector.update(buildLandmarks(interpolate(extended, guard, frame / 12f)), ts))
            ts += 33L
        }
        repeat(5) {
            assertEquals(emptyList<PunchType>(), detector.update(buildLandmarks(guard), ts))
            ts += 33L
        }

        val second = mutableListOf<PunchType>()
        for (frame in 1..10) {
            second += detector.update(buildLandmarks(interpolate(guard, extended, frame / 10f)), ts)
            ts += 33L
        }
        assertEquals(listOf(PunchType.JAB), second)
    }

    @Test
    fun southpawMapsRightStraightToJab() {
        val detector = PunchDetector(Sensitivity.MEDIUM)
        var ts = 0L
        repeat(10) {
            detector.update(buildLandmarks(guard), ts, Stance.SOUTHPAW)
            ts += 33L
        }
        val punches = mutableListOf<PunchType>()
        for (frame in 1..10) {
            punches += detector.update(buildLandmarks(interpolate(guard, crossExtended, frame / 10f)), ts, Stance.SOUTHPAW)
            ts += 33L
        }
        assertEquals(listOf(PunchType.JAB), punches)
    }

    @Test
    fun fastOneTwoComboDoesNotSwallowSecondArm() {
        val detector = PunchDetector(Sensitivity.HIGH)
        val both = ArmsPose(
            leftElbow = extended.leftElbow,
            leftWrist = extended.leftWrist,
            rightElbow = crossExtended.rightElbow,
            rightWrist = crossExtended.rightWrist,
        )
        var ts = 0L
        repeat(10) {
            detector.update(buildLandmarks(guard), ts)
            ts += 33L
        }
        val frame1 = detector.update(buildLandmarks(both), ts)
        ts += 33L
        val frame2 = detector.update(buildLandmarks(both), ts)
        assertEquals(1, frame1.size)
        assertEquals(1, frame2.size)
        assertEquals(setOf(PunchType.JAB, PunchType.CROSS), (frame1 + frame2).toSet())
    }

    @Test
    fun crossBody3dHookIsClassifiedAsHook() {
        val detector = PunchDetector(Sensitivity.MEDIUM)
        fun hookFrame(progress: Float): Pair<List<PosePoint>, List<PosePoint>> {
            val pose = MutableList(33) { PosePoint(0f, 0f, 0f, 0f) }
            pose[9] = PosePoint(0.49f, 0.32f, 0f, 1f)
            pose[10] = PosePoint(0.51f, 0.32f, 0f, 1f)
            pose[11] = PosePoint(0.39f, 0.42f, 0f, 1f)
            pose[12] = PosePoint(0.61f, 0.42f, 0f, 1f)
            pose[13] = PosePoint(0.34f - progress * 0.03f, 0.52f - progress * 0.09f, 0f, 1f)
            pose[14] = PosePoint(0.66f, 0.52f, 0f, 1f)
            pose[15] = PosePoint(0.4f + progress * 0.16f, 0.38f, 0f, 1f)
            pose[16] = PosePoint(0.6f, 0.38f, 0f, 1f)

            val world = MutableList(33) { PosePoint(0f, 0f, 0f, 0f) }
            world[11] = PosePoint(-0.19f, -0.45f, 0f, 1f)
            world[12] = PosePoint(0.19f, -0.45f, 0f, 1f)
            world[13] = PosePoint(-0.25f - progress * 0.03f, -0.25f - progress * 0.19f, -0.08f - progress * 0.08f, 1f)
            world[14] = PosePoint(0.25f, -0.25f, -0.08f, 1f)
            world[15] = PosePoint(-0.15f + progress * 0.23f, -0.48f + progress * 0.02f, -0.18f - progress * 0.09f, 1f)
            world[16] = PosePoint(0.15f, -0.48f, -0.18f, 1f)
            return pose to world
        }

        var ts = 0L
        repeat(10) {
            val (p, w) = hookFrame(0f)
            assertEquals(emptyList<PunchType>(), detector.update(p, ts, Stance.ORTHODOX, w, 0.22f))
            ts += 33L
        }
        assertTrue(detector.isChinGuardActive())

        val punches = mutableListOf<PunchType>()
        for (frame in 1..6) {
            val (p, w) = hookFrame(frame / 6f)
            punches += detector.update(p, ts, Stance.ORTHODOX, w, 0.22f)
            ts += 33L
        }
        assertEquals(listOf(PunchType.HOOK), punches)
    }

    @Test
    fun footworkAndLoweringHandsDoNotTriggerFalsePunches() {
        val detector = PunchDetector(Sensitivity.HIGH)
        var ts = 0L
        repeat(10) {
            detector.update(buildLandmarks(guard, handsNearChin = true), ts)
            ts += 33L
        }
        for (frame in 0 until 50) {
            val dx = sin(frame / 6.0).toFloat() * 0.12f
            val dy = cos(frame / 6.0).toFloat() * 0.05f
            assertEquals(emptyList<PunchType>(), detector.update(buildLandmarks(guard, true, dx, dy), ts))
            ts += 33L
        }

        val lowered = ArmsPose(
            leftElbow = PosePoint(0.35f, 0.48f),
            leftWrist = PosePoint(0.36f, 0.66f),
            rightElbow = PosePoint(0.65f, 0.48f),
            rightWrist = PosePoint(0.64f, 0.66f),
        )
        val dropPunches = mutableListOf<PunchType>()
        for (frame in 1..45) {
            dropPunches += detector.update(buildLandmarks(interpolate(guard, lowered, frame / 45f)), ts)
            ts += 33L
        }
        assertEquals(emptyList<PunchType>(), dropPunches)
    }

    @Test
    fun sensitivityLowFiltersShortMovementButDetectsFullJab() {
        val shortJab = ArmsPose(
            leftElbow = PosePoint(0.315f, 0.3f),
            leftWrist = PosePoint(0.295f, 0.39f),
            rightElbow = guard.rightElbow,
            rightWrist = guard.rightWrist,
        )
        val highDetector = PunchDetector(Sensitivity.HIGH)
        val lowDetector = PunchDetector(Sensitivity.LOW)

        var ts = 0L
        repeat(10) {
            highDetector.update(buildLandmarks(guard), ts, explicitShoulderWidth = shoulderWidth)
            lowDetector.update(buildLandmarks(guard), ts, explicitShoulderWidth = shoulderWidth)
            ts += 33L
        }

        val highShort = mutableListOf<PunchType>()
        val lowShort = mutableListOf<PunchType>()
        for (frame in 1..10) {
            val pose = buildLandmarks(interpolate(guard, shortJab, frame / 10f))
            highShort += highDetector.update(pose, ts, explicitShoulderWidth = shoulderWidth)
            lowShort += lowDetector.update(pose, ts, explicitShoulderWidth = shoulderWidth)
            ts += 33L
        }
        assertEquals(listOf(PunchType.JAB), highShort)
        assertEquals(emptyList<PunchType>(), lowShort)

        val lowFull = mutableListOf<PunchType>()
        for (frame in 1..8) {
            val pose = buildLandmarks(interpolate(guard, extended, frame / 8f))
            lowFull += lowDetector.update(pose, ts, explicitShoulderWidth = shoulderWidth)
            ts += 33L
        }
        assertEquals(listOf(PunchType.JAB), lowFull)
    }

    @Test
    fun armRearmsAfterCompactHookWithShiftedGuard() {
        val detector = PunchDetector(Sensitivity.MEDIUM)
        val shiftedGuard = ArmsPose(
            leftElbow = PosePoint(0.29f, 0.34f),
            leftWrist = PosePoint(0.27f, 0.42f),
            rightElbow = guard.rightElbow,
            rightWrist = guard.rightWrist,
        )
        var ts = 0L
        repeat(10) {
            detector.update(buildLandmarks(guard), ts)
            ts += 33L
        }
        val first = mutableListOf<PunchType>()
        for (frame in 1..8) {
            first += detector.update(buildLandmarks(interpolate(guard, hooked, frame / 8f)), ts)
            ts += 33L
        }
        assertEquals(listOf(PunchType.HOOK), first)

        repeat(20) {
            detector.update(buildLandmarks(shiftedGuard), ts)
            ts += 33L
        }
        assertEquals(ArmPhase.ARMED, detector.getState().leftArm.phase)
    }
}
