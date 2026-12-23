package com.fiftysea.tidehand.mobile.quickcapture

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

/**
 * Editorial Home Screen Quick-Capture widget for Android.
 *
 * Security & privacy guarantees:
 * - Reads strictly non-sensitive metadata (`defaultProjectId`, `defaultProjectName`,
 *   `appLockEnabled`, `todayCaptured`, `capturedDate`) from private SharedPreferences — never note text.
 * - Hides the project name whenever `appLockEnabled == true`.
 * - Assigns a distinct `requestCode` + `FLAG_IMMUTABLE` per action button so PendingIntents
 *   never collide or overwrite each other across modes.
 */
class TideHandQuickCaptureWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    for (widgetId in appWidgetIds) {
      updateSingleWidget(context, appWidgetManager, widgetId)
    }
  }

  private data class WidgetSnapshot(
    val defaultProjectId: String?,
    val defaultProjectName: String?,
    val appLockEnabled: Boolean,
    val todayCaptured: Boolean,
    val capturedDate: String?,
  )

  companion object {
    private const val REQUEST_CODE_ROOT = 4100
    private const val REQUEST_CODE_DAILY = 4101
    private const val REQUEST_CODE_VOICE = 4102
    private const val REQUEST_CODE_SCAN = 4103
    private const val REQUEST_CODE_NOTE = 4104

    fun updateAllWidgets(context: Context) {
      val manager = AppWidgetManager.getInstance(context)
      val component = ComponentName(context, TideHandQuickCaptureWidgetProvider::class.java)
      val widgetIds = manager.getAppWidgetIds(component)
      if (widgetIds.isEmpty()) return
      for (widgetId in widgetIds) {
        updateSingleWidget(context, manager, widgetId)
      }
    }

    private fun localTodayYyyyMmDd(): String {
      val cal = Calendar.getInstance()
      val year = cal.get(Calendar.YEAR)
      val month = cal.get(Calendar.MONTH) + 1
      val day = cal.get(Calendar.DAY_OF_MONTH)
      return String.format(Locale.US, "%04d-%02d-%02d", year, month, day)
    }

    private fun loadSnapshot(context: Context): WidgetSnapshot {
      val prefs = context.getSharedPreferences(TideHandQuickCaptureModule.PREFS_NAME, Context.MODE_PRIVATE)
      val raw = prefs.getString(TideHandQuickCaptureModule.SNAPSHOT_KEY, null)
      if (raw.isNullOrBlank()) {
        return WidgetSnapshot(null, null, false, false, null)
      }
      return try {
        val obj = JSONObject(raw)
        val projectId = obj.optString("defaultProjectId", "").trim().take(64).ifEmpty { null }
        val projectName = obj.optString("defaultProjectName", "").trim().take(48).ifEmpty { null }
        val appLockEnabled = obj.optBoolean("appLockEnabled", false)
        val todayCaptured = obj.optBoolean("todayCaptured", false)
        val rawCapturedDate = if (obj.isNull("capturedDate")) "" else obj.optString("capturedDate", "")
        val capturedDate = rawCapturedDate.trim().take(10).ifEmpty { null }
        WidgetSnapshot(projectId, projectName, appLockEnabled, todayCaptured, capturedDate)
      } catch (_: Throwable) {
        WidgetSnapshot(null, null, false, false, null)
      }
    }

    private fun buildDeepLinkPendingIntent(
      context: Context,
      requestCode: Int,
      mode: String,
      projectId: String?,
    ): PendingIntent {
      val uriBuilder = Uri.Builder()
        .scheme("tidehand")
        .authority("quick-capture")
        .appendQueryParameter("mode", mode)
      if (!projectId.isNullOrBlank()) {
        uriBuilder.appendQueryParameter("projectId", projectId)
      }
      val intent = Intent(Intent.ACTION_VIEW, uriBuilder.build()).apply {
        `package` = context.packageName
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      return PendingIntent.getActivity(context, requestCode, intent, flags)
    }

    private fun updateSingleWidget(context: Context, appWidgetManager: AppWidgetManager, widgetId: Int) {
      val snapshot = loadSnapshot(context)
      val views = RemoteViews(context.packageName, R.layout.tidehand_quick_capture_widget)

      val title = if (snapshot.appLockEnabled || snapshot.defaultProjectName.isNullOrBlank()) {
        context.getString(R.string.tidehand_widget_title_generic)
      } else {
        snapshot.defaultProjectName
      }
      val isCapturedToday = snapshot.todayCaptured && snapshot.capturedDate == localTodayYyyyMmDd()
      val status = if (isCapturedToday) {
        context.getString(R.string.tidehand_widget_status_captured)
      } else {
        context.getString(R.string.tidehand_widget_status_ready)
      }
      val linkProjectId = if (snapshot.appLockEnabled) null else snapshot.defaultProjectId

      views.setTextViewText(R.id.widget_title, title)
      views.setTextViewText(R.id.widget_status, status)

      views.setOnClickPendingIntent(
        R.id.widget_root,
        buildDeepLinkPendingIntent(context, REQUEST_CODE_ROOT, "daily", linkProjectId),
      )
      views.setOnClickPendingIntent(
        R.id.btn_daily,
        buildDeepLinkPendingIntent(context, REQUEST_CODE_DAILY, "daily", linkProjectId),
      )
      views.setOnClickPendingIntent(
        R.id.btn_voice,
        buildDeepLinkPendingIntent(context, REQUEST_CODE_VOICE, "voice", linkProjectId),
      )
      views.setOnClickPendingIntent(
        R.id.btn_scan,
        buildDeepLinkPendingIntent(context, REQUEST_CODE_SCAN, "scan", linkProjectId),
      )
      views.setOnClickPendingIntent(
        R.id.btn_note,
        buildDeepLinkPendingIntent(context, REQUEST_CODE_NOTE, "note", linkProjectId),
      )

      appWidgetManager.updateAppWidget(widgetId, views)
    }
  }
}
