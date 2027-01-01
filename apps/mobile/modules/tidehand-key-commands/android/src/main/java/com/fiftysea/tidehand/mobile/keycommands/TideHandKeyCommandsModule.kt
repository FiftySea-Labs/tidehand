package com.fiftysea.tidehand.mobile.keycommands

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.view.ActionMode
import android.view.KeyEvent
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.SearchEvent
import android.view.View
import android.view.Window
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.widget.EditText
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

      Prop("scope") { view: TideHandKeyCommandHostView, scope: String? ->
        view.setScope(scope ?: "root")
      }

      Events("onKeyCommand")
    }
  }
}

internal fun resolveHardwareKeyCommand(event: KeyEvent, modalOnly: Boolean): String? {
  if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0) {
    return null
  }
  val hasPrimaryModifier = event.isCtrlPressed || event.isMetaPressed
  if (!modalOnly) {
    if (event.isAltPressed && !hasPrimaryModifier && !event.isShiftPressed) {
      return when (event.keyCode) {
        KeyEvent.KEYCODE_DPAD_UP -> "prevTurn"
        KeyEvent.KEYCODE_DPAD_DOWN -> "nextTurn"
        else -> null
      }
    }
    if (hasPrimaryModifier && event.isShiftPressed && !event.isAltPressed && event.keyCode == KeyEvent.KEYCODE_O) {
      return "toggleOutline"
    }
    if (hasPrimaryModifier && event.isShiftPressed && !event.isAltPressed && event.keyCode == KeyEvent.KEYCODE_I) {
      return "tabInbox"
    }
    if (hasPrimaryModifier && event.isShiftPressed && !event.isAltPressed && event.keyCode == KeyEvent.KEYCODE_E) {
      return "formatInlineCode"
    }
    if (hasPrimaryModifier && event.isShiftPressed && !event.isAltPressed && event.keyCode == KeyEvent.KEYCODE_L) {
      return "quoteInChat"
    }
  }
  if (event.isShiftPressed || event.isAltPressed) {
    return null
  }
  if (!hasPrimaryModifier && event.keyCode == KeyEvent.KEYCODE_ESCAPE) {
    return "escape"
  }
  if (modalOnly || !hasPrimaryModifier) {
    return null
  }
  return when (event.keyCode) {
    KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "send"
    KeyEvent.KEYCODE_K -> "search"
    KeyEvent.KEYCODE_BACKSLASH -> "toggleSidebar"
    KeyEvent.KEYCODE_N -> "newSession"
    KeyEvent.KEYCODE_1 -> "tabBots"
    KeyEvent.KEYCODE_2 -> "tabFlows"
    KeyEvent.KEYCODE_3 -> "tabProjects"
    KeyEvent.KEYCODE_4 -> "tabSettings"
    KeyEvent.KEYCODE_S -> "saveDoc"
    KeyEvent.KEYCODE_E -> "toggleEditMode"
    KeyEvent.KEYCODE_W -> "closeDocTab"
    KeyEvent.KEYCODE_LEFT_BRACKET -> "historyBack"
    KeyEvent.KEYCODE_RIGHT_BRACKET -> "historyForward"
    KeyEvent.KEYCODE_F -> "findInDoc"
    KeyEvent.KEYCODE_B -> "formatBold"
    KeyEvent.KEYCODE_I -> "formatItalic"
    KeyEvent.KEYCODE_J -> "aiInlineEdit"
    else -> null
  }
}

