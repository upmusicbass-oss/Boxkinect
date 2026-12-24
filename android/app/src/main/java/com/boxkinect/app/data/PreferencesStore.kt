package com.boxkinect.app.data

import android.content.Context
import com.boxkinect.app.detector.Sensitivity
import com.boxkinect.app.detector.Stance
import com.boxkinect.app.vision.ComputeDelegate
import com.boxkinect.app.vision.ModelVariant

class PreferencesStore(context: Context) {
    private val prefs = context.getSharedPreferences("boxkinect_prefs", Context.MODE_PRIVATE)

    var stance: Stance
        get() = prefs.getString(KEY_STANCE, null)
            ?.let { runCatching { Stance.valueOf(it) }.getOrNull() }
            ?: Stance.ORTHODOX
        set(value) = prefs.edit().putString(KEY_STANCE, value.name).apply()

    var sensitivity: Sensitivity
        get() = prefs.getString(KEY_SENSITIVITY, null)
            ?.let { runCatching { Sensitivity.valueOf(it) }.getOrNull() }
            ?: Sensitivity.MEDIUM
        set(value) = prefs.edit().putString(KEY_SENSITIVITY, value.name).apply()

    var modelVariant: ModelVariant
        get() = prefs.getString(KEY_MODEL, null)
            ?.let { runCatching { ModelVariant.valueOf(it) }.getOrNull() }
            ?: ModelVariant.LITE
        set(value) = prefs.edit().putString(KEY_MODEL, value.name).apply()

    var computeDelegate: ComputeDelegate
        get() = prefs.getString(KEY_DELEGATE, null)
            ?.let { runCatching { ComputeDelegate.valueOf(it) }.getOrNull() }
            ?: ComputeDelegate.AUTO
        set(value) = prefs.edit().putString(KEY_DELEGATE, value.name).apply()

    var soundEnabled: Boolean
        get() = prefs.getBoolean(KEY_SOUND, true)
        set(value) = prefs.edit().putBoolean(KEY_SOUND, value).apply()

    var useFrontCamera: Boolean
        get() = prefs.getBoolean(KEY_FRONT_CAMERA, true)
        set(value) = prefs.edit().putBoolean(KEY_FRONT_CAMERA, value).apply()

    var exposureBoost: Boolean
        get() = prefs.getBoolean(KEY_EXPOSURE_BOOST, false)
        set(value) = prefs.edit().putBoolean(KEY_EXPOSURE_BOOST, value).apply()

    companion object {
        private const val KEY_STANCE = "stance"
        private const val KEY_SENSITIVITY = "sensitivity"
        private const val KEY_MODEL = "model_variant"
        private const val KEY_DELEGATE = "compute_delegate"
        private const val KEY_SOUND = "sound_enabled"
        private const val KEY_FRONT_CAMERA = "front_camera"
        private const val KEY_EXPOSURE_BOOST = "exposure_boost"
    }
}
