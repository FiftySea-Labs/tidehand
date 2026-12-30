package com.fiftysea.tidehand.mobile.pushseal

import android.content.Context
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.net.Uri
import androidx.core.graphics.PathParser
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest

/**
 * Persists per-host 32-byte `pushSealSecret` values inside Android Keystore
 * backed `EncryptedSharedPreferences`, localized notification preferences, and
 * pre-rendered 128x128 circular entity avatar PNGs so background FCM delivery
 * can decrypt and style notifications without waking JS (M14 §7).
 */
class TideHandPushSealModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TideHandPushSeal")

    AsyncFunction("setHostSecret") { hostId: String, secretB64u: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction
      if (hostId.isBlank() || secretB64u.isBlank()) return@AsyncFunction
      PushSealPreferences.open(ctx)?.edit()?.putString(hostId, secretB64u)?.apply()
    }

    AsyncFunction("deleteHostSecret") { hostId: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction
      if (hostId.isBlank()) return@AsyncFunction
      PushSealPreferences.open(ctx)?.edit()?.remove(hostId)?.apply()
      NotificationAvatarStorage.deleteHostAvatars(ctx, hostId)
    }

    AsyncFunction("syncNotificationPreferences") { prefs: Map<String, Any?> ->
      val ctx = appContext.reactContext ?: return@AsyncFunction
      NotificationAvatarStorage.savePreferences(ctx, prefs)
    }

    AsyncFunction("syncNotificationAvatars") { hostId: String, entries: List<Map<String, Any?>> ->
      val ctx = appContext.reactContext ?: return@AsyncFunction
      if (hostId.isBlank()) return@AsyncFunction
      NotificationAvatarStorage.syncAvatars(ctx, hostId, entries)
    }

    AsyncFunction("cacheLiveActivityAvatar") { fileName: String, entry: Map<String, Any?> ->
      val ctx = appContext.reactContext ?: return@AsyncFunction null as String?
      NotificationAvatarStorage.cacheLiveActivityAvatar(ctx, fileName, entry)
    }
  }
}

internal object PushSealPreferences {
  private const val PREF_FILE = "tidehand_push_seal_secrets"

  fun open(context: Context): SharedPreferences? {
    return try {
      val masterKey = MasterKey.Builder(context)
        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
        .build()
      EncryptedSharedPreferences.create(
        context,
        PREF_FILE,
        masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
      )
    } catch (_: Exception) {
      null
    }
  }
}

internal data class StoredNotificationPrefs(
  val language: String?,
  val fallbackTitle: String?,
  val fallbackBody: String?,
  val allowOnceLabel: String?,
  val declineLabel: String?,
  val attentionChannelName: String?,
  val runsChannelName: String?,
  val pairedHostCount: Int,
)

