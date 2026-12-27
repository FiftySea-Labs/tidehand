package com.fiftysea.tidehand.mobile.selectabletext

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.text.Selection
import android.text.Spannable
import android.util.TypedValue
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.core.widget.NestedScrollView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference

class TideHandSelectableTextModule : Module() {
  private data class AttachedBinding(
    val view: WeakReference<TextView>,
    val previous: ActionMode.Callback?,
    val callback: ActionMode.Callback,
  )

  private val bindings = mutableMapOf<String, AttachedBinding>()

  override fun definition() = ModuleDefinition {
    Name("TideHandSelectableText")
    Events("onAttachedMenuAction")

    View(TideHandSelectableDocumentView::class) {
      Prop("segments") { view: TideHandSelectableDocumentView, segments: List<Map<String, Any?>>? ->
        view.updateSegments(segments)
      }

      Prop("themePalette") { view: TideHandSelectableDocumentView, palette: Map<String, Any?>? ->
        view.updateThemePalette(palette)
      }

      Prop("baseFontSize") { view: TideHandSelectableDocumentView, size: Double? ->
        view.updateBaseFontSize((size ?: 15.0).toFloat())
      }

      Prop("bottomInset") { view: TideHandSelectableDocumentView, inset: Double? ->
        view.updateBottomInset((inset ?: 28.0).toFloat())
      }

      Prop("menuActions") { view: TideHandSelectableDocumentView, actions: List<Map<String, Any?>>? ->
        view.updateMenuActions(actions)
      }

      Prop("command") { view: TideHandSelectableDocumentView, command: Map<String, Any?>? ->
        view.handleCommand(command)
      }

      Events("onSelectionChange", "onMenuAction", "onLinkPress")
    }

    AsyncFunction("attachSelectionMenu") { tag: Int, registration: String, actionsRaw: List<Map<String, Any?>> ->
      val view = appContext.findView<View>(tag) as? TextView ?: return@AsyncFunction
      detach(registration)
      bindings.filterValues { it.view.get() === view }.keys.toList().forEach { detach(it) }

      val actions = parseMenuActions(actionsRaw).take(2)
      if (actions.isEmpty()) return@AsyncFunction

      val previous = view.customSelectionActionModeCallback
      val itemIds = actions.map { View.generateViewId() to it }

      val callback = object : ActionMode.Callback2() {
        private fun ensureItems(menu: Menu) {
          itemIds.forEachIndexed { idx, (itemId, spec) ->
            if (menu.findItem(itemId) == null) {
              menu.add(Menu.NONE, itemId, idx, spec.title)
                .setShowAsAction(MenuItem.SHOW_AS_ACTION_IF_ROOM)
            }
          }
        }

        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
          if (previous?.onCreateActionMode(mode, menu) == false) return false
          ensureItems(menu)
          return true
        }

        override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
          val changed = previous?.onPrepareActionMode(mode, menu) ?: false
          ensureItems(menu)
          return changed
        }

        override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
          val text = view.text ?: ""
          val start = minOf(view.selectionStart, view.selectionEnd).coerceIn(0, text.length)
          val end = maxOf(view.selectionStart, view.selectionEnd).coerceIn(start, text.length)
          if (item.itemId == android.R.id.copy) {
            if (end > start) {
              val clean = sanitizeSelectableText(text.subSequence(start, end))
              val cm = view.context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
              cm?.setPrimaryClip(ClipData.newPlainText("TideHand", clean))
            }
            mode.finish()
            if (text is Spannable) {
              Selection.removeSelection(text)
            }
            return true
          }
          val matched = itemIds.firstOrNull { it.first == item.itemId }?.second
            ?: return previous?.onActionItemClicked(mode, item) ?: false
          if (bindings[registration]?.callback === this && end > start) {
            val selected = sanitizeSelectableText(text.subSequence(start, end))
            if (selected.isNotBlank()) {
              sendEvent(
                "onAttachedMenuAction",
                mapOf(
                  "registration" to registration,
                  "actionId" to matched.id,
                  "selectedText" to selected,
                  "start" to start,
                  "end" to end,
                ),
              )
            }
          }
          mode.finish()
          if (text is Spannable) {
            Selection.removeSelection(text)
          }
          return true
        }

        override fun onDestroyActionMode(mode: ActionMode) {
          previous?.onDestroyActionMode(mode)
        }

        override fun onGetContentRect(mode: ActionMode, targetView: View, outRect: Rect) {
          if (previous is ActionMode.Callback2) {
            previous.onGetContentRect(mode, targetView, outRect)
          } else {
            super.onGetContentRect(mode, targetView, outRect)
          }
        }
      }

      bindings[registration] = AttachedBinding(WeakReference(view), previous, callback)
      view.customSelectionActionModeCallback = callback
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("detachSelectionMenu") { registration: String ->
      detach(registration)
    }.runOnQueue(Queues.MAIN)

    OnDestroy {
      Handler(Looper.getMainLooper()).post {
        bindings.values.toList().forEach { restore(it) }
        bindings.clear()
      }
    }
  }

  private fun restore(binding: AttachedBinding) {
    val view = binding.view.get() ?: return
    if (view.customSelectionActionModeCallback === binding.callback) {
      view.customSelectionActionModeCallback = binding.previous
    }
  }

  private fun detach(registration: String) {
    bindings.remove(registration)?.let { restore(it) }
  }
}

