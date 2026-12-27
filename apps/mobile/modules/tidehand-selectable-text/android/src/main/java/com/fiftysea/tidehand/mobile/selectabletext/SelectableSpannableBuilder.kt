package com.fiftysea.tidehand.mobile.selectabletext

import android.content.Context
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.style.AbsoluteSizeSpan
import android.text.style.BackgroundColorSpan
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.text.style.LineHeightSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TabStopSpan
import android.text.style.TypefaceSpan
import android.text.style.UnderlineSpan
import android.util.TypedValue
import android.view.View

data class SelectableSegmentInput(
  val text: String,
  val style: String,
  val indentDp: Float,
  val hangingIndentDp: Float,
  val paragraphSpacingBeforeDp: Float,
  val linkUrl: String?,
)

data class SelectableMenuActionInput(
  val id: String,
  val title: String,
)

data class SelectableThemePalette(
  val text: Int,
  val textStrong: Int,
  val textSecondary: Int,
  val muted: Int,
  val accent: Int,
  val codeText: Int,
  val codeBg: Int,
  val quoteBorder: Int,
  val selectionTint: Int,
) {
  companion object {
    fun fromMap(map: Map<String, Any?>?): SelectableThemePalette {
      val baseText = parseColor(map?.get("text") as? String) ?: Color.parseColor("#1C1B1A")
      return SelectableThemePalette(
        text = baseText,
        textStrong = parseColor(map?.get("textStrong") as? String) ?: baseText,
        textSecondary = parseColor(map?.get("textSecondary") as? String) ?: Color.parseColor("#5C5852"),
        muted = parseColor(map?.get("muted") as? String) ?: Color.parseColor("#8A857E"),
        accent = parseColor(map?.get("accent") as? String) ?: Color.parseColor("#C94630"),
        codeText = parseColor(map?.get("codeText") as? String) ?: Color.parseColor("#1C1B1A"),
        codeBg = parseColor(map?.get("codeBg") as? String) ?: Color.parseColor("#F0EDE8"),
        quoteBorder = parseColor(map?.get("quoteBorder") as? String) ?: Color.parseColor("#D6D2CA"),
        selectionTint = parseColor(map?.get("selectionTint") as? String) ?: Color.parseColor("#C94630"),
      )
    }
  }
}

private class ParagraphTopSpacingSpan(
  private val extraTopPx: Int,
  private val targetLineStart: Int,
) : LineHeightSpan {
  override fun chooseHeight(
    text: CharSequence,
    start: Int,
    end: Int,
    spanstartv: Int,
    lineHeight: Int,
    fm: Paint.FontMetricsInt,
  ) {
    if (start == targetLineStart && extraTopPx > 0) {
      fm.ascent -= extraTopPx
      fm.top -= extraTopPx
    }
  }
}

private val LIST_MARKER_TAB_REGEX = Regex("(^|\\n)([•◦]|\\d+\\.|\\[[ x]\\])\\t")

fun sanitizeSelectableText(raw: CharSequence?): String {
  if (raw == null || raw.isEmpty()) return ""
  val normalized = raw.toString()
    .replace("\u202F\u2060", "")
    .replace("\u2060\u202F", "")
    .replace("\uFFFC", "")
    .replace("\u200B", "")
    .replace("\u2060", "")
    .replace("\r\n", "\n")
    .replace("\r", "\n")
  return if (normalized.contains('\t')) {
    LIST_MARKER_TAB_REGEX.replace(normalized, "$1$2 ")
  } else {
    normalized
  }
}

