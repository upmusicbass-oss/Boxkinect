package com.boxkinect.app.vision

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import android.os.SystemClock
import androidx.camera.core.ImageProxy
import com.boxkinect.app.detector.PosePoint
import com.google.mediapipe.framework.image.BitmapImageBuilder
import com.google.mediapipe.tasks.core.BaseOptions
import com.google.mediapipe.tasks.core.Delegate
import com.google.mediapipe.tasks.vision.core.RunningMode
import com.google.mediapipe.tasks.vision.poselandmarker.PoseLandmarker
import com.google.mediapipe.tasks.vision.poselandmarker.PoseLandmarkerResult
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

enum class ModelVariant(
    val labelPt: String,
    val assetFileName: String,
) {
    FULL("Preciso", "pose_landmarker_full.task"),
    LITE("Rápido", "pose_landmarker_lite.task"),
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

class PoseLandmarkerHelper(
    private val context: Context,
    private val onResult: (PoseFrameResult) -> Unit,
    private val onError: (String) -> Unit,
) {
    @Volatile
    private var landmarker: PoseLandmarker? = null

    @Volatile
    private var activeDelegate: Delegate = Delegate.GPU

    @Volatile
    private var currentModel: ModelVariant = ModelVariant.FULL

    private val isClosed = AtomicBoolean(false)
    private val lastTimestampMs = AtomicLong(0L)
    private var fpsWindowStartMs: Long = 0L
    private var fpsFrameCount: Int = 0

    @Volatile
    private var currentFps: Int = 0

    @Synchronized
    fun setup(modelVariant: ModelVariant): String {
        closeInternal()
        isClosed.set(false)
        currentModel = modelVariant
        fpsWindowStartMs = SystemClock.uptimeMillis()
        fpsFrameCount = 0
        currentFps = 0

        val gpuAttempt = runCatching {
            createLandmarker(modelVariant.assetFileName, Delegate.GPU)
        }
        if (gpuAttempt.isSuccess) {
            landmarker = gpuAttempt.getOrNull()
            activeDelegate = Delegate.GPU
            return "GPU"
        }

        val cpuAttempt = runCatching {
            createLandmarker(modelVariant.assetFileName, Delegate.CPU)
        }
        if (cpuAttempt.isSuccess) {
            landmarker = cpuAttempt.getOrNull()
            activeDelegate = Delegate.CPU
            return "CPU"
        }

        val gpuMsg = gpuAttempt.exceptionOrNull()?.message ?: "erro desconhecido"
        val cpuMsg = cpuAttempt.exceptionOrNull()?.message ?: "erro desconhecido"
        throw IllegalStateException("Falha ao carregar MediaPipe (GPU: $gpuMsg | CPU: $cpuMsg)")
    }

    fun detectLiveStream(imageProxy: ImageProxy) {
        val active = landmarker
        if (active == null || isClosed.get()) {
            imageProxy.close()
            return
        }

        val rotationDegrees = imageProxy.imageInfo.rotationDegrees
        val rawBitmap = try {
            imageProxy.toBitmap()
        } catch (error: Throwable) {
            imageProxy.close()
            onError("Erro ao ler frame da câmera: ${error.message}")
            return
        }
        imageProxy.close()

        // Rotate to upright orientation WITHOUT horizontal mirroring so MediaPipe's
        // anatomical left/right landmarks stay accurate for orthodox/southpaw stances.
        val uprightBitmap = if (rotationDegrees != 0) {
            val matrix = Matrix().apply { postRotate(rotationDegrees.toFloat()) }
            Bitmap.createBitmap(rawBitmap, 0, 0, rawBitmap.width, rawBitmap.height, matrix, false)
                .also { if (it !== rawBitmap) rawBitmap.recycle() }
        } else {
            rawBitmap
        }

        val now = SystemClock.uptimeMillis()
        val timestampMs = lastTimestampMs.updateAndGet { prev ->
            if (now > prev) now else prev + 1L
        }

        try {
            val mpImage = BitmapImageBuilder(uprightBitmap).build()
            active.detectAsync(mpImage, timestampMs)
        } catch (error: Throwable) {
            onError("Erro na inferência de pose: ${error.message}")
        }
    }

    @Synchronized
    fun close() {
        isClosed.set(true)
        closeInternal()
    }

    private fun closeInternal() {
        runCatching { landmarker?.close() }
        landmarker = null
    }

    private fun createLandmarker(assetName: String, delegate: Delegate): PoseLandmarker {
        val baseOptions = BaseOptions.builder()
            .setModelAssetPath(assetName)
            .setDelegate(delegate)
            .build()

        val options = PoseLandmarker.PoseLandmarkerOptions.builder()
            .setBaseOptions(baseOptions)
            .setRunningMode(RunningMode.LIVE_STREAM)
            .setNumPoses(1)
            .setMinPoseDetectionConfidence(0.45f)
            .setMinPosePresenceConfidence(0.45f)
            .setMinTrackingConfidence(0.35f)
            .setResultListener { result, input ->
                if (!isClosed.get()) {
                    dispatchResult(result, input.width, input.height)
                }
            }
            .setErrorListener { error ->
                if (!isClosed.get()) {
                    onError(error.message ?: "Erro inesperado no detector de pose.")
                }
            }
            .build()

        return PoseLandmarker.createFromOptions(context, options)
    }

    private fun dispatchResult(result: PoseLandmarkerResult, width: Int, height: Int) {
        val now = SystemClock.uptimeMillis()
        fpsFrameCount += 1
        val elapsed = now - fpsWindowStartMs
        if (elapsed >= 700L) {
            currentFps = ((fpsFrameCount * 1000L) / elapsed).toInt().coerceIn(0, 120)
            fpsFrameCount = 0
            fpsWindowStartMs = now
        }

        val imageLandmarks = result.landmarks().firstOrNull()?.map { lm ->
            PosePoint(
                x = lm.x(),
                y = lm.y(),
                z = lm.z(),
                visibility = lm.visibility().orElse(1f),
            )
        }

        val worldLandmarks = result.worldLandmarks().firstOrNull()?.map { lm ->
            PosePoint(
                x = lm.x(),
                y = lm.y(),
                z = lm.z(),
                visibility = lm.visibility().orElse(1f),
            )
        }

        onResult(
            PoseFrameResult(
                landmarks = imageLandmarks,
                worldLandmarks = worldLandmarks,
                imageWidth = width,
                imageHeight = height,
                timestampMs = result.timestampMs(),
                fps = currentFps,
                delegateLabel = if (activeDelegate == Delegate.GPU) "GPU" else "CPU",
            ),
        )
    }
}
