package com.fiftysea.tidehand.mobile.keycommands

import android.content.Context
import android.view.KeyEvent
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class TideHandKeyCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TideHandKeyCommands")

    View(TideHandKeyCommandHostView::class) {
      Prop("language") { _: TideHandKeyCommandHostView, _: String? ->
        // Language prop is consumed on iOS for the iPadOS Command HUD; kept symmetric here.
      }

      Events("onKeyCommand")
    }
  }
}

class TideHandKeyCommandHostView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private val onKeyCommand by EventDispatcher()

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (event.action == KeyEvent.ACTION_DOWN) {
      val command = resolveHardwareCommand(event)
      if (command != null) {
        onKeyCommand(mapOf("command" to command))
        if (command != "escape") {
          return true
        }
      }
    }
    return super.dispatchKeyEvent(event)
  }

  private fun resolveHardwareCommand(event: KeyEvent): String? {
    val hasPrimaryModifier = event.isCtrlPressed || event.isMetaPressed
    if (!hasPrimaryModifier && !event.isAltPressed && event.keyCode == KeyEvent.KEYCODE_ESCAPE) {
      return "escape"
    }
    if (!hasPrimaryModifier || event.isAltPressed) {
      return null
    }
    return when (event.keyCode) {
      KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "send"
      KeyEvent.KEYCODE_K -> "search"
      KeyEvent.KEYCODE_BACKSLASH -> "toggleSidebar"
      KeyEvent.KEYCODE_N -> "newSession"
      KeyEvent.KEYCODE_1 -> "tabBots"
      KeyEvent.KEYCODE_2 -> "tabFlows"
      KeyEvent.KEYCODE_3 -> "tabInbox"
      KeyEvent.KEYCODE_4 -> "tabSettings"
      else -> null
    }
  }
}
