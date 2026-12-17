package com.fiftysea.tidehand.mobile.liveactivity

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Transitions stale notifications or cancels terminal Live Activity notifications
 * via AlarmManager so killed or disconnected sessions never leave zombie notices.
 */
class LiveActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val appCtx = context.applicationContext
    val mode = intent.getStringExtra(LiveActivityDelivery.EXTRA_EXPIRY_MODE)
    val cycleId = intent.getStringExtra(LiveActivityDelivery.EXTRA_CYCLE_ID) ?: ""
    if (mode == LiveActivityDelivery.EXPIRY_MODE_STALE && cycleId.isNotBlank()) {
      val entityName = intent.getStringExtra(LiveActivityDelivery.EXTRA_ENTITY_NAME) ?: "TideHand"
      val deepLink = intent.getStringExtra(LiveActivityDelivery.EXTRA_DEEP_LINK) ?: "tidehand://inbox"
      LiveActivityDelivery.markStale(appCtx, cycleId, entityName, deepLink)
      return
    }
    LiveActivityDelivery.cancel(appCtx, expectedCycleId = cycleId.ifBlank { null })
  }
}
