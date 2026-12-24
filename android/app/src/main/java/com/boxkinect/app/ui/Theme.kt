package com.boxkinect.app.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

object BoxkinectColors {
    val Background = Color(0xFF101114)
    val Surface = Color(0xFF18191E)
    val SurfaceElevated = Color(0xFF1F2128)
    val Border = Color(0xFF2A2B31)
    val TextPrimary = Color(0xFFF4F3F0)
    val TextMuted = Color(0xFF989AA4)
    val Accent = Color(0xFFD9FF61)
    val AccentDarkText = Color(0xFF171812)
    val Coral = Color(0xFFFF704F)
    val BlueHook = Color(0xFF92C3FF)
    val GuardBg = Color(0xDB14170F)
    val LowQualityBg = Color(0xDB211512)
    val BadgeBg = Color(0xBB111318)
}

private val BoxkinectDarkScheme = darkColorScheme(
    primary = BoxkinectColors.Accent,
    onPrimary = BoxkinectColors.AccentDarkText,
    secondary = BoxkinectColors.Coral,
    onSecondary = Color.White,
    background = BoxkinectColors.Background,
    onBackground = BoxkinectColors.TextPrimary,
    surface = BoxkinectColors.Surface,
    onSurface = BoxkinectColors.TextPrimary,
    surfaceVariant = BoxkinectColors.SurfaceElevated,
    onSurfaceVariant = BoxkinectColors.TextMuted,
    outline = BoxkinectColors.Border,
)

@Composable
fun BoxkinectTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = BoxkinectDarkScheme,
        content = content,
    )
}
