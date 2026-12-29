package com.fiftysea.tidehand.mobile.pushseal

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.Locale

/**
 * Intercepts high-priority sealed FCM data messages, decrypts them locally via
 * Android Keystore backed `pushSealSecret`, applies multi-host subtitle gating,
 * localized channels/fallbacks/actions, and entity avatar large icons while
 * respecting high-risk unlock rules.
 */
class TideHandMessagingService : FirebaseMessagingService() {
  override fun onMessageReceived(message: RemoteMessage) {
    val sealedJson = message.data["sealedPayload"] ?: return
    val prefs = PushSealPreferences.open(applicationContext)
    val storedPrefs = NotificationAvatarStorage.loadPreferences(applicationContext)
    var opened: OpenedSealedPush? = null
    val secretEntries = prefs?.all?.values?.filterIsInstance<String>() ?: emptyList()

    for (b64 in secretEntries) {
      val secret = TideHandPushSealCrypto.decodeBase64Url(b64) ?: continue
      val candidate = TideHandPushSealCrypto.open(secret, sealedJson)
      secret.fill(0)
      if (candidate != null) {
        opened = candidate
        break
      }
    }

    val isChinese = isChineseLocale(storedPrefs?.language)
    val fallbackTitle = storedPrefs?.fallbackTitle ?: if (isChinese) "搭把手" else "TideHand"
    val fallbackBody = storedPrefs?.fallbackBody ?: if (isChinese) "你有一条新通知。" else "You have a new notification."

    val title = opened?.title ?: fallbackTitle
    val body = opened?.body ?: fallbackBody
    val deepLink = opened?.deepLink ?: "tidehand://inbox"
    val isAttention = opened?.kind?.startsWith("attention.") == true
    val channelId = if (isAttention) CHANNEL_ATTENTION else CHANNEL_RUNS

    val pairedHostCount = maxOf(storedPrefs?.pairedHostCount ?: 0, secretEntries.size)
    val resolvedSubtitle = opened?.let { resolveSubtitle(it.subtitle, it.hostName, pairedHostCount) }

    ensureChannels(storedPrefs, isChinese)

    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(deepLink)).apply {
      setPackage(packageName)
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val pendingIntent = PendingIntent.getActivity(
      this,
      (opened?.collapseId ?: deepLink).hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val smallIconRes = resources.getIdentifier("notification_icon", "drawable", packageName)
      .takeIf { it != 0 } ?: applicationInfo.icon

    val builder = NotificationCompat.Builder(this, channelId)
      .setSmallIcon(smallIconRes)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setContentIntent(pendingIntent)
      .setPriority(if (isAttention) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)

    if (!resolvedSubtitle.isNullOrBlank()) {
      builder.setSubText(resolvedSubtitle)
    }

    if (opened != null && opened.sender != null) {
      val avatarBitmap = NotificationAvatarStorage.loadAvatarBitmap(applicationContext, opened.hostId, opened.sender)
      if (avatarBitmap != null) {
        builder.setLargeIcon(avatarBitmap)
      }
    }

    if (opened?.requiresUnlock == true) {
      // AC-M14-4: Hide sensitive details on lock screen for high-risk L1 approvals.
      builder.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
    } else if (opened?.kind == "attention.approval" && !opened.attentionId.isNullOrBlank()) {
      // Attach low-risk L2 quick actions via host-scoped deep link (AC-M14-4 preserves L1 unlock guard).
      val sep = if (deepLink.contains("?")) "&" else "?"
      val allowIntent = Intent(Intent.ACTION_VIEW, Uri.parse("${deepLink}${sep}quickAction=allow_once")).apply {
        setPackage(packageName)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val denyIntent = Intent(Intent.ACTION_VIEW, Uri.parse("${deepLink}${sep}quickAction=deny")).apply {
        setPackage(packageName)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val baseReqCode = (opened.collapseId ?: deepLink).hashCode()
      val allowPi = PendingIntent.getActivity(
        this,
        baseReqCode + 1,
        allowIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
      val denyPi = PendingIntent.getActivity(
        this,
        baseReqCode + 2,
        denyIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
      val allowLabel = opened.quickActions.firstOrNull { it.id == "allow_once" }?.label
        ?: storedPrefs?.allowOnceLabel
        ?: if (isChinese) "仅本次允许" else "Allow once"
      val denyLabel = opened.quickActions.firstOrNull { it.id == "deny" }?.label
        ?: storedPrefs?.declineLabel
        ?: if (isChinese) "拒绝" else "Decline"
      builder.addAction(0, allowLabel, allowPi)
      builder.addAction(0, denyLabel, denyPi)
    }

    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (
      (opened?.kind == "run.completed" || opened?.kind == "run.failed") &&
      shouldCancelLiveActivityForTerminalPush(manager)
    ) {
      // Clear a single-run Live Update progress banner when a terminal run push arrives,
      // while preserving active multi-run progress or pending attention items.
      manager.cancel(LIVE_ACTIVITY_NOTIFICATION_ID)
    }
    val notificationId = (opened?.collapseId ?: message.messageId ?: System.currentTimeMillis().toString()).hashCode()
    manager.notify(notificationId, builder.build())
  }

  private fun isChineseLocale(preferredLanguage: String?): Boolean {
    if (!preferredLanguage.isNullOrBlank()) {
      return preferredLanguage.lowercase(Locale.ROOT).startsWith("zh")
    }
    return Locale.getDefault().language.lowercase(Locale.ROOT).startsWith("zh")
  }

  private fun resolveSubtitle(subtitle: String?, hostName: String, pairedHostCount: Int): String? {
    val cleanSubtitle = subtitle?.trim().orEmpty()
    val cleanHost = hostName.trim()
    if (pairedHostCount > 1 && cleanHost.isNotEmpty()) {
      if (cleanSubtitle.isEmpty()) return cleanHost
      if (cleanSubtitle.contains(cleanHost, ignoreCase = true)) return cleanSubtitle
      return "$cleanSubtitle · $cleanHost"
    }
    return cleanSubtitle.ifEmpty { null }
  }

  private fun shouldCancelLiveActivityForTerminalPush(manager: NotificationManager): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
    val active = try {
      manager.activeNotifications.firstOrNull { it.id == LIVE_ACTIVITY_NOTIFICATION_ID && it.tag == null }
    } catch (_: Throwable) {
      return true
    } ?: return false
    val extras = active.notification?.extras ?: return true
    val status = extras.getString(LIVE_ACTIVITY_EXTRA_STATUS)
    val runningCount = extras.getInt(LIVE_ACTIVITY_EXTRA_RUNNING_COUNT, 0)
    val attentionCount = extras.getInt(LIVE_ACTIVITY_EXTRA_ATTENTION_COUNT, 0)
    if (status == "attention" || attentionCount > 0 || runningCount > 1) {
      return false
    }
    return true
  }

  private fun ensureChannels(storedPrefs: StoredNotificationPrefs?, isChinese: Boolean) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val attentionName = storedPrefs?.attentionChannelName
      ?: if (isChinese) "审批与输入" else "Approvals & Input"
    val runsName = storedPrefs?.runsChannelName
      ?: if (isChinese) "助手与流程动态" else "Flow & BOT Updates"
    val attention = NotificationChannel(
      CHANNEL_ATTENTION,
      attentionName,
      NotificationManager.IMPORTANCE_HIGH,
    )
    val runs = NotificationChannel(
      CHANNEL_RUNS,
      runsName,
      NotificationManager.IMPORTANCE_DEFAULT,
    )
    manager.createNotificationChannel(attention)
    manager.createNotificationChannel(runs)
  }

  companion object {
    const val CHANNEL_ATTENTION = "tidehand_attention"
    const val CHANNEL_RUNS = "tidehand_runs"
    const val LIVE_ACTIVITY_NOTIFICATION_ID = 7042
    const val LIVE_ACTIVITY_EXTRA_STATUS = "tidehand_la_status"
    const val LIVE_ACTIVITY_EXTRA_RUNNING_COUNT = "tidehand_la_running_count"
    const val LIVE_ACTIVITY_EXTRA_ATTENTION_COUNT = "tidehand_la_attention_count"
  }
}
