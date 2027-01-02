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
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Low-power silent foreground service maintaining E2EE relay connectivity on
 * domestic non-GMS Android devices where FCM is unavailable.
 *
 * Uses a synchronized `stateLock` guarding `desiredForeground`, `startRequested`,
 * `hasPromotedForeground`, and `activeServiceRef` so rapid start/stop races never
 * trigger Android 12-15 `ForegroundServiceDidNotStartInTimeException` crashes or
 * leave behind zombie foreground notifications.
 */
class TideHandKeepaliveService : Service() {
  companion object {
    const val ACTION_START = "com.fiftysea.tidehand.mobile.action.START_KEEPALIVE"
    const val ACTION_STOP = "com.fiftysea.tidehand.mobile.action.STOP_KEEPALIVE"
    const val EXTRA_TITLE = "keepalive_title"
    const val EXTRA_BODY = "keepalive_body"
    private const val CHANNEL_ID = "tidehand_keepalive"
    private const val NOTIFICATION_ID = 49201

    val isRunning = AtomicBoolean(false)
    private val stateLock = Any()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var desiredForeground = false
    private var startRequested = false
    private var hasPromotedForeground = false
    private var latestTitle = "TideHand"
    private var latestBody = "Encrypted Mac connection active"
    private val activeServiceRef = AtomicReference<TideHandKeepaliveService?>(null)

    fun start(context: Context, title: String, body: String) {
      val resolvedTitle = title.takeIf { it.isNotBlank() } ?: "TideHand"
      val resolvedBody = body.takeIf { it.isNotBlank() } ?: "Encrypted Mac connection active"
      var serviceToUpdate: TideHandKeepaliveService? = null
      var shouldStartService = false

      synchronized(stateLock) {
        desiredForeground = true
        latestTitle = resolvedTitle
        latestBody = resolvedBody
        val runningService = activeServiceRef.get()
        if (runningService != null && hasPromotedForeground && isRunning.get()) {
          serviceToUpdate = runningService
        } else if (!startRequested) {
          startRequested = true
          shouldStartService = true
        }
      }

      if (serviceToUpdate != null) {
        runOnMainThread {
          serviceToUpdate?.updateNotificationInPlace(resolvedTitle, resolvedBody)
        }
        return
      }

      if (!shouldStartService) {
        // Initial startForegroundService intent is already queued; onStartCommand will pick up latestTitle/latestBody.
        return
      }

      val intent = Intent(context, TideHandKeepaliveService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_TITLE, resolvedTitle)
        putExtra(EXTRA_BODY, resolvedBody)
      }
      val started = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      }.isSuccess
      if (!started) {
        synchronized(stateLock) {
          if (!hasPromotedForeground && activeServiceRef.get() == null) {
            startRequested = false
          }
        }
      }
    }

    fun stop(@Suppress("UNUSED_PARAMETER") context: Context) {
      var serviceToStop: TideHandKeepaliveService? = null
      synchronized(stateLock) {
        desiredForeground = false
        val runningService = activeServiceRef.get()
        if (runningService != null && hasPromotedForeground) {
          serviceToStop = runningService
        }
      }
      // Only tear down directly when startForeground() has already been satisfied;
      // if startForegroundService() is still queued in flight, onStartCommand will promote once
      // to satisfy Android 12-15's 5s contract and tear down immediately upon observing !desiredForeground.
      if (serviceToStop != null) {
        runOnMainThread {
          serviceToStop?.teardownIfNotDesired()
        }
      }
    }

    private fun runOnMainThread(block: () -> Unit) {
      if (Looper.myLooper() == Looper.getMainLooper()) {
        block()
      } else {
        mainHandler.post(block)
      }
    }
  }

  private var lastStartId: Int? = null

  override fun onCreate() {
    super.onCreate()
    synchronized(stateLock) {
      activeServiceRef.set(this)
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    synchronized(stateLock) {
      lastStartId = startId
    }
    when (intent?.action) {
      ACTION_STOP -> {
        val mustSatisfyForegroundFirst = synchronized(stateLock) {
          desiredForeground = false
          startRequested && !hasPromotedForeground
        }
        if (mustSatisfyForegroundFirst) {
          promoteToForeground(intent)
        }
        synchronized(stateLock) {
          isRunning.set(false)
          startRequested = false
          hasPromotedForeground = false
          activeServiceRef.compareAndSet(this, null)
        }
        stopForegroundAndSelf(startId)
        return START_NOT_STICKY
      }
      else -> {
        if (!promoteToForeground(intent)) {
          synchronized(stateLock) {
            startRequested = false
            hasPromotedForeground = false
            isRunning.set(false)
            activeServiceRef.compareAndSet(this, null)
          }
          stopSelf(startId)
          return START_NOT_STICKY
        }
        val shouldTeardownNow = synchronized(stateLock) {
          if (!desiredForeground) {
            isRunning.set(false)
            startRequested = false
            hasPromotedForeground = false
            activeServiceRef.compareAndSet(this, null)
            true
          } else {
            activeServiceRef.set(this)
            hasPromotedForeground = true
            isRunning.set(true)
            false
          }
        }
        if (shouldTeardownNow) {
          // stop() was requested while startForegroundService() was queued in flight.
          stopForegroundAndSelf(startId)
          return START_NOT_STICKY
        }
        return START_STICKY
      }
    }
  }

  override fun onDestroy() {
    synchronized(stateLock) {
      val wasActiveInstance = activeServiceRef.compareAndSet(this, null)
      if (wasActiveInstance) {
        isRunning.set(false)
        hasPromotedForeground = false
        if (!desiredForeground) {
          startRequested = false
        }
      }
    }
    super.onDestroy()
  }

  private fun promoteToForeground(intent: Intent?): Boolean {
    val (fallbackTitle, fallbackBody) = synchronized(stateLock) {
      latestTitle to latestBody
    }
    val title = intent?.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() } ?: fallbackTitle
    val body = intent?.getStringExtra(EXTRA_BODY)?.takeIf { it.isNotBlank() } ?: fallbackBody
    return runCatching {
      ensureChannel()
      val notification = buildNotification(title, body)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    }.isSuccess
  }

  private fun updateNotificationInPlace(title: String, body: String) {
    val stillDesired = synchronized(stateLock) {
      desiredForeground && hasPromotedForeground
    }
    if (!stillDesired) return
    runCatching {
      ensureChannel()
      val nm = getSystemService(NotificationManager::class.java) ?: return
      nm.notify(NOTIFICATION_ID, buildNotification(title, body))
    }
  }

  private fun teardownIfNotDesired() {
    val stopStartId: Int? = synchronized(stateLock) {
      if (desiredForeground || !hasPromotedForeground) {
        return
      }
      isRunning.set(false)
      startRequested = false
      hasPromotedForeground = false
      activeServiceRef.compareAndSet(this, null)
      lastStartId
    }
    stopForegroundAndSelf(stopStartId)
  }

  private fun stopForegroundAndSelf(stopStartId: Int? = null) {
    runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    }
    if (stopStartId != null) {
      stopSelf(stopStartId)
    } else {
      stopSelf()
    }
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(NotificationManager::class.java) ?: return
    if (nm.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "TideHand Connection",
      NotificationManager.IMPORTANCE_MIN,
    ).apply {
      setShowBadge(false)
      enableLights(false)
      enableVibration(false)
      setSound(null, null)
    }
    nm.createNotificationChannel(channel)
  }

  private fun buildNotification(title: String, body: String): Notification {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    val contentIntent = launchIntent?.let {
      PendingIntent.getActivity(
        this,
        0,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
    val iconRes = resources.getIdentifier("notification_icon", "drawable", packageName)
      .takeIf { it != 0 } ?: applicationInfo.icon

    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(iconRes)
      .setContentTitle(title)
      .setContentText(body)
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .apply {
        if (contentIntent != null) setContentIntent(contentIntent)
      }
      .build()
  }
}