fun parseSelectableSegments(rawList: List<Map<String, Any?>>?): List<SelectableSegmentInput> {
  if (rawList.isNullOrEmpty()) return emptyList()
  val out = ArrayList<SelectableSegmentInput>(rawList.size)
  for (item in rawList) {
    val text = item["text"] as? String ?: continue
    if (text.isEmpty()) continue
    val style = (item["style"] as? String) ?: "body"
    val indent = (item["indent"] as? Number)?.toFloat()?.coerceAtLeast(0f) ?: 0f
    val hangingIndent = (item["hangingIndent"] as? Number)?.toFloat()?.coerceAtLeast(0f) ?: 0f
    val spacing = (item["paragraphSpacingBefore"] as? Number)?.toFloat()?.coerceAtLeast(0f) ?: 0f
    val linkUrl = item["linkUrl"] as? String
    out.add(SelectableSegmentInput(text, style, indent, hangingIndent, spacing, linkUrl))
  }
  return out
}

fun parseMenuActions(rawList: List<Map<String, Any?>>?): List<SelectableMenuActionInput> {
  if (rawList.isNullOrEmpty()) return emptyList()
  val out = ArrayList<SelectableMenuActionInput>(rawList.size)
  for (item in rawList) {
    val id = item["id"] as? String ?: continue
    val title = item["title"] as? String ?: continue
    if (id.isEmpty() || title.isEmpty()) continue
    out.add(SelectableMenuActionInput(id, title))
  }
  return out
}

fun parseColor(raw: String?): Int? {
  val trimmed = raw?.trim() ?: return null
  if (trimmed.isEmpty()) return null
  if (trimmed.startsWith("#")) {
    return try {
      val hex = trimmed.substring(1)
      when (hex.length) {
        3 -> {
          val r = hex[0].toString().repeat(2)
          val g = hex[1].toString().repeat(2)
          val b = hex[2].toString().repeat(2)
          Color.parseColor("#$r$g$b")
        }
        6 -> Color.parseColor(trimmed)
        8 -> {
          // CSS #RRGGBBAA -> Android #AARRGGBB
          val rrggbb = hex.substring(0, 6)
          val aa = hex.substring(6, 8)
          Color.parseColor("#$aa$rrggbb")
        }
        else -> null
      }
    } catch (_: Throwable) {
      null
    }
  }
  if (trimmed.startsWith("rgba(") || trimmed.startsWith("rgb(")) {
    val open = trimmed.indexOf('(')
    val close = trimmed.lastIndexOf(')')
    if (open < 0 || close <= open) return null
    val parts = trimmed.substring(open + 1, close).split(',').map { it.trim() }
    if (parts.size < 3) return null
    val r = parts[0].toFloatOrNull()?.toInt()?.coerceIn(0, 255) ?: return null
    val g = parts[1].toFloatOrNull()?.toInt()?.coerceIn(0, 255) ?: return null
    val b = parts[2].toFloatOrNull()?.toInt()?.coerceIn(0, 255) ?: return null
    val a = if (parts.size >= 4) {
      ((parts[3].toFloatOrNull() ?: 1f).coerceIn(0f, 1f) * 255f).toInt()
    } else {
      255
    }
    return Color.argb(a, r, g, b)
  }
  return null
}

fun colorWithAlpha(color: Int, alphaFraction: Float): Int {
  val alpha = (alphaFraction.coerceIn(0f, 1f) * 255f).toInt()
  return Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color))
}

private data class SegmentRangeMeta(
  val start: Int,
  val end: Int,
  val indentDp: Float,
  val hangingIndentDp: Float,
  val markerVisualWidthPx: Int,
  val spacingBeforeDp: Float,
)

