package com.boxkinect.app.detector

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sign
import kotlin.math.sqrt

data class PosePoint(
    val x: Float,
    val y: Float,
    val z: Float = 0f,
    val visibility: Float = 1f,
)

enum class Stance(val labelPt: String, val subtitlePt: String) {
    ORTHODOX("Ortodoxa", "Esquerda à frente"),
    SOUTHPAW("Canhota", "Direita à frente"),
}

enum class Sensitivity(
    val labelPt: String,
    val badgeTag: String,
    val travelScale: Float,
    val reachScale: Float,
    val depthScale: Float,
    val speedScale: Float,
    val angleScale: Float,
    val minStraightSpeed: Float,
) {
    MEDIUM("Equilibrada", "EQ", 1.32f, 1.28f, 1.35f, 1.25f, 1.15f, 0.55f),
    HIGH("Alta", "MAX", 1.0f, 1.0f, 1.0f, 1.0f, 1.0f, 0.25f),
    LOW("Rigorosa", "RIG", 1.7f, 1.55f, 1.75f, 1.55f, 1.3f, 0.95f),
}

enum class PunchType(val labelPt: String, val shortLabelPt: String) {
    JAB("JAB", "Jab"),
    CROSS("DIRETO", "Direto"),
    HOOK("GANCHO", "Gancho"),
}

enum class TrackingQuality {
    GOOD,
    FAIR,
    LOW,
    LOST,
}

enum class ArmPhase {
    SEEKING_GUARD,
    ARMED,
    RECOVERING,
}

data class ArmSnapshot(
    val phase: ArmPhase,
    val speed: Float,
    val visibility: Float,
    val lastPunchMs: Long,
    val lastPunchKind: PunchType?,
)

data class DetectorState(
    val sensitivity: Sensitivity,
    val chinGuardActive: Boolean,
    val trackingQuality: TrackingQuality,
    val leftArm: ArmSnapshot,
    val rightArm: ArmSnapshot,
)

object PoseLandmarkIndex {
    const val NOSE = 0
    const val MOUTH_LEFT = 9
    const val MOUTH_RIGHT = 10
    const val LEFT_SHOULDER = 11
    const val RIGHT_SHOULDER = 12
    const val LEFT_ELBOW = 13
    const val RIGHT_ELBOW = 14
    const val LEFT_WRIST = 15
    const val RIGHT_WRIST = 16
    const val LEFT_HIP = 23
    const val RIGHT_HIP = 24
}

private const val FILTER_MIN_CUTOFF = 1.6f
private const val FILTER_BETA = 2.0f
private const val FILTER_D_CUTOFF = 1.0f
private const val MIN_DT_SEC = 1f / 120f
private const val MAX_DT_SEC = 0.25f

private data class Vec2(val x: Float, val y: Float)
private data class Vec3(val x: Float, val y: Float, val z: Float)

private class OneEuroScalarFilter(
    private val minCutoff: Float = FILTER_MIN_CUTOFF,
    private val beta: Float = FILTER_BETA,
    private val dCutoff: Float = FILTER_D_CUTOFF,
) {
    private var value: Float? = null
    private var derivative: Float = 0f

    fun filter(next: Float, dt: Float): Float {
        if (!next.isFinite()) return value ?: 0f
        val current = value
        if (current == null) {
            value = next
            derivative = 0f
            return next
        }
        val safeDt = dt.coerceIn(MIN_DT_SEC, MAX_DT_SEC)
        val rawDerivative = (next - current) / safeDt
        val dAlpha = smoothingAlpha(safeDt, dCutoff)
        derivative += dAlpha * (rawDerivative - derivative)
        val cutoff = minCutoff + beta * abs(derivative)
        val alpha = smoothingAlpha(safeDt, cutoff)
        val updated = current + alpha * (next - current)
        value = updated
        return updated
    }

    fun reset() {
        value = null
        derivative = 0f
    }

    private fun smoothingAlpha(dt: Float, cutoff: Float): Float {
        val r = (2.0 * PI * cutoff * dt).toFloat()
        return r / (r + 1f)
    }
}

private class Point2Filter {
    private val fx = OneEuroScalarFilter()
    private val fy = OneEuroScalarFilter()

    fun filter(x: Float, y: Float, dt: Float): Vec2 = Vec2(fx.filter(x, dt), fy.filter(y, dt))

    fun reset() {
        fx.reset()
        fy.reset()
    }
}

private class Point3Filter {
    private val fx = OneEuroScalarFilter()
    private val fy = OneEuroScalarFilter()
    private val fz = OneEuroScalarFilter()

