package com.boxkinect.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import com.boxkinect.app.detector.ArmPhase
import com.boxkinect.app.detector.ArmSnapshot
import com.boxkinect.app.detector.DetectorState
import com.boxkinect.app.detector.PoseLandmarkIndex
import com.boxkinect.app.detector.PosePoint
import kotlin.math.max
import kotlin.math.min

private const val PUNCH_GLOW_MS = 260L

data class OverlaySnapshot(
    val landmarks: List<PosePoint>?,
    val leftTrail: List<Offset>,
    val rightTrail: List<Offset>,
    val imageWidth: Int,
    val imageHeight: Int,
    val detectorState: DetectorState,
    val frameTimestampMs: Long,
)

@Composable
fun PoseOverlayCanvas(
    snapshotProvider: () -> OverlaySnapshot?,
    mirrorHorizontally: Boolean,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        val data = snapshotProvider() ?: return@Canvas
        val landmarks = data.landmarks ?: return@Canvas
        if (data.imageWidth <= 0 || data.imageHeight <= 0) return@Canvas

        // Match PreviewView.ScaleType.FILL_CENTER projection accurately.
        val scale = max(size.width / data.imageWidth.toFloat(), size.height / data.imageHeight.toFloat())
        val scaledWidth = data.imageWidth * scale
        val scaledHeight = data.imageHeight * scale
        val offsetX = (size.width - scaledWidth) / 2f
        val offsetY = (size.height - scaledHeight) / 2f

        fun toScreen(nx: Float, ny: Float): Offset {
            val mappedX = if (mirrorHorizontally) 1f - nx else nx
            return Offset(
                x = offsetX + mappedX * scaledWidth,
                y = offsetY + ny * scaledHeight,
            )
        }

        fun point(index: Int, minVis: Float = 0.3f): Pair<Offset, Float>? {
            if (index !in landmarks.indices) return null
            val lm = landmarks[index]
            if (lm.visibility < minVis) return null
            return toScreen(lm.x, lm.y) to lm.visibility
        }

        val baseWidth = max(5f, size.width / 120f)
        val state = data.detectorState
        val now = data.frameTimestampMs

        // Subtle torso links.
        val torsoColor = if (state.chinGuardActive) {
            BoxkinectColors.Accent.copy(alpha = 0.78f)
        } else {
            BoxkinectColors.Accent.copy(alpha = 0.45f)
        }
        val torsoPairs = arrayOf(
            PoseLandmarkIndex.LEFT_SHOULDER to PoseLandmarkIndex.RIGHT_SHOULDER,
            PoseLandmarkIndex.LEFT_SHOULDER to PoseLandmarkIndex.LEFT_HIP,
            PoseLandmarkIndex.RIGHT_SHOULDER to PoseLandmarkIndex.RIGHT_HIP,
            PoseLandmarkIndex.LEFT_HIP to PoseLandmarkIndex.RIGHT_HIP,
        )
        for ((a, b) in torsoPairs) {
            val from = point(a) ?: continue
            val to = point(b) ?: continue
            drawBone(
                from = from.first,
                to = to.first,
                color = torsoColor,
                strokeWidth = baseWidth * 0.85f,
                lowConfidence = min(from.second, to.second) < 0.5f,
            )
        }

        // Chin/guard reference ring.
        val mouthL = point(PoseLandmarkIndex.MOUTH_LEFT)
        val mouthR = point(PoseLandmarkIndex.MOUTH_RIGHT)
        val chinRef = if (mouthL != null && mouthR != null) {
            Offset((mouthL.first.x + mouthR.first.x) / 2f, (mouthL.first.y + mouthR.first.y) / 2f)
        } else {
            point(PoseLandmarkIndex.NOSE)?.first
        }
        if (chinRef != null) {
            drawCircle(
                color = if (state.chinGuardActive) {
                    BoxkinectColors.Accent.copy(alpha = 0.75f)
                } else {
                    Color.White.copy(alpha = 0.3f)
                },
                radius = max(10f, size.width / 55f),
                center = chinRef,
                style = Stroke(width = max(2.5f, baseWidth * 0.45f)),
            )
        }

        // Wrist trails.
        drawWristTrail(
            trail = data.leftTrail,
            arm = state.leftArm,
            now = now,
            baseWidth = baseWidth,
            toScreen = ::toScreen,
        )
        drawWristTrail(
            trail = data.rightTrail,
            arm = state.rightArm,
            now = now,
            baseWidth = baseWidth,
            toScreen = ::toScreen,
        )

        // Arm chains colored by live arm phase.
        val armChains = listOf(
            Triple(
                state.leftArm,
                PoseLandmarkIndex.LEFT_SHOULDER to PoseLandmarkIndex.LEFT_ELBOW,
                PoseLandmarkIndex.LEFT_ELBOW to PoseLandmarkIndex.LEFT_WRIST,
            ),
            Triple(
                state.rightArm,
                PoseLandmarkIndex.RIGHT_SHOULDER to PoseLandmarkIndex.RIGHT_ELBOW,
                PoseLandmarkIndex.RIGHT_ELBOW to PoseLandmarkIndex.RIGHT_WRIST,
            ),
        )
        for ((arm, upper, lower) in armChains) {
            val isPunching = now - arm.lastPunchMs <= PUNCH_GLOW_MS
            val color = armColor(arm, isPunching)
            val width = if (isPunching) baseWidth * 1.45f else baseWidth * 1.15f
            for ((a, b) in listOf(upper, lower)) {
                val from = point(a) ?: continue
                val to = point(b) ?: continue
                drawBone(
                    from = from.first,
                    to = to.first,
                    color = color,
                    strokeWidth = width,
                    lowConfidence = min(from.second, to.second) < 0.5f,
                )
            }
        }

        // Joint dots.
        val joints = intArrayOf(
            PoseLandmarkIndex.LEFT_SHOULDER,
            PoseLandmarkIndex.RIGHT_SHOULDER,
            PoseLandmarkIndex.LEFT_ELBOW,
            PoseLandmarkIndex.RIGHT_ELBOW,
            PoseLandmarkIndex.LEFT_WRIST,
            PoseLandmarkIndex.RIGHT_WRIST,
        )
        for (idx in joints) {
            val joint = point(idx) ?: continue
            val isWrist = idx == PoseLandmarkIndex.LEFT_WRIST || idx == PoseLandmarkIndex.RIGHT_WRIST
            val arm = when (idx) {
                PoseLandmarkIndex.LEFT_WRIST -> state.leftArm
                PoseLandmarkIndex.RIGHT_WRIST -> state.rightArm
                else -> null
            }
            val isPunching = isWrist && arm != null && now - arm.lastPunchMs <= PUNCH_GLOW_MS
            val radius = when {
                isPunching -> max(13f, size.width / 42f)
                isWrist -> max(9f, size.width / 58f)
                else -> max(7f, size.width / 72f)
            }
            drawCircle(
                color = when {
                    isPunching -> BoxkinectColors.Coral
                    joint.second < 0.5f -> Color.White.copy(alpha = 0.5f)
                    else -> Color.White
                },
                radius = radius,
                center = joint.first,
            )
            if (isPunching) {
                drawCircle(
                    color = BoxkinectColors.Accent,
                    radius = radius + 3f,
                    center = joint.first,
                    style = Stroke(width = max(3f, baseWidth * 0.6f)),
                )
            }
        }
    }
}

