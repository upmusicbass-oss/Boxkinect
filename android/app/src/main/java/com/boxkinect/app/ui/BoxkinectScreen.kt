package com.boxkinect.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.SystemClock
import android.util.Size
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.boxkinect.app.audio.PunchSoundPlayer
import com.boxkinect.app.data.PreferencesStore
import com.boxkinect.app.detector.PoseLandmarkIndex
import com.boxkinect.app.detector.PosePoint
import com.boxkinect.app.detector.PunchDetector
import com.boxkinect.app.detector.PunchType
import com.boxkinect.app.detector.Sensitivity
import com.boxkinect.app.detector.Stance
import com.boxkinect.app.detector.TrackingQuality
import com.boxkinect.app.vision.ModelVariant
import com.boxkinect.app.vision.PoseFrameResult
import com.boxkinect.app.vision.PoseLandmarkerHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.Executors
import kotlin.math.hypot

private const val MAX_TRAIL_POINTS = 7

@Composable
fun BoxkinectScreen(
    onKeepScreenOnChanged: (Boolean) -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()

    val prefs = remember { PreferencesStore(context) }
    val soundPlayer = remember { PunchSoundPlayer() }
    val cameraExecutor = remember { Executors.newSingleThreadExecutor() }

    var stance by remember { mutableStateOf(prefs.stance) }
    var sensitivity by remember { mutableStateOf(prefs.sensitivity) }
    var modelVariant by remember { mutableStateOf(prefs.modelVariant) }
    var soundEnabled by remember { mutableStateOf(prefs.soundEnabled) }
    var useFrontCamera by remember { mutableStateOf(prefs.useFrontCamera) }

    val detector = remember { PunchDetector(initialSensitivity = prefs.sensitivity) }

    var hasCameraPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    var isTraining by remember { mutableStateOf(false) }
    var isModelReady by remember { mutableStateOf(false) }
    var isStarting by remember { mutableStateOf(false) }
    var statusMessage by remember {
        mutableStateOf("Pronto quando você estiver. Processamento 100% local no aparelho.")
    }
    var isErrorStatus by remember { mutableStateOf(false) }

    var jabCount by remember { mutableIntStateOf(0) }
    var crossCount by remember { mutableIntStateOf(0) }
    var hookCount by remember { mutableIntStateOf(0) }
    var lastPunch by remember { mutableStateOf<PunchType?>(null) }
    var lastPunchTriggerId by remember { mutableIntStateOf(0) }

    var accumulatedSessionMs by remember { mutableLongStateOf(0L) }
    var sessionStartedAtMs by remember { mutableLongStateOf(0L) }
    var displayedSessionSec by remember { mutableLongStateOf(0L) }

    var liveFps by remember { mutableIntStateOf(0) }
    var delegateLabel by remember { mutableStateOf("GPU") }
    var overlaySnapshot by remember { mutableStateOf<OverlaySnapshot?>(null) }
    var previewViewRef by remember { mutableStateOf<PreviewView?>(null) }

    // Adaptive smoothed overlay state kept outside Compose state to avoid GC churn.
    val smoothedLandmarks = remember { HashMap<Int, PosePoint>() }
    val leftTrail = remember { ArrayDeque<Offset>() }
    val rightTrail = remember { ArrayDeque<Offset>() }
    val mainExecutor = remember { ContextCompat.getMainExecutor(context) }

    val activeStanceRef = remember { mutableStateOf(stance) }
    val activeSoundRef = remember { mutableStateOf(soundEnabled) }
    activeStanceRef.value = stance
    activeSoundRef.value = soundEnabled

    fun clearOverlayBuffers() {
        smoothedLandmarks.clear()
        leftTrail.clear()
        rightTrail.clear()
        overlaySnapshot = null
    }

    fun smoothLandmarksForOverlay(raw: List<PosePoint>?): List<PosePoint>? {
        if (raw == null) {
            smoothedLandmarks.clear()
            return null
        }
        val smoothed = ArrayList<PosePoint>(raw.size)
        for (i in raw.indices) {
            val pt = raw[i]
            if (pt.visibility < 0.3f) {
                smoothedLandmarks.remove(i)
                smoothed.add(pt)
                continue
            }
            val prev = smoothedLandmarks[i]
            val next = if (prev == null) {
                pt
            } else {
                val delta = hypot(pt.x - prev.x, pt.y - prev.y)
                val alpha = (0.28f + delta * 14f).coerceIn(0.28f, 0.92f)
                PosePoint(
                    x = prev.x + (pt.x - prev.x) * alpha,
                    y = prev.y + (pt.y - prev.y) * alpha,
                    z = pt.z,
                    visibility = pt.visibility,
                )
            }
            smoothedLandmarks[i] = next
            smoothed.add(next)
        }
        return smoothed
    }

    fun pushTrail(queue: ArrayDeque<Offset>, point: PosePoint?) {
        if (point == null || point.visibility < 0.35f) {
            if (queue.isNotEmpty()) queue.removeFirst()
            return
        }
        queue.addLast(Offset(point.x, point.y))
        while (queue.size > MAX_TRAIL_POINTS) queue.removeFirst()
    }

    val landmarkerHelper = remember {
        PoseLandmarkerHelper(
            context = context,
            onResult = { frame: PoseFrameResult ->
                mainExecutor.execute {
                    if (!isTraining) return@execute
                    val punches = synchronized(detector) {
                        detector.update(
                            landmarks = frame.landmarks,
                            nowMs = frame.timestampMs,
                            stance = activeStanceRef.value,
                            worldLandmarks = frame.worldLandmarks,
                        )
                    }
                    val detState = synchronized(detector) { detector.getState() }

                    for (punch in punches) {
                        when (punch) {
                            PunchType.JAB -> jabCount += 1
                            PunchType.CROSS -> crossCount += 1
                            PunchType.HOOK -> hookCount += 1
                        }
                        lastPunch = punch
                        lastPunchTriggerId += 1
                        if (activeSoundRef.value) {
                            soundPlayer.play(punch)
                        }
                    }

                    liveFps = frame.fps
                    delegateLabel = frame.delegateLabel

                    val smoothed = smoothLandmarksForOverlay(frame.landmarks)
                    if (smoothed == null && detState.trackingQuality == TrackingQuality.LOST) {
                        clearOverlayBuffers()
                    } else {
                        pushTrail(leftTrail, smoothed?.getOrNull(PoseLandmarkIndex.LEFT_WRIST))
                        pushTrail(rightTrail, smoothed?.getOrNull(PoseLandmarkIndex.RIGHT_WRIST))
                        overlaySnapshot = OverlaySnapshot(
                            landmarks = smoothed,
                            leftTrail = leftTrail.toList(),
                            rightTrail = rightTrail.toList(),
                            imageWidth = frame.imageWidth,
                            imageHeight = frame.imageHeight,
                            detectorState = detState,
                            frameTimestampMs = frame.timestampMs,
                        )
                    }
                }
            },
            onError = { errorMsg ->
                mainExecutor.execute {
                    statusMessage = errorMsg
                    isErrorStatus = true
                }
            },
        )
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasCameraPermission = granted
        if (granted) {
            isTraining = true
            isErrorStatus = false
        } else {
            statusMessage = "Permita o acesso à câmera nas configurações do Android para iniciar o treino."
            isErrorStatus = true
        }
    }

    // Keep screen awake while training.
    LaunchedEffect(isTraining) {
        onKeepScreenOnChanged(isTraining)
    }

    // Auto-hide punch flash banner after 1 second.
    LaunchedEffect(lastPunchTriggerId) {
        if (lastPunchTriggerId > 0) {
            delay(1050L)
            lastPunch = null
        }
    }

    // Session clock ticks smoothly only after model is loaded and training is active.
    LaunchedEffect(isTraining, isModelReady) {
        if (isTraining && isModelReady) {
            if (sessionStartedAtMs == 0L) {
                sessionStartedAtMs = SystemClock.elapsedRealtime()
            }
            while (true) {
                val totalMs = accumulatedSessionMs + (SystemClock.elapsedRealtime() - sessionStartedAtMs)
                displayedSessionSec = (totalMs / 1000L).coerceAtLeast(0L)
                delay(250L)
            }
        } else if (sessionStartedAtMs != 0L) {
            accumulatedSessionMs += SystemClock.elapsedRealtime() - sessionStartedAtMs
            sessionStartedAtMs = 0L
            displayedSessionSec = (accumulatedSessionMs / 1000L).coerceAtLeast(0L)
        }
    }

    // Initialize/re-initialize MediaPipe & bind CameraX whenever training state, camera facing, or model changes.
    LaunchedEffect(isTraining, hasCameraPermission, useFrontCamera, modelVariant, previewViewRef) {
        val cameraProvider = withContext(Dispatchers.IO) {
            ProcessCameraProvider.getInstance(context).get()
        }

        if (!isTraining || !hasCameraPermission) {
            cameraProvider.unbindAll()
            withContext(Dispatchers.IO) { landmarkerHelper.close() }
            isModelReady = false
            isStarting = false
            liveFps = 0
            clearOverlayBuffers()
            synchronized(detector) { detector.reset() }
            return@LaunchedEffect
        }

        val previewView = previewViewRef ?: return@LaunchedEffect

        isStarting = true
        isModelReady = false
        isErrorStatus = false
        statusMessage = "Carregando modelo ${modelVariant.labelPt}…"
        clearOverlayBuffers()
        synchronized(detector) { detector.reset() }

        val setupResult = withContext(Dispatchers.IO) {
            runCatching { landmarkerHelper.setup(modelVariant) }
        }
        if (setupResult.isFailure) {
            isStarting = false
            isTraining = false
            isErrorStatus = true
            statusMessage = setupResult.exceptionOrNull()?.message ?: "Não foi possível carregar o detector."
            return@LaunchedEffect
        }
        delegateLabel = setupResult.getOrDefault("GPU")

        try {
            val selector = if (useFrontCamera) {
                CameraSelector.DEFAULT_FRONT_CAMERA
            } else {
                CameraSelector.DEFAULT_BACK_CAMERA
            }

            val preview = Preview.Builder().build().also {
                it.surfaceProvider = previewView.surfaceProvider
            }

            val resolutionSelector = ResolutionSelector.Builder()
                .setResolutionStrategy(
                    ResolutionStrategy(
                        Size(640, 480),
                        ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER,
                    ),
                )
                .build()

            val analysis = ImageAnalysis.Builder()
                .setResolutionSelector(resolutionSelector)
                .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()

            analysis.setAnalyzer(cameraExecutor) { imageProxy ->
                landmarkerHelper.detectLiveStream(imageProxy)
            }

            cameraProvider.unbindAll()
            cameraProvider.bindToLifecycle(lifecycleOwner, selector, preview, analysis)

            isModelReady = true
            isStarting = false
            statusMessage = "Câmera na altura do peito e luz pela frente. Mantenha rosto e punhos no quadro."
        } catch (error: Throwable) {
            cameraProvider.unbindAll()
            withContext(Dispatchers.IO) { landmarkerHelper.close() }
            isStarting = false
            isTraining = false
            isErrorStatus = true
            statusMessage = "Não foi possível abrir a câmera: ${error.message}"
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            onKeepScreenOnChanged(false)
            landmarkerHelper.close()
            soundPlayer.release()
            cameraExecutor.shutdown()
        }
    }

    val totalCount = jabCount + crossCount + hookCount
    val scrollState = rememberScrollState()

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(BoxkinectColors.Background)
            .safeDrawingPadding()
            .verticalScroll(scrollState)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Top header
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    modifier = Modifier
                        .size(30.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(BoxkinectColors.Accent),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "B",
                        color = BoxkinectColors.AccentDarkText,
                        fontWeight = FontWeight.ExtraBold,
                        fontSize = 17.sp,
                    )
                }
                Spacer(modifier = Modifier.width(10.dp))
                Text(
                    text = "boxkinect",
                    color = BoxkinectColors.TextPrimary,
                    fontWeight = FontWeight.Bold,
                    fontSize = 20.sp,
                    letterSpacing = (-0.5).sp,
                )
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                IconActionChip(
                    label = if (soundEnabled) "♪" else "✕",
                    active = soundEnabled,
                    onClick = {
                        soundEnabled = !soundEnabled
                        prefs.soundEnabled = soundEnabled
                    },
                )
                IconActionChip(
                    label = "↺",
                    active = false,
                    onClick = {
                        jabCount = 0
                        crossCount = 0
                        hookCount = 0
                        lastPunch = null
                        accumulatedSessionMs = 0L
                        sessionStartedAtMs = if (isTraining && isModelReady) SystemClock.elapsedRealtime() else 0L
                        displayedSessionSec = 0L
                        clearOverlayBuffers()
                        synchronized(detector) { detector.reset() }
                        statusMessage = if (isTraining) {
                            "Contagem zerada. Continue seu treino."
                        } else {
                            "Contagem zerada. Inicie o treino quando estiver pronto."
                        }
                        isErrorStatus = false
                    },
                )
            }
        }

        // Live camera viewport with pose skeleton overlay
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = BoxkinectColors.Surface,
            border = BorderStroke(1.dp, BoxkinectColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(10.dp)) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .aspectRatio(3f / 4f)
                        .clip(RoundedCornerShape(10.dp))
                        .background(
                            Brush.radialGradient(
                                colors = listOf(Color(0xFF272A28), Color(0xFF121417)),
                            ),
                        ),
                ) {
                    if (isTraining && hasCameraPermission) {
                        AndroidView(
                            factory = { ctx ->
                                PreviewView(ctx).apply {
                                    scaleType = PreviewView.ScaleType.FILL_CENTER
                                    implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                                }.also { previewViewRef = it }
                            },
                            update = { view -> previewViewRef = view },
                            modifier = Modifier.fillMaxSize(),
                        )

                        PoseOverlayCanvas(
                            snapshot = overlaySnapshot,
                            mirrorHorizontally = useFrontCamera,
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else {
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(56.dp)
                                    .clip(RoundedCornerShape(16.dp))
                                    .border(1.dp, Color(0xFF474A42), RoundedCornerShape(16.dp)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text("⌁", color = BoxkinectColors.Accent, fontSize = 28.sp)
                            }
                            Spacer(modifier = Modifier.height(12.dp))
                            Text(
                                text = "Seu espaço de treino",
                                color = BoxkinectColors.TextPrimary,
                                fontWeight = FontWeight.SemiBold,
                                fontSize = 16.sp,
                            )
                            Spacer(modifier = Modifier.height(6.dp))
                            Text(
                                text = "Posicione o celular na altura do peito com luz pela frente. Mantenha rosto e punhos no quadro.",
                                color = BoxkinectColors.TextMuted,
                                fontSize = 12.sp,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }

                    // Top-left live/FPS badge
                    Row(
                        modifier = Modifier
                            .align(Alignment.TopStart)
                            .padding(10.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        StatusBadge(
                            text = when {
                                isStarting -> "CARREGANDO"
                                isTraining && liveFps > 0 -> "$liveFps FPS · $delegateLabel"
                                isTraining -> "CÂMERA ATIVA"
                                else -> "DESLIGADA"
                            },
                            dotColor = if (isTraining) BoxkinectColors.Accent else Color(0xFF777777),
                            borderColor = Color.White.copy(alpha = 0.14f),
                            bgColor = BoxkinectColors.BadgeBg,
                        )
                    }

                    // Top-right guard badge + camera flip
                    Row(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(10.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (isTraining && isModelReady) {
                            val detState = overlaySnapshot?.detectorState
                            val hasPose = overlaySnapshot?.landmarks != null
                            val quality = detState?.trackingQuality ?: TrackingQuality.LOST
                            val isLow = !hasPose || quality == TrackingQuality.LOST || quality == TrackingQuality.LOW
                            val guarded = hasPose && detState?.chinGuardActive == true && !isLow
                            val guardText = when {
                                !hasPose && quality == TrackingQuality.LOST -> "BUSCANDO POSE"
                                isLow -> "AJUSTE LUZ"
                                guarded -> "GUARDA · ${sensitivity.badgeTag}"
                                else -> "PRONTO · ${sensitivity.badgeTag}"
                            }
                            StatusBadge(
                                text = guardText,
                                dotColor = when {
                                    guarded -> BoxkinectColors.Accent
                                    isLow -> BoxkinectColors.Coral
                                    else -> Color(0xFF999999)
                                },
                                borderColor = when {
                                    guarded -> BoxkinectColors.Accent.copy(alpha = 0.45f)
                                    isLow -> BoxkinectColors.Coral.copy(alpha = 0.45f)
                                    else -> Color.White.copy(alpha = 0.14f)
                                },
                                bgColor = when {
                                    guarded -> BoxkinectColors.GuardBg
                                    isLow -> BoxkinectColors.LowQualityBg
                                    else -> BoxkinectColors.BadgeBg
                                },
                            )
                        }

                        // Camera flip button
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(BoxkinectColors.BadgeBg)
                                .border(1.dp, Color.White.copy(alpha = 0.16f), RoundedCornerShape(6.dp))
                                .clickable {
                                    useFrontCamera = !useFrontCamera
                                    prefs.useFrontCamera = useFrontCamera
                                }
                                .padding(horizontal = 9.dp, vertical = 6.dp),
                        ) {
                            Text(
                                text = if (useFrontCamera) "↻ FRONT" else "↻ TRAS",
                                color = BoxkinectColors.TextPrimary,
                                fontSize = 9.sp,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = 0.8.sp,
                            )
                        }
                    }

                    // Bottom-right last punch banner
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(12.dp),
                    ) {
                        androidx.compose.animation.AnimatedVisibility(
                            visible = lastPunch != null,
                            enter = fadeIn() + scaleIn(initialScale = 0.9f),
                            exit = fadeOut() + scaleOut(targetScale = 0.92f),
                        ) {
                            val punch = lastPunch
                            if (punch != null) {
                                Row(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(BoxkinectColors.GuardBg)
                                        .border(1.dp, BoxkinectColors.Accent.copy(alpha = 0.45f), RoundedCornerShape(10.dp))
                                        .padding(horizontal = 14.dp, vertical = 9.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Text("✦", color = BoxkinectColors.Accent, fontSize = 22.sp)
                                    Column {
                                        Text(
                                            text = "GOLPE DETECTADO",
                                            color = BoxkinectColors.TextMuted,
                                            fontSize = 8.sp,
                                            fontWeight = FontWeight.Bold,
                                            letterSpacing = 1.sp,
                                        )
                                        Text(
                                            text = punch.labelPt,
                                            color = BoxkinectColors.TextPrimary,
                                            fontSize = 18.sp,
                                            fontWeight = FontWeight.ExtraBold,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                Spacer(modifier = Modifier.height(10.dp))

                // Controls + Session clock
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Button(
                        onClick = {
                            if (hasCameraPermission) {
                                isTraining = true
                            } else {
                                permissionLauncher.launch(Manifest.permission.CAMERA)
                            }
                        },
                        enabled = !isTraining && !isStarting,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = BoxkinectColors.Accent,
                            contentColor = BoxkinectColors.AccentDarkText,
                            disabledContainerColor = BoxkinectColors.Accent.copy(alpha = 0.45f),
                            disabledContentColor = BoxkinectColors.AccentDarkText,
                        ),
                        shape = RoundedCornerShape(8.dp),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
                    ) {
                        Text(
                            text = if (isStarting) "Carregando…" else "▶ Iniciar treino",
                            fontWeight = FontWeight.Bold,
                            fontSize = 13.sp,
                        )
                    }

                    OutlinedButton(
                        onClick = {
                            isTraining = false
                            statusMessage = "Treino pausado. Sua contagem e tempo foram mantidos."
                            isErrorStatus = false
                        },
                        enabled = isTraining || isStarting,
                        shape = RoundedCornerShape(8.dp),
                        border = BorderStroke(1.dp, Color(0xFF393A40)),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                    ) {
                        Text(
                            text = "Pausar",
                            color = if (isTraining) BoxkinectColors.TextPrimary else BoxkinectColors.TextMuted,
                            fontSize = 13.sp,
                        )
                    }

                    Spacer(modifier = Modifier.weight(1f))

                    Text(
                        text = formatClock(displayedSessionSec),
                        color = BoxkinectColors.TextPrimary,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 18.sp,
                    )
                }

                Spacer(modifier = Modifier.height(8.dp))

                Text(
                    text = statusMessage,
                    color = if (isErrorStatus) Color(0xFFFF907A) else BoxkinectColors.TextMuted,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                )
            }
        }

        // Counters summary card
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = BoxkinectColors.Surface,
            border = BorderStroke(1.dp, BoxkinectColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(
                            Brush.horizontalGradient(
                                listOf(
                                    BoxkinectColors.Accent.copy(alpha = 0.11f),
                                    BoxkinectColors.Accent.copy(alpha = 0.03f),
                                ),
                            ),
                        )
                        .border(1.dp, Color(0xFF3C422C), RoundedCornerShape(10.dp))
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column {
                        Text(
                            text = "TOTAL DE GOLPES",
                            color = Color(0xFFB6B995),
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 1.2.sp,
                        )
                        Text(
                            text = if (totalCount == 0) "movimente-se para começar" else "sessão em andamento",
                            color = BoxkinectColors.TextMuted,
                            fontSize = 11.sp,
                        )
                    }
                    Text(
                        text = totalCount.toString(),
                        color = BoxkinectColors.TextPrimary,
                        fontWeight = FontWeight.Bold,
                        fontSize = 36.sp,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PunchStatTile(
                        code = "01",
                        name = "Jab",
                        count = jabCount,
                        accent = BoxkinectColors.Accent,
                        modifier = Modifier.weight(1f),
                    )
                    PunchStatTile(
                        code = "02",
                        name = "Direto",
                        count = crossCount,
                        accent = BoxkinectColors.Coral,
                        modifier = Modifier.weight(1f),
                    )
                    PunchStatTile(
                        code = "03",
                        name = "Gancho",
                        count = hookCount,
                        accent = BoxkinectColors.BlueHook,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        // Settings panel: Stance, Sensitivity, Model
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = BoxkinectColors.Surface,
            border = BorderStroke(1.dp, BoxkinectColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SelectorGroup(
                    title = "BASE",
                    options = Stance.entries,
                    selected = stance,
                    label = { it.labelPt },
                    onSelect = { next ->
                        stance = next
                        prefs.stance = next
                        synchronized(detector) { detector.reset() }
                        leftTrail.clear()
                        rightTrail.clear()
                    },
                )

                SelectorGroup(
                    title = "SENSIBILIDADE",
                    options = Sensitivity.entries,
                    selected = sensitivity,
                    label = { it.labelPt },
                    onSelect = { next ->
                        sensitivity = next
                        prefs.sensitivity = next
                        synchronized(detector) {
                            detector.setSensitivity(next)
                            detector.reset()
                        }
                        leftTrail.clear()
                        rightTrail.clear()
                    },
                )

                SelectorGroup(
                    title = "MODELO DE POSE",
                    options = ModelVariant.entries,
                    selected = modelVariant,
                    label = { "${it.labelPt} (${if (it == ModelVariant.FULL) "Full" else "Lite"})" },
                    onSelect = { next ->
                        if (modelVariant != next) {
                            modelVariant = next
                            prefs.modelVariant = next
                        }
                    },
                )
            }
        }

        Text(
            text = "Detecção 100% local no dispositivo (sem gravação nem envio de vídeo). Use espaço livre e não golpeie objetos ou pessoas.",
            color = BoxkinectColors.TextMuted,
            fontSize = 10.sp,
            lineHeight = 15.sp,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun StatusBadge(
    text: String,
    dotColor: Color,
    borderColor: Color,
    bgColor: Color,
) {
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(bgColor)
            .border(1.dp, borderColor, RoundedCornerShape(6.dp))
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = text,
            color = BoxkinectColors.TextPrimary,
            fontSize = 9.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = 0.8.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun IconActionChip(
    label: String,
    active: Boolean,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(34.dp)
            .clip(RoundedCornerShape(8.dp))
            .border(1.dp, BoxkinectColors.Border, RoundedCornerShape(8.dp))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (active) BoxkinectColors.Accent else BoxkinectColors.TextMuted,
            fontSize = 18.sp,
            fontWeight = FontWeight.Medium,
        )
    }
}

@Composable
private fun PunchStatTile(
    code: String,
    name: String,
    count: Int,
    accent: Color,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .background(BoxkinectColors.SurfaceElevated)
            .border(1.dp, BoxkinectColors.Border, RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(accent.copy(alpha = 0.14f))
                    .padding(horizontal = 6.dp, vertical = 3.dp),
            ) {
                Text(
                    text = code,
                    color = accent,
                    fontSize = 10.sp,
                    fontWeight = FontWeight.Bold,
                )
            }
            Text(
                text = count.toString(),
                color = BoxkinectColors.TextPrimary,
                fontSize = 22.sp,
                fontWeight = FontWeight.Bold,
            )
        }
        Text(
            text = name,
            color = BoxkinectColors.TextMuted,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
private fun <T> SelectorGroup(
    title: String,
    options: List<T>,
    selected: T,
    label: (T) -> String,
    onSelect: (T) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = title,
            color = BoxkinectColors.Accent,
            fontSize = 10.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = 1.4.sp,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for (option in options) {
                val isSelected = option == selected
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(8.dp))
                        .background(
                            if (isSelected) BoxkinectColors.Accent.copy(alpha = 0.16f)
                            else BoxkinectColors.SurfaceElevated,
                        )
                        .border(
                            1.dp,
                            if (isSelected) BoxkinectColors.Accent.copy(alpha = 0.65f)
                            else BoxkinectColors.Border,
                            RoundedCornerShape(8.dp),
                        )
                        .clickable { onSelect(option) }
                        .padding(horizontal = 8.dp, vertical = 9.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = label(option),
                        color = if (isSelected) BoxkinectColors.Accent else BoxkinectColors.TextPrimary,
                        fontSize = 12.sp,
                        fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

private fun formatClock(totalSeconds: Long): String {
    val minutes = totalSeconds / 60L
    val seconds = totalSeconds % 60L
    return "%02d:%02d".format(minutes, seconds)
}
