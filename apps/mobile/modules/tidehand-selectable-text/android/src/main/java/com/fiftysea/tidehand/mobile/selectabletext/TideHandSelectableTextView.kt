package com.fiftysea.tidehand.mobile.selectabletext

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.Layout
import android.text.Selection
import android.text.Spannable
import android.text.Spanned
import android.text.style.ClickableSpan
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import androidx.appcompat.widget.AppCompatTextView
import kotlin.math.abs

class TideHandSelectableTextView(context: Context) : AppCompatTextView(context) {
  var onSelectionChangedCallback: ((start: Int, end: Int, selectedText: String, hasSelection: Boolean) -> Unit)? = null
  var onMenuActionCallback: ((actionId: String, selectedText: String, start: Int, end: Int) -> Unit)? = null

  // Nullable so super(context) virtual calls to onSelectionChanged during TextView.<init>
  // never dereference an uninitialized Handler and crash with NullPointerException.
  private var mainHandler: Handler? = null
  private var pendingSelectionRunnable: Runnable? = null
  private var lastStart = 0
  private var lastEnd = 0
  private var lastHasSelection = false
  private var menuActions: List<SelectableMenuActionInput> = emptyList()
  private var menuActionsVersion = 0
  private var populatedMenuVersion = -1
  private val menuItemIdToActionId = HashMap<Int, String>()

  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var downTimeMs = 0L
  private var isPotentialLinkTap = false

  init {
    mainHandler = Handler(Looper.getMainLooper())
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
    if (actions != menuActions) {
      menuActions = actions
      menuActionsVersion += 1
    }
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

  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        downTimeMs = event.eventTime
        isPotentialLinkTap = !hasSelection()
      }
      MotionEvent.ACTION_MOVE -> {
        if (isPotentialLinkTap && (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop)) {
          isPotentialLinkTap = false
        }
      }
      MotionEvent.ACTION_UP -> {
        if (isPotentialLinkTap && (event.eventTime - downTimeMs) < 300L && !hasSelection()) {
          isPotentialLinkTap = false
          val span = findClickableSpanAt(event.x, event.y)
          if (span != null) {
            span.onClick(this)
            return true
          }
        }
        isPotentialLinkTap = false
      }
      MotionEvent.ACTION_CANCEL -> {
        isPotentialLinkTap = false
      }
    }
    return super.onTouchEvent(event)
  }

  private fun findClickableSpanAt(rawX: Float, rawY: Float): ClickableSpan? {
    val spanned = text as? Spanned ?: return null
    val textLayout = layout ?: return null
    val x = (rawX - totalPaddingLeft + scrollX).toInt()
    val y = (rawY - totalPaddingTop + scrollY).toInt()
    if (y < 0 || y > textLayout.height) return null
    val line = textLayout.getLineForVertical(y)
    if (x < textLayout.getLineLeft(line) || x > textLayout.getLineRight(line)) return null
    val offset = try {
      textLayout.getOffsetForHorizontal(line, x.toFloat())
    } catch (_: Throwable) {
      return null
    }
    val spans = spanned.getSpans(offset, offset, ClickableSpan::class.java)
    return spans.firstOrNull()
  }

  override fun onSelectionChanged(selStart: Int, selEnd: Int) {
    super.onSelectionChanged(selStart, selEnd)
    val handler = mainHandler ?: return
    val start = minOf(selStart, selEnd).coerceAtLeast(0)
    val end = maxOf(selStart, selEnd).coerceAtLeast(start)
    pendingSelectionRunnable?.let { handler.removeCallbacks(it) }
    val runnable = Runnable { emitSelectionNow(start, end) }
    pendingSelectionRunnable = runnable
    handler.postDelayed(runnable, 32L)
  }

  override fun onDetachedFromWindow() {
    val handler = mainHandler
    pendingSelectionRunnable?.let { handler?.removeCallbacks(it) }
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

  override fun onTextContextMenuItem(id: Int): Boolean {
    if (id == android.R.id.copy) {
      val current = text ?: ""
      val start = minOf(selectionStart, selectionEnd).coerceIn(0, current.length)
      val end = maxOf(selectionStart, selectionEnd).coerceIn(start, current.length)
      if (end > start) {
        val clean = sanitizeSelectableText(current.subSequence(start, end))
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText("TideHand", clean))
        clearTextSelection()
        return true
      }
    }
    return super.onTextContextMenuItem(id)
  }

  private fun installActionModeCallback() {
    customSelectionActionModeCallback = object : ActionMode.Callback2() {
      private fun populateMenu(menu: Menu) {
        menuItemIdToActionId.keys.forEach { menu.removeItem(it) }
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
        populatedMenuVersion = menuActionsVersion
      }

      override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
        populateMenu(menu)
        return true
      }

      override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
        if (populatedMenuVersion != menuActionsVersion) {
          populateMenu(menu)
          return true
        }
        return false
      }

      override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
        val current = text ?: ""
        val start = minOf(selectionStart, selectionEnd).coerceIn(0, current.length)
        val end = maxOf(selectionStart, selectionEnd).coerceIn(start, current.length)
        if (item.itemId == android.R.id.copy) {
          if (end > start) {
            val clean = sanitizeSelectableText(current.subSequence(start, end))
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("TideHand", clean))
          }
          mode.finish()
          clearTextSelection()
          return true
        }
        val actionId = menuItemIdToActionId[item.itemId] ?: return false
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
        populatedMenuVersion = -1
      }

      override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
        super.onGetContentRect(mode, view, outRect)
      }
    }
  }
}
