package com.fiftysea.tidehand.mobile.liveactivity

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import java.io.File
import java.util.concurrent.atomic.AtomicLong

internal data class LiveActivityState(
  val cycleId: String,
  val status: String,
  val phaseLabel: String = "",
  val entityKind: String = "bot",
  val entityName: String,
  val avatarKind: String = "initials",
  val avatarTone: String = "coral",
  val avatarGlyph: String = "T",
  val avatarFileName: String? = null,
  val detail: String,
  val progressMode: String = "indeterminate",
  val runningCount: Int,
  val attentionCount: Int,
  val stepCompleted: Int,
  val stepTotal: Int,
  val deepLink: String,
  val startedAtEpochSec: Double,
  val isStale: Boolean,
  val publicTitle: String,
  val publicBody: String,
  val shortCriticalText: String,
)

/**
 * Renders TideHand Live Activity notifications on Android with zero GMS dependency:
 * - API 36+ with promoted permission: platform `android.app.Notification.ProgressStyle` +
 *   `android.requestPromotedOngoing` extra + `setShortCriticalText(...)` (compatible with
 *   `androidx.core:core-ktx:1.13.1` and AGP 8.8.2)
 * - API 26–35 (or without promotion permission): ongoing silent `CATEGORY_STATUS` progress notification
 *   with `VISIBILITY_PRIVATE` + generic `publicVersion`
 * - Uses dedicated channel `tidehand_live_activity` and fixed ID `7042`, isolated from push/keepalive channels.
 */
