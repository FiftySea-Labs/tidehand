package com.fiftysea.tidehand.mobile.liveactivity

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Records manual swipe-dismiss of the Live Activity notification so the same run
 * cycle is never re-posted until a new cycle begins.
 */
class LiveActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val cycleId = intent.getStringExtra(LiveActivityDelivery.EXTRA_CYCLE_ID) ?: return
    if (cycleId.isBlank()) return
    LiveActivityDelivery.markCycleDismissed(context.applicationContext, cycleId)
  }
}
