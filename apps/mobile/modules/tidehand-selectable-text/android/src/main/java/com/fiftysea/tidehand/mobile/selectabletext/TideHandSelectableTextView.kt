package com.fiftysea.tidehand.mobile.selectabletext

import android.content.Context
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.Layout
import android.text.Selection
import android.text.Spannable
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import androidx.appcompat.widget.AppCompatTextView

class TideHandSelectableTextView(context: Context) : AppCompatTextView(context) {
  var onSelectionChangedCallback: ((start: Int, end: Int, selectedText: String, hasSelection: Boolean) -> Unit)? = null
  var onMenuActionCallback: ((actionId: String, selectedText: String, start: Int, end: Int) -> Unit)? = null

  private val mainHandler = Handler(Looper.getMainLooper())
  private var pendingSelectionRunnable: Runnable? = null
  private var lastStart = 0
  private var lastEnd = 0
  private var lastHasSelection = false
  private var menuActions: List<SelectableMenuActionInput> = emptyList()
  private val menuItemIdToActionId = HashMap<Int, String>()

  init {
    setTextIsSelectable(true)
    includeFontPadding = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      breakStrategy = Layout.BREAK_STRATEGY_SIMPLE
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
      showSoftInputOnFocus = false
    }
    installActionModeCallback()
  }

  fun setMenuActions(actions: List<SelectableMenuActionInput>) {
    menuActions = actions
  }

  fun clearTextSelection() {
    val current = text
    if (current is Spannable) {
      Selection.removeSelection(current)
    }
    emitSelectionNow(0, 0)
  }

  fun selectAllText() {
    val current = text
    if (current is Spannable && current.isNotEmpty()) {
      requestFocus()
      Selection.setSelection(current, 0, current.length)
      emitSelectionNow(0, current.length)
    }
  }

  override fun onSelectionChanged(selStart: Int, selEnd: Int) {
    super.onSelectionChanged(selStart, selEnd)
    val start = minOf(selStart, selEnd).coerceAtLeast(0)
    val end = maxOf(selStart, selEnd).coerceAtLeast(start)
    pendingSelectionRunnable?.let { mainHandler.removeCallbacks(it) }
    val runnable = Runnable { emitSelectionNow(start, end) }
    pendingSelectionRunnable = runnable
    mainHandler.postDelayed(runnable, 32L)
  }

  override fun onDetachedFromWindow() {
    pendingSelectionRunnable?.let { mainHandler.removeCallbacks(it) }
    pendingSelectionRunnable = null
    super.onDetachedFromWindow()
  }

  private fun emitSelectionNow(rawStart: Int, rawEnd: Int) {
    val current = text ?: ""
    val start = rawStart.coerceIn(0, current.length)
    val end = rawEnd.coerceIn(start, current.length)
    val selected = if (end > start) sanitizeSelectableText(current.subSequence(start, end)) else ""
    val hasSelection = selected.isNotBlank()
    if (hasSelection == lastHasSelection && start == lastStart && end == lastEnd) {
      return
    }
    lastStart = start
    lastEnd = end
    lastHasSelection = hasSelection
    onSelectionChangedCallback?.invoke(start, end, selected, hasSelection)
  }

  private fun installActionModeCallback() {
    customSelectionActionModeCallback = object : ActionMode.Callback2() {
      private fun populateMenu(menu: Menu) {
        menuItemIdToActionId.clear()
        // Cap custom Android ActionMode items to keep OEM floating menus clean while the
        // bottom SelectionActionDock always exposes the complete action set.
        val visibleActions = menuActions.take(2)
        visibleActions.forEachIndexed { idx, spec ->
          val itemId = View.generateViewId()
          menuItemIdToActionId[itemId] = spec.id
          menu.add(Menu.NONE, itemId, idx, spec.title)
            .setShowAsAction(MenuItem.SHOW_AS_ACTION_IF_ROOM)
        }
      }

      override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
        populateMenu(menu)
        return true
      }

      override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
        return false
      }

      override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
        val actionId = menuItemIdToActionId[item.itemId] ?: return false
        val current = text ?: ""
        val start = minOf(selectionStart, selectionEnd).coerceIn(0, current.length)
        val end = maxOf(selectionStart, selectionEnd).coerceIn(start, current.length)
        if (end > start) {
          val selected = sanitizeSelectableText(current.subSequence(start, end))
          if (selected.isNotBlank()) {
            onMenuActionCallback?.invoke(actionId, selected, start, end)
          }
        }
        mode.finish()
        clearTextSelection()
        return true
      }

      override fun onDestroyActionMode(mode: ActionMode) {
        menuItemIdToActionId.clear()
      }

      override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
        super.onGetContentRect(mode, view, outRect)
      }
    }
  }
}