    fun filter(x: Float, y: Float, z: Float, dt: Float): Vec3 =
        Vec3(fx.filter(x, dt), fy.filter(y, dt), fz.filter(z, dt))

    fun reset() {
        fx.reset()
        fy.reset()
        fz.reset()
    }
}

private class ArmInternalState {
    var phase: ArmPhase = ArmPhase.SEEKING_GUARD
    var guardFrames: Int = 0
    var recoveryFrames: Int = 0
    var quietRecoveryFrames: Int = 0
    var chinGuard: Boolean = false

    val relWrist2dFilter = Point2Filter()
    val angle2dFilter = OneEuroScalarFilter(minCutoff = 2.2f, beta = 0.08f, dCutoff = 1.0f)
    val relWrist3dFilter = Point3Filter()
    val angle3dFilter = OneEuroScalarFilter(minCutoff = 2.2f, beta = 0.08f, dCutoff = 1.0f)

    var relWrist2d: Vec2? = null
    var reach2d: Float? = null
    var angle2d: Float? = null
    var relWrist3d: Vec3? = null
    var reach3d: Float? = null
    var angle3d: Float? = null
    var hasWorld: Boolean = false

    var guardRelWrist2d: Vec2? = null
    var guardReach2d: Float? = null
    var guardAngle2d: Float? = null
    var guardRelWrist3d: Vec3? = null
    var guardReach3d: Float? = null
    var guardAngle3d: Float? = null

    var peakReach2d: Float? = null
    var peakReach3d: Float? = null

    var speed: Float = 0f
    var visibility: Float = 0f
    var lastPunchMs: Long = Long.MIN_VALUE / 4
    var lastPunchKind: PunchType? = null
    var lastSeenAtMs: Long? = null
    var lastUpdateAtMs: Long? = null

    fun reset() {
        phase = ArmPhase.SEEKING_GUARD
        guardFrames = 0
        recoveryFrames = 0
        quietRecoveryFrames = 0
        chinGuard = false
        relWrist2dFilter.reset()
        angle2dFilter.reset()
        relWrist3dFilter.reset()
        angle3dFilter.reset()
        relWrist2d = null
        reach2d = null
        angle2d = null
        relWrist3d = null
        reach3d = null
        angle3d = null
        hasWorld = false
        guardRelWrist2d = null
        guardReach2d = null
        guardAngle2d = null
        guardRelWrist3d = null
        guardReach3d = null
        guardAngle3d = null
        peakReach2d = null
        peakReach3d = null
        speed = 0f
        visibility = 0f
        lastPunchMs = Long.MIN_VALUE / 4
        lastPunchKind = null
        lastSeenAtMs = null
        lastUpdateAtMs = null
    }

    fun snapshotBaseline() {
        guardRelWrist2d = relWrist2d
        guardReach2d = reach2d
        guardAngle2d = angle2d
        if (hasWorld && relWrist3d != null) {
            guardRelWrist3d = relWrist3d
            guardReach3d = reach3d
            guardAngle3d = angle3d
        } else {
            guardRelWrist3d = null
            guardReach3d = null
            guardAngle3d = null
        }
        peakReach2d = reach2d
        peakReach3d = if (hasWorld) reach3d else null
    }

    fun blendBaseline(alpha: Float = 0.25f) {
        val curr2d = relWrist2d
        val base2d = guardRelWrist2d
        if (curr2d != null && base2d != null) {
            guardRelWrist2d = Vec2(
                base2d.x + (curr2d.x - base2d.x) * alpha,
                base2d.y + (curr2d.y - base2d.y) * alpha,
            )
            if (reach2d != null && guardReach2d != null) {
                guardReach2d = guardReach2d!! + (reach2d!! - guardReach2d!!) * alpha
            }
            if (angle2d != null && guardAngle2d != null) {
                guardAngle2d = guardAngle2d!! + (angle2d!! - guardAngle2d!!) * alpha
            }
        }
        val curr3d = relWrist3d
        if (hasWorld && curr3d != null) {
            val base3d = guardRelWrist3d
            if (base3d == null) {
                guardRelWrist3d = curr3d
                guardReach3d = reach3d
                guardAngle3d = angle3d
            } else {
                guardRelWrist3d = Vec3(
                    base3d.x + (curr3d.x - base3d.x) * alpha,
                    base3d.y + (curr3d.y - base3d.y) * alpha,
                    base3d.z + (curr3d.z - base3d.z) * alpha,
                )
                if (reach3d != null && guardReach3d != null) {
                    guardReach3d = guardReach3d!! + (reach3d!! - guardReach3d!!) * alpha
                }
                if (angle3d != null && guardAngle3d != null) {
                    guardAngle3d = guardAngle3d!! + (angle3d!! - guardAngle3d!!) * alpha
                }
            }
        }
    }

