package com.fiftysea.tidehand.mobile.quickcapture

import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class TideHandQuickCaptureModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TideHandQuickCapture")

    AsyncFunction("syncWidgetSnapshot") { json: String ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      if (json.toByteArray(Charsets.UTF_8).size > MAX_SNAPSHOT_BYTES) {
        return@AsyncFunction false
      }
      try {
        // Validate JSON object shape before storing.
        JSONObject(json)
      } catch (_: Throwable) {
        return@AsyncFunction false
      }
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().putString(SNAPSHOT_KEY, json).apply()
      TideHandQuickCaptureWidgetProvider.updateAllWidgets(context)
      true
    }

    AsyncFunction("clearWidgetSnapshot") {
      val context = appContext.reactContext ?: return@AsyncFunction false
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().remove(SNAPSHOT_KEY).apply()
      TideHandQuickCaptureWidgetProvider.updateAllWidgets(context)
      true
    }
  }

  companion object {
    const val PREFS_NAME = "tidehand_quick_capture_widget"
    const val SNAPSHOT_KEY = "snapshot_json"
    private const val MAX_SNAPSHOT_BYTES = 4096
  }
}
