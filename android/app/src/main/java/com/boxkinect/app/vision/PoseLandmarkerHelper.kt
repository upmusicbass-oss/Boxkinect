package com.boxkinect.app.vision

import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageProxy
import com.boxkinect.app.detector.PosePoint
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.pose.Pose
import com.google.mlkit.vision.pose.PoseDetection
import com.google.mlkit.vision.pose.PoseDetector
import com.google.mlkit.vision.pose.PoseDetectorOptionsBase
import com.google.mlkit.vision.pose.accurate.AccuratePoseDetectorOptions
import com.google.mlkit.vision.pose.defaults.PoseDetectorOptions
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

enum class ModelVariant(
    val labelPt: String,
) {
    LITE("Rápido"),
    FULL("Preciso"),
}

enum class ComputeDelegate(
    val labelPt: String,
    val badge: String,
) {
    AUTO("Auto · GPU/CPU", "AUTO"),
    CPU("CPU · compatível", "CPU"),
}

data class PoseFrameResult(
    val landmarks: List<PosePoint>?,
    val worldLandmarks: List<PosePoint>?,
    val imageWidth: Int,
    val imageHeight: Int,
    val timestampMs: Long,
    val fps: Int,
    val delegateLabel: String,
)

/**
 * Native Google ML Kit Pose Detection helper using zero-copy YUV_420_888 streaming
 * (InputImage.fromMediaImage) with automatic GPU/NNAPI/CPU hardware acceleration.
 */
class PoseLandmarkerHelper(
    private val onResult: (PoseFrameResult) -> Unit,
    private val onError: (String) -> Unit,
) {
    private val detectorRef = AtomicReference<PoseDetector?>(null)
    private val callbackExecutor: Executor = Executors.newSingleThreadExecutor()
    private val isClosed = AtomicBoolean(false)
    private val lastTimestampMs = AtomicLong(0L)

    @Volatile
    private var activeDelegateLabel: String = "AUTO"

    private var fpsWindowStartMs: Long = 0L
    private var fpsFrameCount: Int = 0

    @Volatile
    private var currentFps: Int = 0

    fun setup(
        modelVariant: ModelVariant,
        preferredDelegate: ComputeDelegate = ComputeDelegate.AUTO,
    ): String {
        closeInternal()
        isClosed.set(false)
        fpsWindowStartMs = SystemClock.uptimeMillis()
        fpsFrameCount = 0
        currentFps = 0

        val hardwareConfig = if (preferredDelegate == ComputeDelegate.AUTO) {
            PoseDetectorOptionsBase.CPU_GPU
        } else {
            PoseDetectorOptionsBase.CPU
        }

        val options: PoseDetectorOptionsBase = when (modelVariant) {
            ModelVariant.LITE -> PoseDetectorOptions.Builder()
                .setDetectorMode(PoseDetectorOptions.STREAM_MODE)
                .setPreferredHardwareConfigs(hardwareConfig)
                .build()

            ModelVariant.FULL -> AccuratePoseDetectorOptions.Builder()
                .setDetectorMode(AccuratePoseDetectorOptions.STREAM_MODE)
                .setPreferredHardwareConfigs(hardwareConfig)
                .build()
        }

        val client = PoseDetection.getClient(options)
        if (isClosed.get()) {
            runCatching { client.close() }
            return preferredDelegate.badge
        }
        detectorRef.set(client)
        activeDelegateLabel = preferredDelegate.badge
        return activeDelegateLabel
    }

    @OptIn(ExperimentalGetImage::class)
    fun detectLiveStream(imageProxy: ImageProxy) {
        val active = detectorRef.get()
        val mediaImage = imageProxy.image
        if (active == null || mediaImage == null || isClosed.get()) {
            imageProxy.close()
            return
        }

        val rotationDegrees = imageProxy.imageInfo.rotationDegrees
        val uprightWidth = if (rotationDegrees == 90 || rotationDegrees == 270) {
            imageProxy.height
        } else {
            imageProxy.width
        }
        val uprightHeight = if (rotationDegrees == 90 || rotationDegrees == 270) {
            imageProxy.width
        } else {
            imageProxy.height
        }

        val inputImage = try {
            InputImage.fromMediaImage(mediaImage, rotationDegrees)
        } catch (error: Throwable) {
            imageProxy.close()
            onError("Erro ao preparar frame da câmera: ${error.message}")
            return
        }

        active.process(inputImage)
            .addOnSuccessListener(callbackExecutor) { pose ->
                if (!isClosed.get()) {
                    dispatchResult(pose, uprightWidth, uprightHeight)
                }
            }
            .addOnFailureListener(callbackExecutor) { error ->
                if (!isClosed.get()) {
                    onError("Erro no detector ML Kit: ${error.message}")
                }
            }
            .addOnCompleteListener {
                // Close only after ML Kit finishes reading the YUV planes; CameraX
                // STRATEGY_KEEP_ONLY_LATEST automatically drops stale frames in the meantime.
                imageProxy.close()
            }
    }

    fun close() {
        isClosed.set(true)
        closeInternal()
    }

    private fun closeInternal() {
        val old = detectorRef.getAndSet(null)
        runCatching { old?.close() }
    }

    private fun dispatchResult(pose: Pose, width: Int, height: Int) {
        val now = SystemClock.uptimeMillis()
        val timestampMs = lastTimestampMs.updateAndGet { prev ->
            if (now > prev) now else prev + 1L
        }

        fpsFrameCount += 1
        val elapsed = now - fpsWindowStartMs
        if (elapsed >= 600L) {
            currentFps = ((fpsFrameCount * 1000L) / elapsed).toInt().coerceIn(0, 120)
            fpsFrameCount = 0
            fpsWindowStartMs = now
        }

        val allLandmarks = pose.allPoseLandmarks
        if (allLandmarks.isEmpty()) {
            onResult(
                PoseFrameResult(
                    landmarks = null,
                    worldLandmarks = null,
                    imageWidth = width,
                    imageHeight = height,
                    timestampMs = timestampMs,
                    fps = currentFps,
                    delegateLabel = activeDelegateLabel,
                ),
            )
            return
        }

        val safeW = width.coerceAtLeast(1).toFloat()
        val safeH = height.coerceAtLeast(1).toFloat()
        val invW = 1f / safeW
        val invH = 1f / safeH
        // Isotropic scale preserves true 3D aspect ratio (ML Kit z shares the same pixel scale as x).
        val invIso = 1f / maxOf(safeW, safeH)

        val imageLandmarks = MutableList(33) { PosePoint(0f, 0f, 0f, 0f) }
        val worldLandmarks = MutableList(33) { PosePoint(0f, 0f, 0f, 0f) }

        for (lm in allLandmarks) {
            val idx = lm.landmarkType
            if (idx !in 0 until 33) continue
            val pos = lm.position3D
            val vis = lm.inFrameLikelihood
            imageLandmarks[idx] = PosePoint(
                x = pos.x * invW,
                y = pos.y * invH,
                z = pos.z * invW,
                visibility = vis,
            )
            worldLandmarks[idx] = PosePoint(
                x = pos.x * invIso,
                y = pos.y * invIso,
                z = pos.z * invIso,
                visibility = vis,
            )
        }

        onResult(
            PoseFrameResult(
                landmarks = imageLandmarks,
                worldLandmarks = worldLandmarks,
                imageWidth = width,
                imageHeight = height,
                timestampMs = timestampMs,
                fps = currentFps,
                delegateLabel = activeDelegateLabel,
            ),
        )
    }
}