class TideHandSelectableDocumentView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  // Enable native Android measure/layout propagation so async segment & padding updates
  // inside Fabric trigger real NestedScrollView / TextView re-layout.
  override val shouldUseAndroidLayout: Boolean = true

  private val onSelectionChange by EventDispatcher()
  private val onMenuAction by EventDispatcher()
  private val onLinkPress by EventDispatcher()

  private val scrollView = NestedScrollView(context)
  private val textView = TideHandSelectableTextView(context)

  private var segments: List<SelectableSegmentInput> = emptyList()
  private var paletteMap: Map<String, Any?>? = null
  private var palette = SelectableThemePalette.fromMap(null)
  private var baseFontSizeDp: Float = 15f
  private var bottomInsetDp: Float = 28f
  private var lastContentHash: Int = 0
  private var lastCommandSeq: Int = 0

  init {
    scrollView.isFillViewport = true
    scrollView.isVerticalScrollBarEnabled = true
    textView.layoutParams = ViewGroup.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      ViewGroup.LayoutParams.WRAP_CONTENT,
    )
    textView.setLineSpacing(dpToPx(6f).toFloat(), 1f)
    applyPadding()
    scrollView.addView(textView)
    addView(scrollView)

    textView.onSelectionChangedCallback = { start, end, selectedText, hasSelection ->
      onSelectionChange(
        mapOf(
          "start" to start,
          "end" to end,
          "selectedText" to selectedText,
          "hasSelection" to hasSelection,
        ),
      )
    }
    textView.onMenuActionCallback = { actionId, selectedText, start, end ->
      onMenuAction(
        mapOf(
          "actionId" to actionId,
          "selectedText" to selectedText,
          "start" to start,
          "end" to end,
        ),
      )
    }
  }

  private fun dpToPx(dp: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, dp, resources.displayMetrics).toInt()

  private fun applyPadding() {
    val h = dpToPx(18f)
    val top = dpToPx(16f)
    val bottom = dpToPx(bottomInsetDp.coerceAtLeast(16f))
    textView.setPadding(h, top, h, bottom)
    requestLayout()
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val w = MeasureSpec.getSize(widthMeasureSpec)
    val h = MeasureSpec.getSize(heightMeasureSpec)
    setMeasuredDimension(w, h)
    scrollView.measure(
      MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY),
    )
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    val w = (right - left).coerceAtLeast(0)
    val h = (bottom - top).coerceAtLeast(0)
    scrollView.layout(0, 0, w, h)
  }

  fun updateSegments(raw: List<Map<String, Any?>>?) {
    segments = parseSelectableSegments(raw)
    applyTextIfNeeded()
  }

  fun updateThemePalette(raw: Map<String, Any?>?) {
    paletteMap = raw
    palette = SelectableThemePalette.fromMap(raw)
    textView.highlightColor = colorWithAlpha(palette.selectionTint, 0.28f)
    applyTextIfNeeded()
  }

  fun updateBaseFontSize(size: Float) {
    baseFontSizeDp = size.coerceIn(11f, 32f)
    applyTextIfNeeded()
  }

  fun updateBottomInset(inset: Float) {
    bottomInsetDp = inset.coerceAtLeast(16f)
    applyPadding()
  }

  fun updateMenuActions(raw: List<Map<String, Any?>>?) {
    textView.setMenuActions(parseMenuActions(raw))
  }

  fun handleCommand(raw: Map<String, Any?>?) {
    if (raw == null) return
    val seq = (raw["seq"] as? Number)?.toInt() ?: return
    if (seq <= lastCommandSeq) return
    val kind = raw["kind"] as? String ?: return
    lastCommandSeq = seq
    when (kind) {
      "clear" -> textView.clearTextSelection()
      "select_all" -> textView.selectAllText()
    }
  }

  private fun applyTextIfNeeded() {
    var hash = segments.hashCode()
    hash = 31 * hash + (paletteMap?.hashCode() ?: 0)
    hash = 31 * hash + (baseFontSizeDp * 10f).toInt()
    if (hash == lastContentHash && textView.text.isNotEmpty()) {
      return
    }
    lastContentHash = hash
    val built = buildSelectableSpannable(
      context = context,
      segments = segments,
      palette = palette,
      baseFontSizeDp = baseFontSizeDp,
      onLinkPress = { url -> onLinkPress(mapOf("url" to url)) },
    )
    textView.setText(built, TextView.BufferType.SPANNABLE)
    requestLayout()
  }
}