fun buildSelectableSpannable(
  context: Context,
  segments: List<SelectableSegmentInput>,
  palette: SelectableThemePalette,
  baseFontSizeDp: Float,
  onLinkPress: ((String) -> Unit)? = null,
): SpannableStringBuilder {
  val dm = context.resources.displayMetrics
  val clampedFontScale = context.resources.configuration.fontScale.coerceIn(0.85f, 1.35f)
  val clampedBase = baseFontSizeDp.coerceIn(11f, 32f)
  val baseFontRatio = (clampedBase / 15f).coerceAtLeast(1f)
  val builder = SpannableStringBuilder()
  val rangeMetas = ArrayList<SegmentRangeMeta>(segments.size)
  val markerMeasurePaint = TextPaint().apply {
    isAntiAlias = true
    typeface = Typeface.DEFAULT
  }

  fun dpToPx(dp: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, dp, dm).toInt()

  fun scaledTextPx(dp: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, dp * clampedFontScale, dm).toInt()

  for (seg in segments) {
    val start = builder.length
    builder.append(seg.text)
    val end = builder.length
    if (end <= start) continue

    var sizeDp = clampedBase
    var fgColor = palette.text
    var bgColor: Int? = null
    var styleFlag = Typeface.NORMAL
    var monospace = false
    var strike = false
    var underline = false

    when (seg.style) {
      "heading1" -> {
        sizeDp = clampedBase + 6f
        fgColor = palette.textStrong
        styleFlag = Typeface.BOLD
      }
      "heading2" -> {
        sizeDp = clampedBase + 4f
        fgColor = palette.textStrong
        styleFlag = Typeface.BOLD
      }
      "heading3" -> {
        sizeDp = clampedBase + 2f
        fgColor = palette.textStrong
        styleFlag = Typeface.BOLD
      }
      "heading4" -> {
        sizeDp = clampedBase
        fgColor = palette.textStrong
        styleFlag = Typeface.BOLD
      }
      "heading5" -> {
        sizeDp = (clampedBase - 1f).coerceAtLeast(12f)
        fgColor = palette.textSecondary
        styleFlag = Typeface.BOLD
      }
      "heading6" -> {
        sizeDp = (clampedBase - 2f).coerceAtLeast(12f)
        fgColor = palette.textSecondary
        styleFlag = Typeface.BOLD
      }
      "bold" -> {
        fgColor = palette.textStrong
        styleFlag = Typeface.BOLD
      }
      "italic" -> styleFlag = Typeface.ITALIC
      "bold_italic" -> {
        fgColor = palette.textStrong
        styleFlag = Typeface.BOLD_ITALIC
      }
      "strike" -> {
        fgColor = palette.muted
        strike = true
      }
      "inline_code" -> {
        sizeDp = kotlin.math.round(clampedBase * 0.84f).coerceAtLeast(12f)
        fgColor = palette.codeText
        bgColor = palette.codeBg
        monospace = true
      }
      "code_block" -> {
        sizeDp = (clampedBase - 2f).coerceAtLeast(12f)
        fgColor = palette.codeText
        bgColor = palette.codeBg
        monospace = true
      }
      "quote" -> {
        fgColor = palette.textSecondary
      }
      "link" -> {
        fgColor = palette.text
        underline = true
      }
      "mention" -> {
        fgColor = palette.accent
        styleFlag = Typeface.BOLD
      }
      "list_marker" -> {
        sizeDp = (clampedBase - 1f).coerceAtLeast(12f)
        fgColor = palette.textSecondary
      }
      "muted_body" -> {
        fgColor = palette.muted
      }
      "muted" -> {
        sizeDp = (clampedBase - 2f).coerceAtLeast(11.5f)
        fgColor = palette.muted
      }
    }

    if (seg.indentDp > 0f || seg.hangingIndentDp > 0f || seg.paragraphSpacingBeforeDp > 0f) {
      val markerWidthPx =
        if (seg.style == "list_marker") {
          val visibleMarker = seg.text.trimEnd('\t')
          if (visibleMarker.isNotEmpty()) {
            markerMeasurePaint.textSize = scaledTextPx(sizeDp).toFloat()
            kotlin.math.ceil(markerMeasurePaint.measureText(visibleMarker).toDouble()).toInt()
          } else {
            0
          }
        } else {
          0
        }
      rangeMetas.add(
        SegmentRangeMeta(start, end, seg.indentDp, seg.hangingIndentDp, markerWidthPx, seg.paragraphSpacingBeforeDp),
      )
    }

    builder.setSpan(AbsoluteSizeSpan(scaledTextPx(sizeDp), false), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    builder.setSpan(ForegroundColorSpan(fgColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    if (styleFlag != Typeface.NORMAL) {
      builder.setSpan(StyleSpan(styleFlag), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    if (monospace) {
      builder.setSpan(TypefaceSpan("monospace"), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    if (bgColor != null) {
      builder.setSpan(BackgroundColorSpan(bgColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    if (strike) {
      builder.setSpan(StrikethroughSpan(), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    if (underline) {
      builder.setSpan(UnderlineSpan(), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    if (!seg.linkUrl.isNullOrEmpty() && onLinkPress != null) {
      val url = seg.linkUrl
      builder.setSpan(
        object : ClickableSpan() {
          override fun onClick(widget: View) {
            onLinkPress(url)
          }

          override fun updateDrawState(ds: TextPaint) {
            ds.color = palette.text
            ds.isUnderlineText = true
          }
        },
        start,
        end,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
      )
    }
  }

  // Apply exactly ONE LeadingMarginSpan and ONE ParagraphTopSpacingSpan per '\n'-delimited
  // paragraph so Android's Layout.getParagraphLeadingMargin never sums multiple inline spans.
  if (rangeMetas.isNotEmpty() && builder.isNotEmpty()) {
    val fullLen = builder.length
    var paraStart = 0
    while (paraStart < fullLen) {
      val newlineIdx = builder.indexOf('\n', paraStart)
      val paraEnd = if (newlineIdx >= 0) newlineIdx + 1 else fullLen
      var maxIndentDp = 0f
      var maxHangingIndentDp = 0f
      var maxMarkerWidthPx = 0
      var maxSpacingDp = 0f
      for (meta in rangeMetas) {
        if (meta.end <= paraStart || meta.start >= paraEnd) continue
        if (meta.indentDp > maxIndentDp) maxIndentDp = meta.indentDp
        if (meta.hangingIndentDp > maxHangingIndentDp) maxHangingIndentDp = meta.hangingIndentDp
        if (meta.markerVisualWidthPx > maxMarkerWidthPx) maxMarkerWidthPx = meta.markerVisualWidthPx
        if (meta.start in paraStart until paraEnd && meta.spacingBeforeDp > maxSpacingDp) {
          maxSpacingDp = meta.spacingBeforeDp
        }
      }
      val firstIndentPx = dpToPx(maxIndentDp * clampedFontScale)
      val baseHangingIndentPx = dpToPx(maxHangingIndentDp * baseFontRatio * clampedFontScale)
      val hangingIndentPx =
        if (maxHangingIndentDp > 0f && maxMarkerWidthPx > 0) {
          maxOf(baseHangingIndentPx, maxMarkerWidthPx + dpToPx(6f * clampedFontScale))
        } else {
          baseHangingIndentPx
        }
      val restIndentPx = firstIndentPx + hangingIndentPx
      if (firstIndentPx > 0 || restIndentPx > 0) {
        builder.setSpan(
          LeadingMarginSpan.Standard(firstIndentPx, restIndentPx),
          paraStart,
          paraEnd,
          Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
        )
      }
      if (hangingIndentPx > 0) {
        // Android's TabStopSpan offset is relative to LeadingMarginSpan's first-line margin.
        builder.setSpan(
          TabStopSpan.Standard(hangingIndentPx),
          paraStart,
          paraEnd,
          Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
        )
      }
      if (maxSpacingDp > 0f && paraStart > 0) {
        val spacingPx = dpToPx(maxSpacingDp * clampedFontScale)
        builder.setSpan(
          ParagraphTopSpacingSpan(spacingPx, paraStart),
          paraStart,
          paraEnd,
          Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
        )
      }
      paraStart = paraEnd
    }
  }

  return builder
}
