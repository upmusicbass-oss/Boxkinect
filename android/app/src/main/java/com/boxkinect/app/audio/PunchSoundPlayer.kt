package com.boxkinect.app.audio

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import com.boxkinect.app.detector.PunchType
import java.util.concurrent.Executors
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.pow
import kotlin.random.Random

/**
 * Low-latency synthesized punch sound effects using pre-computed PCM buffers.
 * No external sound assets required and zero per-punch buffer allocation.
 */
class PunchSoundPlayer {
    private val executor = Executors.newSingleThreadExecutor()
    private val pcmBuffers: Map<PunchType, ShortArray> = mapOf(
        PunchType.JAB to synthesizePunch(startFreqHz = 160.0),
        PunchType.CROSS to synthesizePunch(startFreqHz = 105.0),
        PunchType.HOOK to synthesizePunch(startFreqHz = 128.0),
    )

    @Volatile
    private var released = false

    fun play(kind: PunchType) {
        if (released) return
        val samples = pcmBuffers[kind] ?: return
        executor.execute {
            if (released) return@execute
            playPcm(samples)
        }
    }

    fun release() {
        released = true
        executor.shutdownNow()
    }

    private fun playPcm(samples: ShortArray) {
        val byteCount = samples.size * 2
        val track = try {
            AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_GAME)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(SAMPLE_RATE)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(byteCount)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()
        } catch (_: Throwable) {
            return
        }

        try {
            track.write(samples, 0, samples.size)
            track.play()
            Thread.sleep(DURATION_MS + 25L)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (_: Throwable) {
            // Ignore transient audio focus/hardware errors.
        } finally {
            runCatching {
                track.stop()
                track.release()
            }
        }
    }

    companion object {
        private const val SAMPLE_RATE = 44100
        private const val DURATION_MS = 140L

        private fun synthesizePunch(startFreqHz: Double): ShortArray {
            val totalSamples = (SAMPLE_RATE * DURATION_MS / 1000L).toInt()
            val noiseSamples = (SAMPLE_RATE * 0.07).toInt()
            val out = ShortArray(totalSamples)
            val endFreqHz = 46.0
            val rng = Random(startFreqHz.toInt())
            var phase = 0.0

            for (i in 0 until totalSamples) {
                val t = i.toDouble() / SAMPLE_RATE
                val frac = i.toDouble() / totalSamples
                val freq = startFreqHz * (endFreqHz / startFreqHz).pow(frac)
                phase += 2.0 * PI * freq / SAMPLE_RATE

                // Triangle wave for warm punch thump.
                val wrapped = (phase / (2.0 * PI)) % 1.0
                val triangle = 4.0 * abs(wrapped - 0.5) - 1.0
                val toneEnv = exp(-t * 28.0) * 0.55

                val noise = if (i < noiseSamples) {
                    val noiseEnv = (1.0 - i.toDouble() / noiseSamples) * exp(-t * 32.0)
                    (rng.nextDouble() * 2.0 - 1.0) * noiseEnv * 0.35
                } else {
                    0.0
                }

                val mixed = (triangle * toneEnv + noise).coerceIn(-1.0, 1.0)
                out[i] = (mixed * Short.MAX_VALUE).toInt().toShort()
            }
            return out
        }
    }
}
