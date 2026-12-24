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
import java.util.concurrent.atomic.AtomicReference

enum class ModelVariant(
    val labelPt: String,
    val assetFileName: String,
) {
    LITE("Rápido", "pose_landmarker_lite.task"),
    FULL("Preciso", "pose_landmarker_full.task"),
}

enum class ComputeDelegate(
    val labelPt: String,
    val badge: String,
) {
    CPU("CPU · estável", "CPU"),
    GPU("GPU · experimental", "GPU"),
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
    private val landmarkerRef = AtomicReference<PoseLandmarker?>(null)
    private val isClosed = AtomicBoolean(false)
    private val isInferring = AtomicBoolean(false)
    private val inferenceStartedAtMs = AtomicLong(0L)
    private val lastTimestampMs = AtomicLong(0L)

    // Double-buffered reusable bitmaps eliminate per-frame allocations and GC pauses.
    private val bitmapPool = arrayOfNulls<Bitmap>(2)
    private var poolIndex = 0

    @Volatile
    private var activeDelegateLabel: String = "CPU"

    private var fpsWindowStartMs: Long = 0L
    private var fpsFrameCount: Int = 0

    @Volatile
    private var currentFps: Int = 0

    fun setup(
        modelVariant: ModelVariant,
        preferredDelegate: ComputeDelegate = ComputeDelegate.CPU,
    ): String {
        closeInternal()
        isClosed.set(false)
        isInferring.set(false)
        fpsWindowStartMs = SystemClock.uptimeMillis()
        fpsFrameCount = 0
        currentFps = 0

        if (preferredDelegate == ComputeDelegate.GPU) {
            val gpuAttempt = runCatching {
                createLandmarker(modelVariant.assetFileName, Delegate.GPU)
            }
            if (gpuAttempt.isSuccess) {
                val created = gpuAttempt.getOrNull()
                if (isClosed.get()) {
                    runCatching { created?.close() }
                    return "GPU"
                }
                landmarkerRef.set(created)
                activeDelegateLabel = "GPU"
                return "GPU"
            }
        }

        val cpuAttempt = runCatching {
            createLandmarker(modelVariant.assetFileName, Delegate.CPU)
        }
        if (cpuAttempt.isSuccess) {
            val created = cpuAttempt.getOrNull()
            if (isClosed.get()) {
                runCatching { created?.close() }
                return "CPU"
            }
            landmarkerRef.set(created)
            activeDelegateLabel = "CPU"
            return "CPU"
        }

        val cpuMsg = cpuAttempt.exceptionOrNull()?.message ?: "erro desconhecido"
        throw IllegalStateException("Falha ao carregar MediaPipe (CPU: $cpuMsg)")
    }

    fun detectLiveStream(imageProxy: ImageProxy) {
        val active = landmarkerRef.get()
        if (active == null || isClosed.get()) {
            imageProxy.close()
            return
        }

        val now = SystemClock.uptimeMillis()
        // Drop incoming frame immediately if MediaPipe is still busy with the previous frame,
        // freeing CPU cores for inference instead of wasting cycles copying pixels.
        if (!isInferring.compareAndSet(false, true)) {
            if (now - inferenceStartedAtMs.get() < INFERENCE_WATCHDOG_MS) {
                imageProxy.close()
                return
            }
            // Watchdog recovery if a callback was ever skipped.
            isInferring.set(true)
        }
        inferenceStartedAtMs.set(now)

        val rotationDegrees = imageProxy.imageInfo.rotationDegrees
        val bitmap = try {
            extractBitmapFast(imageProxy)
        } catch (error: Throwable) {
            isInferring.set(false)
            imageProxy.close()
            onError("Erro ao ler frame da câmera: ${error.message}")
            return
        }
        imageProxy.close()

        // When CameraX setOutputImageRotationEnabled(true) is active, rotationDegrees is 0
        // and we completely skip Java/Skia Bitmap rotation!
        val uprightBitmap = if (rotationDegrees != 0) {
            val matrix = Matrix().apply { postRotate(rotationDegrees.toFloat()) }
            Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, false)
        } else {
            bitmap
        }

        val timestampMs = lastTimestampMs.updateAndGet { prev ->
            if (now > prev) now else prev + 1L
        }

        try {
            val mpImage = BitmapImageBuilder(uprightBitmap).build()
            active.detectAsync(mpImage, timestampMs)
        } catch (error: Throwable) {
            isInferring.set(false)
            onError("Erro na inferência de pose: ${error.message}")
        }
    }

    private fun extractBitmapFast(imageProxy: ImageProxy): Bitmap {
        val width = imageProxy.width
        val height = imageProxy.height
        val plane = imageProxy.planes[0]
        val expectedStride = width * 4

        // Fast zero-allocation path when RGBA buffer is tightly packed.
        if (plane.rowStride == expectedStride && plane.pixelStride == 4) {
            val slot = poolIndex
            poolIndex = (poolIndex + 1) and 1
            var reusable = bitmapPool[slot]
            if (reusable == null || reusable.isRecycled || reusable.width != width || reusable.height != height) {
                reusable = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                bitmapPool[slot] = reusable
            }
            val buffer = plane.buffer
            buffer.rewind()
            reusable.copyPixelsFromBuffer(buffer)
            return reusable
        }

        return imageProxy.toBitmap()
    }

    fun close() {
        isClosed.set(true)
        isInferring.set(false)
        closeInternal()
    }

    private fun closeInternal() {
        val old = landmarkerRef.getAndSet(null)
        runCatching { old?.close() }
        for (i in bitmapPool.indices) {
            bitmapPool[i] = null
        }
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
                isInferring.set(false)
                if (!isClosed.get()) {
                    dispatchResult(result, input.width, input.height)
                }
            }
            .setErrorListener { error ->
                isInferring.set(false)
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
        if (elapsed >= 600L) {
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
                delegateLabel = activeDelegateLabel,
            ),
        )
    }

    companion object {
        private const val INFERENCE_WATCHDOG_MS = 450L
    }
}