internal object NotificationAvatarStorage {
  private const val PREFS_FILE = "tidehand_notification_prefs.json"
  private const val AVATARS_DIR = "notification-avatars"
  private const val LIVE_ACTIVITY_AVATARS_DIR = "live-activity-avatars"
  private const val SOURCE_AVATAR_CACHE_SUBDIR = "tidehand-avatars"
  private const val MAX_LIVE_ACTIVITY_AVATAR_FILES = 48
  private const val MAX_SOURCE_AVATAR_BYTES = 512L * 1024L
  private const val AVATAR_SIZE_PX = 128
  private val SAFE_LIVE_ACTIVITY_FILENAME_RE = Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,43}\\.png$")
  private val liveActivityCacheLock = Any()

  private val TONE_PALETTES: Map<String, Pair<Int, Int>> = mapOf(
    "coral" to (Color.parseColor("#fae6e2") to Color.parseColor("#c94630")),
    "cobalt" to (Color.parseColor("#e5eefb") to Color.parseColor("#2558b8")),
    "sage" to (Color.parseColor("#e4f2ea") to Color.parseColor("#1f7349")),
    "amber" to (Color.parseColor("#f9efdc") to Color.parseColor("#b4690e")),
    "violet" to (Color.parseColor("#eeeafc") to Color.parseColor("#6649c9")),
    "teal" to (Color.parseColor("#e2f2f3") to Color.parseColor("#117582")),
    "rose" to (Color.parseColor("#fae7ef") to Color.parseColor("#ba3668")),
    "ink" to (Color.parseColor("#eceae6") to Color.parseColor("#2c2a28")),
  )

  fun stableKeyHash(raw: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
    val sb = StringBuilder(32)
    for (i in 0 until minOf(16, digest.size)) {
      sb.append(String.format("%02x", digest[i]))
    }
    return sb.toString()
  }

  fun savePreferences(context: Context, prefs: Map<String, Any?>) {
    try {
      val json = JSONObject()
      for ((k, v) in prefs) {
        if (v != null) json.put(k, v)
      }
      val file = File(context.filesDir, PREFS_FILE)
      val tmp = File(context.filesDir, "$PREFS_FILE.tmp")
      tmp.writeText(json.toString(), Charsets.UTF_8)
      if (!tmp.renameTo(file)) {
        file.writeText(json.toString(), Charsets.UTF_8)
        tmp.delete()
      }
    } catch (_: Exception) {
      // Best-effort preference persistence.
    }
  }

  fun loadPreferences(context: Context): StoredNotificationPrefs? {
    return try {
      val file = File(context.filesDir, PREFS_FILE)
      if (!file.exists()) return null
      val json = JSONObject(file.readText(Charsets.UTF_8))
      StoredNotificationPrefs(
        language = json.optString("language", "").ifEmpty { null },
        fallbackTitle = json.optString("fallbackTitle", "").ifEmpty { null },
        fallbackBody = json.optString("fallbackBody", "").ifEmpty { null },
        allowOnceLabel = json.optString("allowOnceLabel", "").ifEmpty { null },
        declineLabel = json.optString("declineLabel", "").ifEmpty { null },
        attentionChannelName = json.optString("attentionChannelName", "").ifEmpty { null },
        runsChannelName = json.optString("runsChannelName", "").ifEmpty { null },
        pairedHostCount = json.optInt("pairedHostCount", 0),
      )
    } catch (_: Exception) {
      null
    }
  }

  fun deleteHostAvatars(context: Context, hostId: String) {
    try {
      val hostDir = File(File(context.filesDir, AVATARS_DIR), stableKeyHash(hostId))
      hostDir.deleteRecursively()
    } catch (_: Exception) {
      // Best-effort cleanup.
    }
  }

  fun syncAvatars(context: Context, hostId: String, entries: List<Map<String, Any?>>) {
    try {
      val hostDir = File(File(context.filesDir, AVATARS_DIR), stableKeyHash(hostId))
      hostDir.mkdirs()
      val activeNames = mutableSetOf<String>()
      for (entry in entries) {
        val entityKey = (entry["entityKey"] as? String)?.trim() ?: continue
        if (entityKey.isEmpty()) continue
        val fileName = "${stableKeyHash(entityKey)}.png"
        activeNames.add(fileName)
        val bitmap = renderAvatarBitmap(entry) ?: continue
        val target = File(hostDir, fileName)
        val tmp = File(hostDir, "$fileName.tmp")
        try {
          FileOutputStream(tmp).use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
          }
          if (!tmp.renameTo(target)) {
            target.delete()
            if (!tmp.renameTo(target)) {
              tmp.delete()
            }
          }
        } finally {
          bitmap.recycle()
        }
      }
      hostDir.listFiles()?.forEach { file ->
        if (!activeNames.contains(file.name)) {
          file.delete()
        }
      }
    } catch (_: Exception) {
      // Best-effort avatar cache sync.
    }
  }

  private fun sanitizeLiveActivityFileName(raw: String?): String? {
    val trimmed = raw?.trim() ?: return null
    if (trimmed.isEmpty() || trimmed.length > 48 || trimmed.startsWith(".")) return null
    if (!SAFE_LIVE_ACTIVITY_FILENAME_RE.matches(trimmed)) return null
    if (File(trimmed).name != trimmed) return null
    return trimmed
  }

  private fun resolveAuthorizedSourceImagePath(context: Context, uri: String): String? {
    val rawPath = if (uri.startsWith("file://")) Uri.parse(uri).path else uri
    if (rawPath.isNullOrBlank()) return null
    return try {
      val sourceFile = File(rawPath).canonicalFile
      val allowedRoot = File(context.cacheDir, SOURCE_AVATAR_CACHE_SUBDIR).canonicalFile
      val allowedPrefix = allowedRoot.path.trimEnd(File.separatorChar) + File.separator
      if (!sourceFile.path.startsWith(allowedPrefix)) return null
      if (!sourceFile.isFile) return null
      val size = sourceFile.length()
      if (size <= 0L || size > MAX_SOURCE_AVATAR_BYTES) return null
      sourceFile.path
    } catch (_: Exception) {
      null
    }
  }

  fun cacheLiveActivityAvatar(context: Context, fileName: String, entry: Map<String, Any?>): String? {
    val safeName = sanitizeLiveActivityFileName(fileName) ?: return null
    return synchronized(liveActivityCacheLock) {
      try {
        val sanitizedEntry = if (entry["kind"] == "image") {
          val rawUri = (entry["imageUri"] as? String)?.trim() ?: return@synchronized null
          val authorizedPath = resolveAuthorizedSourceImagePath(context, rawUri) ?: return@synchronized null
          entry.toMutableMap().apply { put("imageUri", authorizedPath) }
        } else {
          entry
        }
        val dir = File(context.filesDir, LIVE_ACTIVITY_AVATARS_DIR)
        dir.mkdirs()
        val bitmap = renderAvatarBitmap(sanitizedEntry, strict = true) ?: return@synchronized null
        val target = File(dir, safeName)
        val tmp = File(dir, "$safeName.tmp")
        try {
          val encoded = FileOutputStream(tmp).use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
          }
          if (!encoded || !tmp.renameTo(target)) return@synchronized null
          target.setLastModified(System.currentTimeMillis())
        } finally {
          if (tmp.exists()) tmp.delete()
          bitmap.recycle()
        }
        pruneLiveActivityAvatarCache(dir)
        safeName
      } catch (_: Exception) {
        null
      }
    }
  }

  private fun pruneLiveActivityAvatarCache(dir: File) {
    val files = dir.listFiles { file -> file.isFile && file.name.endsWith(".png") } ?: return
    if (files.size <= MAX_LIVE_ACTIVITY_AVATAR_FILES) return
    val sorted = files.sortedByDescending { it.lastModified() }
    for (stale in sorted.drop(MAX_LIVE_ACTIVITY_AVATAR_FILES)) {
      stale.delete()
    }
  }

  fun loadAvatarBitmap(context: Context, hostId: String, sender: OpenedPushSender): Bitmap? {
    val file = File(
      File(File(context.filesDir, AVATARS_DIR), stableKeyHash(hostId)),
      "${stableKeyHash(sender.id)}.png",
    )
    if (file.exists()) {
      BitmapFactory.decodeFile(file.absolutePath)?.let { return it }
    }
    return renderFallbackBadge(sender)
  }

  private fun renderFallbackBadge(sender: OpenedPushSender): Bitmap {
    val (bg, fg) = TONE_PALETTES[sender.tone ?: "coral"] ?: TONE_PALETTES["coral"]!!
    val bitmap = Bitmap.createBitmap(AVATAR_SIZE_PX, AVATAR_SIZE_PX, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    clipCircle(canvas, AVATAR_SIZE_PX.toFloat())
    canvas.drawColor(bg)
    val label = sender.emoji?.takeIf { it.isNotEmpty() }
      ?: sender.initial?.takeIf { it.isNotEmpty() }
      ?: sender.name.firstOrNull()?.uppercase()
      ?: "T"
    val isEmoji = !sender.emoji.isNullOrEmpty()
    drawCenteredText(canvas, label, fg, AVATAR_SIZE_PX.toFloat(), isEmoji)
    return bitmap
  }

  private fun renderAvatarBitmap(entry: Map<String, Any?>, strict: Boolean = false): Bitmap? {
    val kind = entry["kind"] as? String ?: "initials"
    val bgColor = parseColorSafe(entry["bgHex"] as? String, Color.parseColor("#fae6e2"))
    val fgColor = parseColorSafe(entry["fgHex"] as? String, Color.parseColor("#c94630"))
    val size = AVATAR_SIZE_PX.toFloat()

    if (kind == "image") {
      val uri = entry["imageUri"] as? String
      if (!uri.isNullOrBlank()) {
        val rawPath = if (uri.startsWith("file://")) Uri.parse(uri).path else uri
        val decoded = if (!rawPath.isNullOrBlank()) decodeDownsampledBitmap(rawPath, AVATAR_SIZE_PX) else null
        if (decoded != null) {
          try {
            val out = Bitmap.createBitmap(AVATAR_SIZE_PX, AVATAR_SIZE_PX, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(out)
            clipCircle(canvas, size)
            val scale = maxOf(size / decoded.width.coerceAtLeast(1), size / decoded.height.coerceAtLeast(1))
            val drawW = decoded.width * scale
            val drawH = decoded.height * scale
            val dst = RectF((size - drawW) / 2f, (size - drawH) / 2f, (size + drawW) / 2f, (size + drawH) / 2f)
            canvas.drawBitmap(decoded, null, dst, Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG))
            return out
          } finally {
            decoded.recycle()
          }
        }
      }
      if (strict) return null
    }

    @Suppress("UNCHECKED_CAST")
    val vectorLayers = entry["layers"] as? List<Map<String, Any?>>
    if (strict && kind == "vector" && vectorLayers.isNullOrEmpty()) {
      return null
    }

    val bitmap = Bitmap.createBitmap(AVATAR_SIZE_PX, AVATAR_SIZE_PX, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    clipCircle(canvas, size)
    canvas.drawColor(bgColor)

    if (kind == "vector" && !vectorLayers.isNullOrEmpty()) {
      val entityKey = (entry["entityKey"] as? String) ?: ""
      val insetScale = if (entityKey.startsWith("flow:")) 1.0f else 0.86f
      drawVectorLayers(canvas, vectorLayers, size, insetScale)
      return bitmap
    }

    val emoji = (entry["emoji"] as? String)?.takeIf { it.isNotEmpty() }
    val initial = (entry["initial"] as? String)?.takeIf { it.isNotEmpty() } ?: "T"
    if (kind == "emoji" && emoji != null) {
      drawCenteredText(canvas, emoji, fgColor, size, true)
    } else {
      drawCenteredText(canvas, initial, fgColor, size, false)
    }
    return bitmap
  }

  private fun decodeDownsampledBitmap(path: String, targetPx: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sampleSize = 1
    while (bounds.outWidth / (sampleSize * 2) >= targetPx && bounds.outHeight / (sampleSize * 2) >= targetPx) {
      sampleSize *= 2
    }
    return BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sampleSize })
  }

  private fun clipCircle(canvas: Canvas, size: Float) {
    val clip = Path()
    clip.addCircle(size / 2f, size / 2f, size / 2f, Path.Direction.CW)
    canvas.clipPath(clip)
  }

  private fun drawCenteredText(canvas: Canvas, text: String, color: Int, size: Float, isEmoji: Boolean) {
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      textAlign = Paint.Align.CENTER
      textSize = size * if (isEmoji) 0.54f else 0.46f
      typeface = if (isEmoji) Typeface.DEFAULT else Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
    }
    val fm = paint.fontMetrics
    val baseline = size / 2f - (fm.ascent + fm.descent) / 2f
    canvas.drawText(text, size / 2f, baseline, paint)
  }

  private fun drawVectorLayers(
    canvas: Canvas,
    layers: List<Map<String, Any?>>,
    size: Float,
    insetScale: Float = 1.0f,
  ) {
    canvas.save()
    val scale = size / 100f
    canvas.scale(scale, scale)
    if (insetScale < 0.999f) {
      canvas.translate(50f, 50f)
      canvas.scale(insetScale, insetScale)
      canvas.translate(-50f, -50f)
    }

    val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
    }

    for (layer in layers) {
      val d = (layer["d"] as? String)?.takeIf { it.isNotEmpty() } ?: continue
      val path = try { PathParser.createPathFromPathData(d) } catch (_: Exception) { null } ?: continue
      canvas.save()

      @Suppress("UNCHECKED_CAST")
      val clipObj = layer["clip"] as? Map<String, Any?>
      val clipD = (clipObj?.get("d") as? String)?.takeIf { it.isNotEmpty() }
      if (clipD != null) {
        val clipPath = try { PathParser.createPathFromPathData(clipD) } catch (_: Exception) { null }
        if (clipPath != null) {
          val clipMatrix = parseMatrix(clipObj["transform"] as? String)
          if (clipMatrix != null) clipPath.transform(clipMatrix)
          canvas.clipPath(clipPath)
        }
      }

      val matrix = parseMatrix(layer["transform"] as? String)
      if (matrix != null) canvas.concat(matrix)

      val opacity = ((layer["opacity"] as? Number)?.toFloat() ?: 1f).coerceIn(0f, 1f)
      val alphaByte = (opacity * 255f).toInt().coerceIn(0, 255)

      val fillStr = layer["fill"] as? String
      if (!fillStr.isNullOrEmpty() && fillStr != "none") {
        val color = parseColorSafe(fillStr, Color.TRANSPARENT)
        if (color != Color.TRANSPARENT) {
          fillPaint.color = color
          fillPaint.alpha = (Color.alpha(color) * alphaByte) / 255
          canvas.drawPath(path, fillPaint)
        }
      }

      val strokeStr = layer["stroke"] as? String
      val strokeWidth = (layer["strokeWidth"] as? Number)?.toFloat() ?: 0f
      if (!strokeStr.isNullOrEmpty() && strokeStr != "none" && strokeWidth > 0f) {
        val color = parseColorSafe(strokeStr, Color.TRANSPARENT)
        if (color != Color.TRANSPARENT) {
          strokePaint.color = color
          strokePaint.alpha = (Color.alpha(color) * alphaByte) / 255
          strokePaint.strokeWidth = strokeWidth
          canvas.drawPath(path, strokePaint)
        }
      }

      canvas.restore()
    }
    canvas.restore()
  }

  private fun parseMatrix(raw: String?): Matrix? {
    if (raw == null || !raw.startsWith("matrix(") || !raw.endsWith(")")) return null
    val parts = raw.substring(7, raw.length - 1).trim().split(Regex("[\\s,]+")).mapNotNull { it.toFloatOrNull() }
    if (parts.size != 6) return null
    val matrix = Matrix()
    matrix.setValues(
      floatArrayOf(
        parts[0], parts[2], parts[4],
        parts[1], parts[3], parts[5],
        0f, 0f, 1f,
      ),
    )
    return matrix
  }

  private fun parseColorSafe(raw: String?, fallback: Int): Int {
    if (raw.isNullOrBlank()) return fallback
    return try {
      Color.parseColor(raw.trim())
    } catch (_: Exception) {
      fallback
    }
  }
}
