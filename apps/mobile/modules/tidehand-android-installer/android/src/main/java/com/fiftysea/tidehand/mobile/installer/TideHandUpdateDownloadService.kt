package com.fiftysea.tidehand.mobile.installer

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import java.util.concurrent.atomic.AtomicBoolean

/**
 * DataSync foreground service keeping active Android direct-APK update downloads
 * alive across backgrounding and screen lock on domestic Android ROMs.
 *
 * Immediately stops foreground mode when downloads pause, complete, or fail so
 * Android 15 dataSync execution budgets are strictly respected.
 */
class TideHandUpdateDownloadService : Service() {
  companion object {
    const val ACTION_PROGRESS = "com.fiftysea.tidehand.mobile.action.UPDATE_DL_PROGRESS"
    const val ACTION_STOP = "com.fiftysea.tidehand.mobile.action.UPDATE_DL_STOP"
    const val ACTION_NOTIFICATION_PAUSE = "com.fiftysea.tidehand.mobile.action.UPDATE_DL_USER_PAUSE"
    const val ACTION_NOTIFICATION_CANCEL = "com.fiftysea.tidehand.mobile.action.UPDATE_DL_USER_CANCEL"

    const val EXTRA_TITLE = "update_dl_title"
    const val EXTRA_BODY = "update_dl_body"
    const val EXTRA_PERCENT = "update_dl_percent"
    const val EXTRA_PAUSE_LABEL = "update_dl_pause_label"
    const val EXTRA_CANCEL_LABEL = "update_dl_cancel_label"

    private const val CHANNEL_ID = "tidehand_app_update_download"
    private const val NOTIFICATION_ID = 49202
    val isRunning = AtomicBoolean(false)

    fun startOrUpdate(
      context: Context,
      title: String,
      body: String,
      percent: Int?,
      pauseLabel: String,
      cancelLabel: String,
    ) {
      val intent = Intent(context, TideHandUpdateDownloadService::class.java).apply {
        action = ACTION_PROGRESS
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_BODY, body)
        putExtra(EXTRA_PERCENT, percent ?: -1)
        putExtra(EXTRA_PAUSE_LABEL, pauseLabel)
        putExtra(EXTRA_CANCEL_LABEL, cancelLabel)
      }
      runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !isRunning.get()) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      }
    }

    fun stop(context: Context) {
      if (!isRunning.get()) return
      val intent = Intent(context, TideHandUpdateDownloadService::class.java).apply {
        action = ACTION_STOP
      }
      runCatching { context.startService(intent) }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        teardownForeground()
        return START_NOT_STICKY
      }
      ACTION_NOTIFICATION_PAUSE -> {
        ResumableApkDownloader.requestPause()
        ResumableApkDownloader.onNotificationControl?.invoke("pause")
        teardownForeground()
        return START_NOT_STICKY
      }
      ACTION_NOTIFICATION_CANCEL -> {
        ResumableApkDownloader.requestCancel(deletePartial = false)
        ResumableApkDownloader.onNotificationControl?.invoke("cancel")
        teardownForeground()
        return START_NOT_STICKY
      }
      else -> {
        val title = intent?.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() } ?: "TideHand Update"
        val body = intent?.getStringExtra(EXTRA_BODY)?.takeIf { it.isNotBlank() } ?: "Downloading update…"
        val percent = intent?.getIntExtra(EXTRA_PERCENT, -1) ?: -1
        val pauseLabel = intent?.getStringExtra(EXTRA_PAUSE_LABEL)?.takeIf { it.isNotBlank() } ?: "Pause"
        val cancelLabel = intent?.getStringExtra(EXTRA_CANCEL_LABEL)?.takeIf { it.isNotBlank() } ?: "Cancel"
        ensureChannel()
        val notification = buildNotification(title, body, percent, pauseLabel, cancelLabel)
        val promoted = runCatching {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
          } else {
            startForeground(NOTIFICATION_ID, notification)
          }
        }.isSuccess
        if (promoted) {
          isRunning.set(true)
        } else {
          // Gracefully absorb Android 12–15 ForegroundServiceStartNotAllowedException.
          stopSelf()
        }
        return START_NOT_STICKY
      }
    }
  }

  override fun onDestroy() {
    isRunning.set(false)
    super.onDestroy()
  }

  private fun teardownForeground() {
    isRunning.set(false)
    runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    }
    stopSelf()
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(NotificationManager::class.java) ?: return
    if (nm.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "App Updates",
      NotificationManager.IMPORTANCE_LOW,
    ).apply {
      setShowBadge(false)
      enableLights(false)
      enableVibration(false)
      setSound(null, null)
    }
    nm.createNotificationChannel(channel)
  }

  private fun buildNotification(
    title: String,
    body: String,
    percent: Int,
    pauseLabel: String,
    cancelLabel: String,
  ): Notification {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    val contentIntent = launchIntent?.let {
      PendingIntent.getActivity(
        this,
        49202,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
    val pauseIntent = PendingIntent.getService(
      this,
      49203,
      Intent(this, TideHandUpdateDownloadService::class.java).apply { action = ACTION_NOTIFICATION_PAUSE },
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val cancelIntent = PendingIntent.getService(
      this,
      49204,
      Intent(this, TideHandUpdateDownloadService::class.java).apply { action = ACTION_NOTIFICATION_CANCEL },
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val iconRes = resources.getIdentifier("notification_icon", "drawable", packageName)
      .takeIf { it != 0 } ?: applicationInfo.icon

    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(iconRes)
      .setContentTitle(title)
      .setContentText(body)
      .setOnlyAlertOnce(true)
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .addAction(0, pauseLabel, pauseIntent)
      .addAction(0, cancelLabel, cancelIntent)
    if (percent in 0..100) {
      builder.setProgress(100, percent, false)
    } else {
      builder.setProgress(100, 0, true)
    }
    if (contentIntent != null) {
      builder.setContentIntent(contentIntent)
    }
    return builder.build()
  }
}