private class KeyCommandWindowCallback(
  val wrapped: Window.Callback,
  private val onDispatchKeyEvent: (KeyEvent) -> Boolean,
) : Window.Callback {
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (onDispatchKeyEvent(event)) return true
    return wrapped.dispatchKeyEvent(event)
  }

  override fun dispatchKeyShortcutEvent(event: KeyEvent): Boolean = wrapped.dispatchKeyShortcutEvent(event)
  override fun dispatchTouchEvent(event: MotionEvent): Boolean = wrapped.dispatchTouchEvent(event)
  override fun dispatchTrackballEvent(event: MotionEvent): Boolean = wrapped.dispatchTrackballEvent(event)
  override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean = wrapped.dispatchGenericMotionEvent(event)
  override fun dispatchPopulateAccessibilityEvent(event: AccessibilityEvent): Boolean =
    wrapped.dispatchPopulateAccessibilityEvent(event)
  override fun onCreatePanelView(featureId: Int): View? = wrapped.onCreatePanelView(featureId)
  override fun onCreatePanelMenu(featureId: Int, menu: Menu): Boolean = wrapped.onCreatePanelMenu(featureId, menu)
  override fun onPreparePanel(featureId: Int, view: View?, menu: Menu): Boolean =
    wrapped.onPreparePanel(featureId, view, menu)
  override fun onMenuOpened(featureId: Int, menu: Menu): Boolean = wrapped.onMenuOpened(featureId, menu)
  override fun onMenuItemSelected(featureId: Int, item: MenuItem): Boolean =
    wrapped.onMenuItemSelected(featureId, item)
  override fun onWindowAttributesChanged(attrs: WindowManager.LayoutParams) =
    wrapped.onWindowAttributesChanged(attrs)
  override fun onContentChanged() = wrapped.onContentChanged()
  override fun onWindowFocusChanged(hasFocus: Boolean) = wrapped.onWindowFocusChanged(hasFocus)
  override fun onAttachedToWindow() = wrapped.onAttachedToWindow()
  override fun onDetachedFromWindow() = wrapped.onDetachedFromWindow()
  override fun onPanelClosed(featureId: Int, menu: Menu) = wrapped.onPanelClosed(featureId, menu)
  override fun onSearchRequested(): Boolean = wrapped.onSearchRequested()
  override fun onSearchRequested(searchEvent: SearchEvent): Boolean = wrapped.onSearchRequested(searchEvent)
  override fun onWindowStartingActionMode(callback: ActionMode.Callback): ActionMode? =
    wrapped.onWindowStartingActionMode(callback)
  override fun onWindowStartingActionMode(callback: ActionMode.Callback, type: Int): ActionMode? =
    wrapped.onWindowStartingActionMode(callback, type)
  override fun onActionModeStarted(mode: ActionMode) = wrapped.onActionModeStarted(mode)
  override fun onActionModeFinished(mode: ActionMode) = wrapped.onActionModeFinished(mode)
}

class TideHandKeyCommandHostView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private val onKeyCommand by EventDispatcher()
  private var scope: String = "root"
  private var attachedWindow: Window? = null
  private var installedCallback: KeyCommandWindowCallback? = null

  fun setScope(nextScope: String) {
    val normalized = if (nextScope == "modal") "modal" else "root"
    if (scope == normalized) return
    detachWindowCallback()
    scope = normalized
    if (isAttachedToWindow) {
      attachForCurrentScope()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attachForCurrentScope()
  }

  override fun onDetachedFromWindow() {
    detachWindowCallback()
    super.onDetachedFromWindow()
  }

  private fun attachForCurrentScope() {
    if (scope == "modal") {
      // Modal views live inside React Native's separate Dialog window. Making the host
      // focusable lets Escape reach dispatchKeyEvent even when no EditText is focused.
      isFocusable = true
      isFocusableInTouchMode = false
      post {
        if (isAttachedToWindow && findFocus() == null) {
          requestFocus()
        }
      }
      return
    }

    isFocusable = false
    val activity = appContext.currentActivity ?: findActivity(context) ?: return
    val win = activity.window ?: return
    val current = win.callback ?: return
    if (current === installedCallback) return
    val wrapper = KeyCommandWindowCallback(current) { event ->
      handleWindowKeyEvent(event)
    }
    attachedWindow = win
    installedCallback = wrapper
    win.callback = wrapper
  }

  private fun detachWindowCallback() {
    val win = attachedWindow
    val wrapper = installedCallback
    if (win != null && wrapper != null && win.callback === wrapper) {
      win.callback = wrapper.wrapped
    }
    attachedWindow = null
    installedCallback = null
  }

  private fun handleWindowKeyEvent(event: KeyEvent): Boolean {
    val command = resolveHardwareKeyCommand(event, modalOnly = false) ?: return false
    if ((command == "prevTurn" || command == "nextTurn") && attachedWindow?.currentFocus is EditText) {
      return false
    }
    onKeyCommand(mapOf("command" to command))
    return command != "escape"
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (scope == "modal") {
      val command = resolveHardwareKeyCommand(event, modalOnly = true)
      if (command != null) {
        onKeyCommand(mapOf("command" to command))
        return true
      }
    }
    return super.dispatchKeyEvent(event)
  }

  private fun findActivity(ctx: Context?): Activity? {
    var current = ctx
    while (current is ContextWrapper) {
      if (current is Activity) return current
      current = current.baseContext
    }
    return null
  }
}