private fun armColor(arm: ArmSnapshot, isPunching: Boolean): Color = when {
    isPunching -> BoxkinectColors.Coral
    arm.phase == ArmPhase.ARMED -> BoxkinectColors.Accent
    arm.phase == ArmPhase.RECOVERING -> Color(0xFFF5F8C2)
    else -> BoxkinectColors.Accent.copy(alpha = 0.55f)
}

private fun DrawScope.drawBone(
    from: Offset,
    to: Offset,
    color: Color,
    strokeWidth: Float,
    lowConfidence: Boolean,
) {
    drawLine(
        color = color.copy(alpha = if (lowConfidence) 0.42f else color.alpha),
        start = from,
        end = to,
        strokeWidth = strokeWidth,
        cap = StrokeCap.Round,
        pathEffect = if (lowConfidence) {
            PathEffect.dashPathEffect(floatArrayOf(strokeWidth * 2f, strokeWidth * 2f))
        } else {
            null
        },
    )
}

private fun DrawScope.drawWristTrail(
    trail: List<Offset>,
    arm: ArmSnapshot,
    now: Long,
    baseWidth: Float,
    toScreen: (Float, Float) -> Offset,
) {
    if (trail.size < 2) return
    val isPunching = now - arm.lastPunchMs <= PUNCH_GLOW_MS
    if (!isPunching && arm.speed < 0.75f) return

    for (i in 1 until trail.size) {
        val ratio = i.toFloat() / (trail.size - 1)
        val color = if (isPunching) {
            BoxkinectColors.Coral.copy(alpha = ratio * 0.72f)
        } else {
            BoxkinectColors.Accent.copy(alpha = ratio * 0.44f)
        }
        drawLine(
            color = color,
            start = toScreen(trail[i - 1].x, trail[i - 1].y),
            end = toScreen(trail[i].x, trail[i].y),
            strokeWidth = max(4f, baseWidth * ratio * if (isPunching) 2.0f else 1.3f),
            cap = StrokeCap.Round,
        )
    }
}
