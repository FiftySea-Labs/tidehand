package com.fiftysea.tidehand.mobile.liveactivity

import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicLong

class TideHandLiveActivityModule : Module() {
  private val nextOpSeq = AtomicLong(0L)
  private fun parseState(raw: Map<String, Any?>?): LiveActivityState? {
    if (raw == null) return null
    val cycleId = (raw["cycleId"] as? String)?.trim() ?: ""
    if (cycleId.isEmpty()) return null
    val rawStatus = (raw["status"] as? String) ?: "running"
    val status = when (rawStatus) {
      "running", "attention", "completed", "failed" -> rawStatus
      else -> "running"
    }
    val entityName = ((raw["entityName"] as? String) ?: "TideHand").take(64)
    val phaseLabel = ((raw["phaseLabel"] as? String) ?: "").take(24)
    val detail = ((raw["detail"] as? String) ?: "").take(120)
    val rawProgressMode = (raw["progressMode"] as? String) ?: "indeterminate"
    val progressMode = when (rawProgressMode) {
      "none", "indeterminate", "determinate" -> rawProgressMode
      else -> "indeterminate"
    }
    val runningCount = ((raw["runningCount"] as? Number)?.toInt() ?: 0).coerceAtLeast(0)
    val attentionCount = ((raw["attentionCount"] as? Number)?.toInt() ?: 0).coerceAtLeast(0)
    val stepCompleted = ((raw["stepCompleted"] as? Number)?.toInt() ?: 0).coerceAtLeast(0)
    val stepTotal = ((raw["stepTotal"] as? Number)?.toInt() ?: 0).coerceAtLeast(0)
    val rawDeepLink = (raw["deepLink"] as? String) ?: "tidehand://inbox"
    val deepLink = if (rawDeepLink.startsWith("tidehand://")) rawDeepLink else "tidehand://inbox"
    val startedAtEpochSec = (raw["startedAtEpochSec"] as? Number)?.toDouble() ?: (System.currentTimeMillis() / 1000.0)
    val isStale = (raw["isStale"] as? Boolean) ?: false
    val publicTitle = ((raw["publicTitle"] as? String) ?: "TideHand").take(48)
    val publicBody = ((raw["publicBody"] as? String) ?: "TideHand is running a task").take(96)
    val shortCriticalText = ((raw["shortCriticalText"] as? String) ?: "").take(LiveActivityDelivery.MAX_SHORT_CRITICAL_TEXT_LENGTH)

    return LiveActivityState(
      cycleId = cycleId,
      status = status,
      phaseLabel = phaseLabel,
      entityName = entityName,
      detail = detail,
      progressMode = progressMode,
      runningCount = runningCount,
      attentionCount = attentionCount,
      stepCompleted = stepCompleted,
      stepTotal = stepTotal,
      deepLink = deepLink,
      startedAtEpochSec = startedAtEpochSec,
      isStale = isStale,
      publicTitle = publicTitle,
      publicBody = publicBody,
      shortCriticalText = shortCriticalText,
    )
  }

  override fun definition() = ModuleDefinition {
    Name("TideHandLiveActivity")

    Events("onDismissed")

    OnCreate {
      LiveActivityDelivery.onDismissedCallback = { cycleId ->
        try {
          sendEvent("onDismissed", mapOf("cycleId" to cycleId))
        } catch (_: Throwable) {
          // Ignore event dispatch when JS host is detached.
        }
      }
    }

    OnDestroy {
      LiveActivityDelivery.onDismissedCallback = null
    }

    Function("getSupportInfo") {
      val ctx = appContext.reactContext
      if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
        mapOf(
          "supported" to false,
          "enabled" to false,
          "promotedSupported" to false,
          "promotedEnabled" to false,
        )
      } else {
        mapOf(
          "supported" to true,
          "enabled" to LiveActivityDelivery.areNotificationsEnabled(ctx),
          "promotedSupported" to LiveActivityDelivery.isPromotedSupported(),
          "promotedEnabled" to LiveActivityDelivery.canPostPromoted(ctx),
        )
      }
    }

    Function("hasActiveNotification") {
      val ctx = appContext.reactContext ?: return@Function false
      LiveActivityDelivery.hasActiveNotification(ctx)
    }

    AsyncFunction("startOrUpdate") { payload: Map<String, Any?> ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      val state = parseState(payload) ?: return@AsyncFunction false
      val seq = nextOpSeq.incrementAndGet()
      LiveActivityDelivery.showOrUpdate(ctx, state, seq)
    }

    AsyncFunction("end") { payload: Map<String, Any?>? ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      val immediate = (payload?.get("immediate") as? Boolean) ?: true
      val state = parseState(payload)
      val seq = nextOpSeq.incrementAndGet()
      LiveActivityDelivery.end(ctx, state, immediate, seq)
    }

    AsyncFunction("cacheAvatarImage") { _: String, _: String ->
      null as String?
    }

    Function("openPromotionSettings") {
      val ctx = appContext.currentActivity ?: appContext.reactContext ?: return@Function false
      val pkg = ctx.packageName
      val intent = if (Build.VERSION.SDK_INT >= 36) {
        Intent("android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS").apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      } else {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      return@Function try {
        ctx.startActivity(intent)
        true
      } catch (_: Throwable) {
        try {
          val fallback = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          ctx.startActivity(fallback)
          true
        } catch (_: Throwable) {
          false
        }
      }
    }
  }
}