internal object LiveActivityDelivery {
  const val CHANNEL_ID = "tidehand_live_activity"
  const val NOTIFICATION_ID = 7042
  const val MAX_SHORT_CRITICAL_TEXT_LENGTH = 7
  const val RUNNING_TIMEOUT_MS = 3L * 60L * 1000L
  const val ATTENTION_TIMEOUT_MS = 60L * 60L * 1000L
  const val TERMINAL_TIMEOUT_MS = 20L * 1000L
  const val STALE_TIMEOUT_MS = 60L * 1000L
  private const val PREFS_NAME = "tidehand_live_activity_prefs"
  private const val KEY_DISMISSED_CYCLE = "dismissed_cycle_id"
  private const val AVATARS_DIR = "live-activity-avatars"
  private const val MAX_AVATAR_FILE_BYTES = 256L * 1024L
  private const val AVATAR_SIZE_PX = 128
  private val SAFE_AVATAR_FILENAME_RE = Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,43}\\.png$")
  private val AVATAR_TONE_PALETTES: Map<String, Pair<Int, Int>> = mapOf(
    "coral" to (Color.parseColor("#fae6e2") to Color.parseColor("#c94630")),
    "cobalt" to (Color.parseColor("#e5eefb") to Color.parseColor("#2558b8")),
    "sage" to (Color.parseColor("#e4f2ea") to Color.parseColor("#1f7349")),
    "amber" to (Color.parseColor("#f9efdc") to Color.parseColor("#b4690e")),
    "violet" to (Color.parseColor("#eeeafc") to Color.parseColor("#6649c9")),
    "teal" to (Color.parseColor("#e2f2f3") to Color.parseColor("#117582")),
    "rose" to (Color.parseColor("#fae7ef") to Color.parseColor("#ba3668")),
    "ink" to (Color.parseColor("#eceae6") to Color.parseColor("#2c2a28")),
  )
  private const val EXPIRY_REQUEST_CODE = 7043
  private const val DISMISS_REQUEST_CODE = 7044
  private const val CONTENT_REQUEST_CODE = 7045

  const val EXTRA_CYCLE_ID = "cycleId"
  const val EXTRA_EXPIRY_MODE = "expiryMode"
  const val EXTRA_ENTITY_NAME = "entityName"
  const val EXTRA_DEEP_LINK = "deepLink"
  const val EXTRA_META_STATUS = "tidehand_la_status"
  const val EXTRA_META_RUNNING_COUNT = "tidehand_la_running_count"
  const val EXTRA_META_ATTENTION_COUNT = "tidehand_la_attention_count"

  const val EXPIRY_MODE_STALE = "stale"
  const val EXPIRY_MODE_CANCEL = "cancel"

  private val stateLock = Any()
  private val nextOpSeq = AtomicLong(0L)

  @Volatile
  private var lastAppliedSeq: Long = 0L

  @Volatile
  private var activeCycleId: String? = null

  @Volatile
  var onDismissedCallback: ((String) -> Unit)? = null

  fun nextSeq(): Long = nextOpSeq.incrementAndGet()

  fun sanitizeAvatarFileName(raw: String?): String? {
    val trimmed = raw?.trim() ?: return null
    if (trimmed.isEmpty() || trimmed.length > 48 || trimmed.startsWith(".")) return null
    if (!SAFE_AVATAR_FILENAME_RE.matches(trimmed)) return null
    if (File(trimmed).name != trimmed) return null
    return trimmed
  }

  private fun loadLiveActivityAvatarBitmap(context: Context, state: LiveActivityState): Bitmap? {
    if (state.isStale || state.avatarKind == "brand") return null
    if (state.avatarKind == "image") {
      val safeName = sanitizeAvatarFileName(state.avatarFileName)
      if (safeName != null) {
        try {
          val avatarsDir = File(context.filesDir, AVATARS_DIR).canonicalFile
          val file = File(avatarsDir, safeName).canonicalFile
          val allowedPrefix = avatarsDir.path.trimEnd(File.separatorChar) + File.separator
          if (file.path.startsWith(allowedPrefix) && file.isFile && file.length() in 1L..MAX_AVATAR_FILE_BYTES) {
            val decoded = decodeDownsampledAvatar(file.path, AVATAR_SIZE_PX)
            if (decoded != null) return decoded
          }
        } catch (_: Throwable) {
          // Fall through to lightweight circular badge fallback.
        }
      }
    }
    return renderFallbackAvatarBadge(state)
  }

  private fun decodeDownsampledAvatar(path: String, targetPx: Int): Bitmap? {
    return try {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(path, bounds)
      if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
      var sampleSize = 1
      while (bounds.outWidth / (sampleSize * 2) >= targetPx && bounds.outHeight / (sampleSize * 2) >= targetPx) {
        sampleSize *= 2
      }
      BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sampleSize })
    } catch (_: Throwable) {
      null
    }
  }

  private fun renderFallbackAvatarBadge(state: LiveActivityState): Bitmap? {
    return try {
      val (bg, fg) = AVATAR_TONE_PALETTES[state.avatarTone] ?: AVATAR_TONE_PALETTES["coral"]!!
      val bitmap = Bitmap.createBitmap(AVATAR_SIZE_PX, AVATAR_SIZE_PX, Bitmap.Config.ARGB_8888)
      val canvas = Canvas(bitmap)
      val size = AVATAR_SIZE_PX.toFloat()
      val clip = Path()
      clip.addCircle(size / 2f, size / 2f, size / 2f, Path.Direction.CW)
      canvas.clipPath(clip)
      canvas.drawColor(bg)
      val isEmoji = state.avatarKind == "emoji" && state.avatarGlyph.isNotBlank()
      val label = state.avatarGlyph.takeIf { it.isNotBlank() }
        ?: state.entityName.firstOrNull()?.uppercase()
        ?: "T"
      val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = fg
        textAlign = Paint.Align.CENTER
        textSize = size * if (isEmoji) 0.54f else 0.46f
        typeface = if (isEmoji) Typeface.DEFAULT else Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      }
      val fm = paint.fontMetrics
      val baseline = size / 2f - (fm.ascent + fm.descent) / 2f
      canvas.drawText(label, size / 2f, baseline, paint)
      bitmap
    } catch (_: Throwable) {
      null
    }
  }

  fun isPromotedSupported(): Boolean = Build.VERSION.SDK_INT >= 36

  fun canPostPromoted(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < 36) return false
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
    return try {
      manager.canPostPromotedNotifications()
    } catch (_: Throwable) {
      false
    }
  }

  fun areNotificationsEnabled(context: Context): Boolean {
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
    return manager.areNotificationsEnabled()
  }

  fun hasActiveNotification(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
    return try {
      manager.activeNotifications.any { it.id == NOTIFICATION_ID && it.tag == null }
    } catch (_: Throwable) {
      false
    }
  }

  internal fun resolveTimeoutMs(state: LiveActivityState): Long = when {
    state.isStale -> STALE_TIMEOUT_MS
    state.status == "attention" -> ATTENTION_TIMEOUT_MS
    state.status == "completed" || state.status == "failed" -> TERMINAL_TIMEOUT_MS
    else -> RUNNING_TIMEOUT_MS
  }

  fun getDismissedCycleId(context: Context): String? {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    return prefs.getString(KEY_DISMISSED_CYCLE, null)
  }

  fun markCycleDismissed(context: Context, cycleId: String) {
    val callback: ((String) -> Unit)?
    synchronized(stateLock) {
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().putString(KEY_DISMISSED_CYCLE, cycleId).apply()
      if (activeCycleId == cycleId) {
        activeCycleId = null
      }
      cancelExpiryAlarm(context)
      callback = onDismissedCallback
    }
    callback?.invoke(cycleId)
  }

  fun clearDismissedCycleIfDifferent(context: Context, nextCycleId: String) {
    val existing = getDismissedCycleId(context)
    if (existing != null && existing != nextCycleId) {
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().remove(KEY_DISMISSED_CYCLE).apply()
    }
  }

  fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "Live Activity Progress",
      NotificationManager.IMPORTANCE_DEFAULT,
    ).apply {
      description = "Shows active BOT and Flow progress on the lock screen and status bar."
      setSound(null, null)
      enableVibration(false)
      setShowBadge(false)
      lockscreenVisibility = Notification.VISIBILITY_PRIVATE
    }
    manager.createNotificationChannel(channel)
  }

  fun showOrUpdate(context: Context, state: LiveActivityState, seq: Long = 0L): Boolean {
    synchronized(stateLock) {
      if (seq > 0L && seq < lastAppliedSeq) return true
      if (seq > 0L) lastAppliedSeq = seq
      if (!areNotificationsEnabled(context)) return false
      if (getDismissedCycleId(context) == state.cycleId) return false

      val isTerminal = state.status == "completed" || state.status == "failed"
      if (isTerminal && activeCycleId == null && !hasActiveNotification(context)) {
        return false
      }

      clearDismissedCycleIfDifferent(context, state.cycleId)
      ensureChannel(context)

      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
      val timeoutMs = resolveTimeoutMs(state)
      val notification = buildNotification(context, state, timeoutMs)
      manager.notify(NOTIFICATION_ID, notification)

      if (isTerminal) {
        activeCycleId = null
        scheduleExpiryAlarm(context, TERMINAL_TIMEOUT_MS, state, EXPIRY_MODE_CANCEL)
      } else {
        activeCycleId = state.cycleId
        // Cancel any leftover AlarmManager timer; system_server enforces `setTimeoutAfter` directly
        // so OEM-deferred broadcasts can never resurrect an expired notification as "Stale".
        cancelExpiryAlarm(context)
      }
      return true
    }
  }

  fun end(context: Context, state: LiveActivityState?, immediate: Boolean, seq: Long = 0L): Boolean {
    synchronized(stateLock) {
      if (seq > 0L && seq < lastAppliedSeq) return true
      if (seq > 0L) lastAppliedSeq = seq
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
      val hadActive = activeCycleId != null
      activeCycleId = null
      if (immediate || state == null) {
        cancelExpiryAlarm(context)
        manager.cancel(NOTIFICATION_ID)
        return true
      }
      if (getDismissedCycleId(context) == state.cycleId) {
        cancelExpiryAlarm(context)
        manager.cancel(NOTIFICATION_ID)
        return true
      }
      // Never resurrect a terminal "Completed"/"Failed" banner if the notification already timed out,
      // was cancelled by FCM, or was never shown in the shade.
      val currentlyShown = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        hasActiveNotification(context)
      } else {
        hadActive
      }
      if (!areNotificationsEnabled(context) || !currentlyShown) {
        cancelExpiryAlarm(context)
        manager.cancel(NOTIFICATION_ID)
        return true
      }
      ensureChannel(context)
      val terminalNotification = buildNotification(context, state, TERMINAL_TIMEOUT_MS)
      manager.notify(NOTIFICATION_ID, terminalNotification)
      scheduleExpiryAlarm(context, TERMINAL_TIMEOUT_MS, state, EXPIRY_MODE_CANCEL)
      return true
    }
  }

  fun markStale(context: Context, cycleId: String, entityName: String, deepLink: String) {
    synchronized(stateLock) {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      if (getDismissedCycleId(context) == cycleId) {
        activeCycleId = null
        manager.cancel(NOTIFICATION_ID)
        return
      }
      // Never resurrect a notification that already timed out, was cancelled, or belongs to a newer cycle.
      if (activeCycleId != cycleId || !hasActiveNotification(context)) {
        return
      }
      val staleState = LiveActivityState(
        cycleId = cycleId,
        status = "running",
        phaseLabel = "Stale",
        entityName = entityName.ifBlank { "TideHand" },
        detail = "Status may be out of date",
        progressMode = "none",
        runningCount = 0,
        attentionCount = 0,
        stepCompleted = 0,
        stepTotal = 0,
        deepLink = deepLink.ifBlank { "tidehand://inbox" },
        startedAtEpochSec = 0.0,
        isStale = true,
        publicTitle = "TideHand",
        publicBody = "Task status may be out of date",
        shortCriticalText = "Stale",
      )
      ensureChannel(context)
      manager.notify(NOTIFICATION_ID, buildNotification(context, staleState, STALE_TIMEOUT_MS))
      scheduleExpiryAlarm(context, STALE_TIMEOUT_MS, staleState, EXPIRY_MODE_CANCEL)
    }
  }

  fun cancel(context: Context, seq: Long = 0L, expectedCycleId: String? = null) {
    synchronized(stateLock) {
      if (seq > 0L && seq < lastAppliedSeq) return
      if (expectedCycleId != null && activeCycleId != null && activeCycleId != expectedCycleId) {
        return
      }
      if (seq > 0L) lastAppliedSeq = seq
      activeCycleId = null
      cancelExpiryAlarm(context)
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      manager.cancel(NOTIFICATION_ID)
    }
  }

  private fun buildNotification(context: Context, state: LiveActivityState, timeoutMs: Long): Notification {
    val safeDeepLink = if (state.deepLink.startsWith("tidehand://")) state.deepLink else "tidehand://inbox"
    val contentIntent = Intent(Intent.ACTION_VIEW, Uri.parse(safeDeepLink)).apply {
      setPackage(context.packageName)
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val contentPendingIntent = PendingIntent.getActivity(
      context,
      CONTENT_REQUEST_CODE,
      contentIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val dismissIntent = Intent(context, LiveActivityDismissReceiver::class.java).apply {
      putExtra(EXTRA_CYCLE_ID, state.cycleId)
    }
    val dismissPendingIntent = PendingIntent.getBroadcast(
      context,
      DISMISS_REQUEST_CODE,
      dismissIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val smallIconRes = context.resources
      .getIdentifier("notification_icon", "drawable", context.packageName)
      .takeIf { it != 0 } ?: context.applicationInfo.icon

    val publicNotification = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIconRes)
      .setContentTitle(state.publicTitle.ifBlank { "TideHand" })
      .setContentText(state.publicBody.ifBlank { "TideHand is running a task" })
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setSilent(true)
      .build()

    val isOngoing = (state.status == "running" || state.status == "attention") && !state.isStale
    val title = if (state.status == "running" && state.runningCount > 1) {
      "${state.entityName} +${state.runningCount - 1}"
    } else {
      state.entityName
    }

    val hasDeterminateSteps = state.progressMode == "determinate" && state.stepTotal > 0
    val clampedStep = if (hasDeterminateSteps) state.stepCompleted.coerceIn(0, state.stepTotal) else 0
    // Attached ONLY to the private notification builder — never to `publicNotification` (`VISIBILITY_PRIVATE`).
    val avatarBitmap = loadLiveActivityAvatarBitmap(context, state)

    if (Build.VERSION.SDK_INT >= 36 && canPostPromoted(context) && isOngoing) {
      return buildPromotedApi36Notification(
        context = context,
        state = state,
        title = title,
        smallIconRes = smallIconRes,
        avatarBitmap = avatarBitmap,
        publicNotification = publicNotification,
        contentPendingIntent = contentPendingIntent,
        dismissPendingIntent = dismissPendingIntent,
        hasDeterminateSteps = hasDeterminateSteps,
        clampedStep = clampedStep,
        timeoutMs = timeoutMs,
      )
    }

    val metaExtras = Bundle().apply {
      putString(EXTRA_META_STATUS, state.status)
      putInt(EXTRA_META_RUNNING_COUNT, state.runningCount)
      putInt(EXTRA_META_ATTENTION_COUNT, state.attentionCount)
    }

    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIconRes)
      .setContentTitle(title)
      .setContentText(state.detail)
      .setSubText(state.phaseLabel.ifBlank { null })
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setOngoing(isOngoing)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setAutoCancel(!isOngoing)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(publicNotification)
      .setContentIntent(contentPendingIntent)
      .setDeleteIntent(dismissPendingIntent)
      .setTimeoutAfter(timeoutMs)
      .addExtras(metaExtras)

    if (avatarBitmap != null) {
      builder.setLargeIcon(avatarBitmap)
    }

    if (state.startedAtEpochSec > 0 && state.status == "running" && !state.isStale) {
      builder.setWhen((state.startedAtEpochSec * 1000.0).toLong())
      builder.setShowWhen(true)
      builder.setUsesChronometer(true)
    }

    if (isOngoing) {
      if (hasDeterminateSteps) {
        builder.setProgress(state.stepTotal, clampedStep, false)
      } else if (state.status == "running" && state.progressMode == "indeterminate") {
        builder.setProgress(0, 0, true)
      }
    }

    return builder.build()
  }

  @RequiresApi(36)
  private fun buildPromotedApi36Notification(
    context: Context,
    state: LiveActivityState,
    title: String,
    smallIconRes: Int,
    avatarBitmap: Bitmap?,
    publicNotification: Notification,
    contentPendingIntent: PendingIntent,
    dismissPendingIntent: PendingIntent,
    hasDeterminateSteps: Boolean,
    clampedStep: Int,
    timeoutMs: Long,
  ): Notification {
    val chip = state.shortCriticalText.ifBlank {
      when {
        state.status == "attention" -> "Review"
        hasDeterminateSteps -> "$clampedStep/${state.stepTotal}"
        else -> "Active"
      }
    }.take(MAX_SHORT_CRITICAL_TEXT_LENGTH)

    val extras = Bundle().apply {
      putBoolean("android.requestPromotedOngoing", true)
      putString(EXTRA_META_STATUS, state.status)
      putInt(EXTRA_META_RUNNING_COUNT, state.runningCount)
      putInt(EXTRA_META_ATTENTION_COUNT, state.attentionCount)
    }

    val builder = Notification.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIconRes)
      .setContentTitle(title)
      .setContentText(state.detail)
      .setSubText(state.phaseLabel.ifBlank { null })
      .setCategory(Notification.CATEGORY_STATUS)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setAutoCancel(false)
      .setVisibility(Notification.VISIBILITY_PRIVATE)
      .setPublicVersion(publicNotification)
      .setContentIntent(contentPendingIntent)
      .setDeleteIntent(dismissPendingIntent)
      .setShortCriticalText(chip)
      .setTimeoutAfter(timeoutMs)
      .addExtras(extras)

    if (avatarBitmap != null) {
      builder.setLargeIcon(avatarBitmap)
    }

    if (state.startedAtEpochSec > 0 && state.status == "running" && !state.isStale) {
      builder.setWhen((state.startedAtEpochSec * 1000.0).toLong())
      builder.setShowWhen(true)
      builder.setUsesChronometer(true)
    }

    // Omit empty 0% progress bar on attention items or explicit `progressMode == "none"`.
    if (hasDeterminateSteps) {
      val percent = ((clampedStep.toDouble() / state.stepTotal.toDouble()) * 100.0).toInt().coerceIn(0, 100)
      builder.setStyle(Notification.ProgressStyle().setProgress(percent))
    } else if (state.status == "running" && state.progressMode == "indeterminate") {
      builder.setStyle(Notification.ProgressStyle().setProgressIndeterminate(true))
    }

    return builder.build()
  }

  private fun scheduleExpiryAlarm(
    context: Context,
    delayMs: Long,
    state: LiveActivityState,
    mode: String,
  ) {
    val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
    val intent = Intent(context, LiveActivityExpiryReceiver::class.java).apply {
      putExtra(EXTRA_CYCLE_ID, state.cycleId)
      putExtra(EXTRA_EXPIRY_MODE, mode)
      putExtra(EXTRA_ENTITY_NAME, state.entityName)
      putExtra(EXTRA_DEEP_LINK, state.deepLink)
    }
    val pi = PendingIntent.getBroadcast(
      context,
      EXPIRY_REQUEST_CODE,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val triggerAt = SystemClock.elapsedRealtime() + delayMs
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME, triggerAt, pi)
      } else {
        alarmManager.set(AlarmManager.ELAPSED_REALTIME, triggerAt, pi)
      }
    } catch (_: Throwable) {
      // Best-effort expiry guard.
    }
  }

  private fun cancelExpiryAlarm(context: Context) {
    val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
    val intent = Intent(context, LiveActivityExpiryReceiver::class.java)
    val pi = PendingIntent.getBroadcast(
      context,
      EXPIRY_REQUEST_CODE,
      intent,
      PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
    ) ?: return
    alarmManager.cancel(pi)
    pi.cancel()
  }
}