    fun toSnapshot(): ArmSnapshot = ArmSnapshot(
        phase = phase,
        speed = speed,
        visibility = visibility,
        lastPunchMs = lastPunchMs,
        lastPunchKind = lastPunchKind,
    )
}

class PunchDetector(
    initialSensitivity: Sensitivity = Sensitivity.MEDIUM,
) {
    private val leftArm = ArmInternalState()
    private val rightArm = ArmInternalState()
    private var sensitivity: Sensitivity = initialSensitivity
    private var chinGuardActive: Boolean = false
    private var lastPoseSeenAtMs: Long? = null
    private var lastFrontalImageScale: Float = 0f
    private var smoothWorldScale: Float = 0f
    private var trackingQuality: TrackingQuality = TrackingQuality.LOST

    fun setSensitivity(next: Sensitivity) {
        sensitivity = next
    }

    fun getSensitivity(): Sensitivity = sensitivity

    fun isChinGuardActive(): Boolean = chinGuardActive

    fun reset() {
        leftArm.reset()
        rightArm.reset()
        chinGuardActive = false
        lastPoseSeenAtMs = null
        lastFrontalImageScale = 0f
        smoothWorldScale = 0f
        trackingQuality = TrackingQuality.LOST
    }

    fun getState(): DetectorState = DetectorState(
        sensitivity = sensitivity,
        chinGuardActive = chinGuardActive,
        trackingQuality = trackingQuality,
        leftArm = leftArm.toSnapshot(),
        rightArm = rightArm.toSnapshot(),
    )

    fun update(
        landmarks: List<PosePoint>?,
        nowMs: Long,
        stance: Stance = Stance.ORTHODOX,
        worldLandmarks: List<PosePoint>? = null,
        explicitShoulderWidth: Float = 0f,
    ): List<PunchType> {
        if (landmarks.isNullOrEmpty()) {
            handleMissing(nowMs)
            return emptyList()
        }

        val leftShoulder = visiblePoint(landmarks, PoseLandmarkIndex.LEFT_SHOULDER)
        val rightShoulder = visiblePoint(landmarks, PoseLandmarkIndex.RIGHT_SHOULDER)
        val rawImageShoulder = if (explicitShoulderWidth.isFinite() && explicitShoulderWidth > 0f) {
            explicitShoulderWidth
        } else if (leftShoulder != null && rightShoulder != null) {
            distance2d(leftShoulder, rightShoulder)
        } else {
            0f
        }
        val imageTorsoScale = torsoHeight(landmarks, is3d = false) * SHOULDER_TO_TORSO_RATIO

        if (rawImageShoulder > 0.06f && (imageTorsoScale == 0f || rawImageShoulder >= imageTorsoScale * 0.6f)) {
            lastFrontalImageScale = if (lastFrontalImageScale > 0f) {
                lastFrontalImageScale + (rawImageShoulder - lastFrontalImageScale) * 0.12f
            } else {
                rawImageShoulder
            }
        }

        val worldLeftShoulder = visiblePoint(worldLandmarks, PoseLandmarkIndex.LEFT_SHOULDER)
        val worldRightShoulder = visiblePoint(worldLandmarks, PoseLandmarkIndex.RIGHT_SHOULDER)
        val rawWorldShoulder = if (worldLeftShoulder != null && worldRightShoulder != null) {
            distance3d(worldLeftShoulder, worldRightShoulder)
        } else {
            0f
        }
        val worldTorsoScale = torsoHeight(worldLandmarks, is3d = true) * SHOULDER_TO_TORSO_RATIO
        val rawWorldScale = max(rawWorldShoulder, worldTorsoScale)
        if (rawWorldScale > 0.02f) {
            smoothWorldScale = if (smoothWorldScale > 0f) {
                smoothWorldScale + (rawWorldScale - smoothWorldScale) * 0.1f
            } else {
                rawWorldScale
            }
        }
        val worldScale = if (smoothWorldScale > 0.02f) smoothWorldScale else rawWorldScale

        val imageScale = maxOf(rawImageShoulder, imageTorsoScale, lastFrontalImageScale * 0.72f, 0.12f)
        val hasValidScale = rawImageShoulder > 0.02f || imageTorsoScale > 0.02f || rawWorldScale > 0.02f
        if (!imageScale.isFinite() || !hasValidScale) {
            handleMissing(nowMs)
            return emptyList()
        }

        lastPoseSeenAtMs = nowMs

        val mouthLeft = visiblePoint(landmarks, PoseLandmarkIndex.MOUTH_LEFT)
        val mouthRight = visiblePoint(landmarks, PoseLandmarkIndex.MOUTH_RIGHT)
        val mouth = if (mouthLeft != null && mouthRight != null) {
            PosePoint(
                x = (mouthLeft.x + mouthRight.x) / 2f,
                y = (mouthLeft.y + mouthRight.y) / 2f,
            )
        } else {
            visiblePoint(landmarks, PoseLandmarkIndex.NOSE)
        }
        val leftWrist2d = visiblePoint(landmarks, PoseLandmarkIndex.LEFT_WRIST)
        val rightWrist2d = visiblePoint(landmarks, PoseLandmarkIndex.RIGHT_WRIST)
        val chinThreshold = if (chinGuardActive) CHIN_GUARD_EXIT_RATIO else CHIN_GUARD_ENTER_RATIO
        val bothHandsNearChin = mouth != null &&
            leftWrist2d != null &&
            rightWrist2d != null &&
            distance2d(leftWrist2d, mouth) / imageScale <= chinThreshold &&
            distance2d(rightWrist2d, mouth) / imageScale <= chinThreshold
        chinGuardActive = bothHandsNearChin

        val leadIsLeft = stance == Stance.ORTHODOX
        val candidates = ArrayList<StrikeCandidate>(2)
        var trackedArms = 0
        var totalVisibility = 0f

        for (isLeft in booleanArrayOf(true, false)) {
            val state = if (isLeft) leftArm else rightArm
            val shoulderIdx = if (isLeft) PoseLandmarkIndex.LEFT_SHOULDER else PoseLandmarkIndex.RIGHT_SHOULDER
            val otherShoulderIdx = if (isLeft) PoseLandmarkIndex.RIGHT_SHOULDER else PoseLandmarkIndex.LEFT_SHOULDER
            val elbowIdx = if (isLeft) PoseLandmarkIndex.LEFT_ELBOW else PoseLandmarkIndex.RIGHT_ELBOW
            val wristIdx = if (isLeft) PoseLandmarkIndex.LEFT_WRIST else PoseLandmarkIndex.RIGHT_WRIST

            val shoulder = visiblePoint(landmarks, shoulderIdx)
            val otherShoulder = visiblePoint(landmarks, otherShoulderIdx)
            val elbow = visiblePoint(landmarks, elbowIdx)
            val wrist = visiblePoint(landmarks, wristIdx)

            if (shoulder == null || elbow == null || wrist == null) {
                val seenAt = state.lastSeenAtMs
                if (seenAt == null || nowMs - seenAt > LANDMARK_GRACE_MS) {
                    state.reset()
                } else {
                    state.speed *= 0.7f
                }
                continue
            }

            val prevSeenAt = state.lastSeenAtMs
            if (prevSeenAt != null && nowMs - prevSeenAt > LANDMARK_GRACE_MS) {
                state.reset()
            }

            val dt = state.lastUpdateAtMs?.let { last ->
                ((nowMs - last) / 1000f).coerceIn(MIN_DT_SEC, MAX_DT_SEC)
            } ?: (1f / 30f)
            state.lastSeenAtMs = nowMs
            state.lastUpdateAtMs = nowMs

            val avgVis = (shoulder.visibility + elbow.visibility + wrist.visibility) / 3f
            state.visibility = avgVis
            trackedArms += 1
            totalVisibility += avgVis

            val prevRel2d = state.relWrist2d
            val rel2d = state.relWrist2dFilter.filter(
                (wrist.x - shoulder.x) / imageScale,
                (wrist.y - shoulder.y) / imageScale,
                dt,
            )
            state.relWrist2d = rel2d
            state.reach2d = hypot(rel2d.x, rel2d.y)
            state.angle2d = state.angle2dFilter.filter(angleAtElbow2d(shoulder, elbow, wrist), dt)
            val speed2d = if (prevRel2d != null) hypot(rel2d.x - prevRel2d.x, rel2d.y - prevRel2d.y) / dt else 0f

            val worldShoulder = visiblePoint(worldLandmarks, shoulderIdx)
            val worldOtherShoulder = visiblePoint(worldLandmarks, otherShoulderIdx)
            val worldElbow = visiblePoint(worldLandmarks, elbowIdx)
            val worldWrist = visiblePoint(worldLandmarks, wristIdx)
            val hasWorld = worldScale > 0.02f && worldShoulder != null && worldElbow != null && worldWrist != null
            val prevRel3d = if (state.hasWorld) state.relWrist3d else null
            state.hasWorld = hasWorld

            var speed3d = 0f
            if (hasWorld) {
                val rel3d = state.relWrist3dFilter.filter(
                    (worldWrist!!.x - worldShoulder!!.x) / worldScale,
                    (worldWrist.y - worldShoulder.y) / worldScale,
                    (worldWrist.z - worldShoulder.z) / worldScale,
                    dt,
                )
                state.relWrist3d = rel3d
                state.reach3d = sqrt(rel3d.x * rel3d.x + rel3d.y * rel3d.y + rel3d.z * rel3d.z)
                state.angle3d = state.angle3dFilter.filter(angleAtElbow3d(worldShoulder, worldElbow!!, worldWrist), dt)
                if (prevRel3d != null) {
                    speed3d = distance3d(rel3d, prevRel3d) / dt
                }
            } else {
                state.relWrist3d = null
                state.reach3d = null
                state.angle3d = null
                state.relWrist3dFilter.reset()
                state.angle3dFilter.reset()
            }

            val speed = max(speed2d, speed3d)
            state.speed = speed

            val activeReach = (if (hasWorld) state.reach3d else state.reach2d) ?: continue
            val activeAngle = (if (hasWorld) state.angle3d else state.angle2d) ?: continue
            val inGuard = isPointNearGuard(activeReach, activeAngle, bothHandsNearChin)

            if (state.phase == ArmPhase.SEEKING_GUARD) {
                state.guardFrames = if (inGuard) state.guardFrames + 1 else 0
                if (state.guardFrames >= GUARD_FRAMES) {
                    state.phase = ArmPhase.ARMED
                    state.chinGuard = bothHandsNearChin
                    state.snapshotBaseline()
                }
                continue
            }

            if (state.phase == ArmPhase.RECOVERING) {
                state.reach2d?.let { r2 ->
                    state.peakReach2d = max(state.peakReach2d ?: r2, r2)
                }
                if (hasWorld) {
                    state.reach3d?.let { r3 ->
                        state.peakReach3d = max(state.peakReach3d ?: r3, r3)
                    }
                }

                if (nowMs - state.lastPunchMs < PUNCH_COOLDOWN_MS) {
                    state.recoveryFrames = 0
                    state.quietRecoveryFrames = 0
                    continue
                }

                val relDist2d = state.guardRelWrist2d?.let { base ->
                    hypot(rel2d.x - base.x, rel2d.y - base.y)
                } ?: Float.POSITIVE_INFINITY
                val relDist3d = if (hasWorld && state.guardRelWrist3d != null && state.relWrist3d != null) {
                    distance3d(state.relWrist3d!!, state.guardRelWrist3d!!)
                } else {
                    Float.POSITIVE_INFINITY
                }

                val guardBaseReach = if (hasWorld && state.guardReach3d != null) {
                    state.guardReach3d!!
                } else {
                    state.guardReach2d ?: activeReach
                }
                val nearBaseline = min(relDist2d, relDist3d) < GUARD_REARM_REL_DIST &&
                    activeReach <= guardBaseReach + GUARD_REARM_REACH_MARGIN

                val peakReach = (if (hasWorld && state.peakReach3d != null) state.peakReach3d else state.peakReach2d)
                    ?: activeReach
                val extension = max(0f, peakReach - guardBaseReach)
                val retracted = peakReach - activeReach
                val retractedEnough = extension >= 0.08f &&
                    retracted >= max(GUARD_RETRACT_MIN, extension * GUARD_RETRACT_FRACTION)

                val returnedToGuard = ((nearBaseline && inGuard) || (retractedEnough && inGuard)) &&
                    speed <= RECOVERY_MAX_SPEED

                val settledInGuard = inGuard &&
                    activeReach < 0.95f &&
                    activeAngle <= 145f &&
                    speed <= BASELINE_MAX_SPEED
                state.quietRecoveryFrames = if (settledInGuard) state.quietRecoveryFrames + 1 else 0
                state.recoveryFrames = if (returnedToGuard) state.recoveryFrames + 1 else 0

                if (state.recoveryFrames >= RECOVERY_FRAMES || state.quietRecoveryFrames >= QUIET_REARM_FRAMES) {
                    state.phase = ArmPhase.ARMED
                    state.recoveryFrames = 0
                    state.quietRecoveryFrames = 0
                    state.chinGuard = bothHandsNearChin
                    state.snapshotBaseline()
                }
                continue
            }

            // Phase == ARMED
            if (bothHandsNearChin && !state.chinGuard) {
                state.chinGuard = true
            }

            val useWorldBaseline = hasWorld && state.guardRelWrist3d != null && state.guardReach3d != null
            val base2d = state.guardRelWrist2d
            val dx2d = if (base2d != null) rel2d.x - base2d.x else 0f
            val dy2d = if (base2d != null) rel2d.y - base2d.y else 0f
            val travel2d = hypot(dx2d, dy2d)
            val horiz2d = abs(dx2d)
            val vert2d = abs(dy2d)
            val reachDelta2d = (state.reach2d ?: 0f) - (state.guardReach2d ?: (state.reach2d ?: 0f))
            val angleDelta2d = (state.angle2d ?: 0f) - (state.guardAngle2d ?: (state.angle2d ?: 0f))

            val dx3d = if (useWorldBaseline) state.relWrist3d!!.x - state.guardRelWrist3d!!.x else 0f
            val dy3d = if (useWorldBaseline) state.relWrist3d!!.y - state.guardRelWrist3d!!.y else 0f
            val travel3d = if (useWorldBaseline) distance3d(state.relWrist3d!!, state.guardRelWrist3d!!) else 0f
            val horiz3d = abs(dx3d)
            val vert3d = abs(dy3d)
            val depthForward3d = if (useWorldBaseline) -(state.relWrist3d!!.z - state.guardRelWrist3d!!.z) else 0f
            val depthAbs3d = if (useWorldBaseline) abs(state.relWrist3d!!.z - state.guardRelWrist3d!!.z) else 0f
            val reachDelta3d = if (useWorldBaseline) state.reach3d!! - state.guardReach3d!! else 0f
            val angleDelta3d = if (useWorldBaseline) state.angle3d!! - state.guardAngle3d!! else 0f

            val primaryTravel = if (useWorldBaseline) max(travel3d, travel2d * 0.9f) else travel2d
            val primaryReachDelta = if (useWorldBaseline) reachDelta3d else reachDelta2d
            val primaryAngleDelta = if (useWorldBaseline) angleDelta3d else angleDelta2d
            val primaryAngle = (if (useWorldBaseline) state.angle3d else state.angle2d) ?: 0f
            val primaryHoriz = if (useWorldBaseline) max(horiz3d, horiz2d * 0.85f) else horiz2d
            val primaryVert = if (useWorldBaseline) max(vert3d, vert2d * 0.85f) else vert2d
            val primaryDy = if (useWorldBaseline) dy3d else dy2d

            val inwardSign2d = if (otherShoulder != null) sign(otherShoulder.x - shoulder.x) else 0f
            val inwardSign3d = if (worldOtherShoulder != null && worldShoulder != null) {
                sign(worldOtherShoulder.x - worldShoulder.x)
            } else {
                inwardSign2d
            }
            val inwardSweep = if (useWorldBaseline) {
                max(dx3d * inwardSign3d, dx2d * inwardSign2d * 0.85f)
            } else {
                dx2d * inwardSign2d
            }

            val maxBaselineTravel = if (state.chinGuard) CHIN_BASELINE_MAX_TRAVEL else BASELINE_MAX_TRAVEL
            if (inGuard && speed < BASELINE_MAX_SPEED && primaryTravel < maxBaselineTravel && depthAbs3d < 0.04f) {
                state.blendBaseline(0.35f)
                continue
            }

            if (nowMs - state.lastPunchMs < PUNCH_COOLDOWN_MS) continue

            val preset = sensitivity
            val downwardDrop = primaryDy > 0.06f &&
                primaryDy > primaryHoriz * 1.5f &&
                depthForward3d < 0.06f * preset.depthScale &&
                speed < 1.35f
            if (downwardDrop) {
                state.blendBaseline(0.2f)
                continue
            }

            val minTravel = (if (state.chinGuard) 0.085f else 0.1f) * preset.travelScale
            val minReach = (if (state.chinGuard) 0.055f else 0.07f) * preset.reachScale
            val minDepthForward = 0.06f * preset.depthScale
            val minAngleDelta = 16f * preset.angleScale
            val minHookTravel = 0.14f * preset.travelScale
            val minHookSpeed = 0.55f * preset.speedScale

            val bentElbow = primaryAngle in 30f..125f
            val elbowNotSnappingStraight = primaryAngleDelta < 28f
            val lateralDominatesDepth = !useWorldBaseline || horiz3d >= depthForward3d * 0.9f
            val inwardHookArc = bentElbow &&
                elbowNotSnappingStraight &&
                inwardSweep >= max(0.11f * preset.travelScale, primaryTravel * 0.45f) &&
                primaryTravel >= minHookTravel &&
                lateralDominatesDepth &&
                speed >= minHookSpeed

            val isExtending = primaryReachDelta >= 0.03f * preset.reachScale &&
                primaryAngleDelta >= 12f * preset.angleScale
            val hasStrikeSpeed = speed >= preset.minStraightSpeed
            val forwardThrust = useWorldBaseline &&
                hasStrikeSpeed &&
                depthForward3d >= minDepthForward &&
                travel3d >= 0.07f * preset.travelScale
            val extensionStrike = hasStrikeSpeed &&
                primaryReachDelta >= minReach &&
                (primaryTravel >= minTravel * 0.85f || primaryAngleDelta >= minAngleDelta)
            val lateralArcStrike = !isExtending &&
                primaryTravel >= minHookTravel &&
                (primaryHoriz >= 0.075f * preset.travelScale || primaryVert >= 0.09f * preset.travelScale) &&
                primaryReachDelta < 0.04f &&
                primaryAngle in 30f..130f &&
                speed >= minHookSpeed

            if (!inwardHookArc && !forwardThrust && !extensionStrike && !lateralArcStrike) {
                continue
            }

            val bentInwardSweep = bentElbow &&
                elbowNotSnappingStraight &&
                inwardSweep >= max(0.1f * preset.travelScale, primaryTravel * 0.45f) &&
                lateralDominatesDepth
            val straightSignal = !bentInwardSweep && (
                forwardThrust ||
                    primaryAngle >= 122f ||
                    (primaryReachDelta >= 0.07f * preset.reachScale &&
                        (primaryAngleDelta >= 18f * preset.angleScale || primaryAngle >= 112f))
                )
            val compactHookSignal = !forwardThrust &&
                !straightSignal &&
                primaryAngle in 30f..130f &&
                primaryReachDelta < 0.04f &&
                (primaryHoriz >= 0.06f * preset.travelScale || primaryVert >= 0.08f * preset.travelScale)

            val kind = when {
                inwardHookArc || bentInwardSweep || compactHookSignal -> PunchType.HOOK
                straightSignal -> if (isLeft == leadIsLeft) PunchType.JAB else PunchType.CROSS
                lateralArcStrike -> PunchType.HOOK
                else -> null
            }

            if (kind != null) {
                val score = primaryTravel +
                    max(0f, primaryReachDelta) * 1.4f +
                    max(0f, depthForward3d) * 1.5f +
                    max(0f, inwardSweep) * 0.9f
                candidates.add(StrikeCandidate(isLeft, kind, score))
            }
        }

        trackingQuality = if (trackedArms == 0) {
            TrackingQuality.LOW
        } else {
            val meanVis = totalVisibility / trackedArms
            when {
                trackedArms == 2 && meanVis >= 0.72f && imageScale >= 0.11f -> TrackingQuality.GOOD
                meanVis >= 0.5f && imageScale >= 0.08f -> TrackingQuality.FAIR
                else -> TrackingQuality.LOW
            }
        }

        if (candidates.isEmpty()) return emptyList()

        candidates.sortByDescending { it.score }
        val winner = candidates[0]
        val winnerArm = if (winner.isLeft) leftArm else rightArm
        winnerArm.phase = ArmPhase.RECOVERING
        winnerArm.recoveryFrames = 0
        winnerArm.quietRecoveryFrames = 0
        winnerArm.lastPunchMs = nowMs
        winnerArm.lastPunchKind = winner.kind
        winnerArm.peakReach2d = winnerArm.reach2d
        winnerArm.peakReach3d = if (winnerArm.hasWorld) winnerArm.reach3d else null

        return listOf(winner.kind)
    }

    private fun handleMissing(nowMs: Long) {
        val last = lastPoseSeenAtMs
        if (last != null && nowMs - last > LANDMARK_GRACE_MS) {
            reset()
        } else {
            trackingQuality = if (last == null) TrackingQuality.LOST else TrackingQuality.LOW
            leftArm.speed = 0f
            rightArm.speed = 0f
        }
    }

    private data class StrikeCandidate(
        val isLeft: Boolean,
        val kind: PunchType,
        val score: Float,
    )

    companion object {
        private const val GUARD_FRAMES = 2
        private const val RECOVERY_FRAMES = 2
        private const val QUIET_REARM_FRAMES = 6
        private const val PUNCH_COOLDOWN_MS = 180L
        private const val VISIBILITY_THRESHOLD = 0.35f
        private const val LANDMARK_GRACE_MS = 380L
        private const val MIN_DT_SEC = 1f / 120f
        private const val MAX_DT_SEC = 0.25f

        private const val FILTER_MIN_CUTOFF = 1.6f
        private const val FILTER_BETA = 2.0f
        private const val FILTER_D_CUTOFF = 1.0f

        private const val SHOULDER_TO_TORSO_RATIO = 0.72f
        private const val CHIN_GUARD_ENTER_RATIO = 1.6f
        private const val CHIN_GUARD_EXIT_RATIO = 1.85f

        private const val GUARD_REARM_REACH_MARGIN = 0.22f
        private const val GUARD_REARM_REL_DIST = 0.32f
        private const val GUARD_RETRACT_MIN = 0.14f
        private const val GUARD_RETRACT_FRACTION = 0.45f
        private const val BASELINE_MAX_SPEED = 0.5f
        private const val BASELINE_MAX_TRAVEL = 0.055f
        private const val CHIN_BASELINE_MAX_TRAVEL = 0.05f
        private const val RECOVERY_MAX_SPEED = 0.95f

        private fun visiblePoint(
            landmarks: List<PosePoint>?,
            index: Int,
            minVisibility: Float = VISIBILITY_THRESHOLD,
        ): PosePoint? {
            if (landmarks == null || index !in landmarks.indices) return null
            val point = landmarks[index]
            if (!point.x.isFinite() || !point.y.isFinite()) return null
            return if (point.visibility >= minVisibility) point else null
        }

        private fun distance2d(a: PosePoint, b: PosePoint): Float = hypot(a.x - b.x, a.y - b.y)

        private fun distance3d(a: PosePoint, b: PosePoint): Float {
            val dx = a.x - b.x
            val dy = a.y - b.y
            val dz = a.z - b.z
            return sqrt(dx * dx + dy * dy + dz * dz)
        }

        private fun distance3d(a: Vec3, b: Vec3): Float {
            val dx = a.x - b.x
            val dy = a.y - b.y
            val dz = a.z - b.z
            return sqrt(dx * dx + dy * dy + dz * dz)
        }

        private fun angleAtElbow2d(shoulder: PosePoint, elbow: PosePoint, wrist: PosePoint): Float {
            val ax = shoulder.x - elbow.x
            val ay = shoulder.y - elbow.y
            val bx = wrist.x - elbow.x
            val by = wrist.y - elbow.y
            val mag = hypot(ax, ay) * hypot(bx, by)
            if (mag == 0f) return 0f
            val cosVal = ((ax * bx + ay * by) / mag).coerceIn(-1f, 1f)
            return (acos(cosVal.toDouble()) * 180.0 / PI).toFloat()
        }

        private fun angleAtElbow3d(shoulder: PosePoint, elbow: PosePoint, wrist: PosePoint): Float {
            val ax = shoulder.x - elbow.x
            val ay = shoulder.y - elbow.y
            val az = shoulder.z - elbow.z
            val bx = wrist.x - elbow.x
            val by = wrist.y - elbow.y
            val bz = wrist.z - elbow.z
            val mag = sqrt(ax * ax + ay * ay + az * az) * sqrt(bx * bx + by * by + bz * bz)
            if (mag == 0f) return 0f
            val cosVal = ((ax * bx + ay * by + az * bz) / mag).coerceIn(-1f, 1f)
            return (acos(cosVal.toDouble()) * 180.0 / PI).toFloat()
        }

        private fun torsoHeight(landmarks: List<PosePoint>?, is3d: Boolean): Float {
            var sum = 0f
            var count = 0
            val ls = visiblePoint(landmarks, PoseLandmarkIndex.LEFT_SHOULDER)
            val lh = visiblePoint(landmarks, PoseLandmarkIndex.LEFT_HIP)
            if (ls != null && lh != null) {
                sum += if (is3d) distance3d(ls, lh) else distance2d(ls, lh)
                count += 1
            }
            val rs = visiblePoint(landmarks, PoseLandmarkIndex.RIGHT_SHOULDER)
            val rh = visiblePoint(landmarks, PoseLandmarkIndex.RIGHT_HIP)
            if (rs != null && rh != null) {
                sum += if (is3d) distance3d(rs, rh) else distance2d(rs, rh)
                count += 1
            }
            return if (count > 0) sum / count else 0f
        }

        private fun isPointNearGuard(reach: Float, angle: Float, chinGuard: Boolean): Boolean {
            if (chinGuard) return true
            return reach < 1.15f && angle in 25f..166f
        }
    }
}
