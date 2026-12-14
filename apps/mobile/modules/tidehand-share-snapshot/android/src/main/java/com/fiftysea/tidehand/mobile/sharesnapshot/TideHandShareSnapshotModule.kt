package com.fiftysea.tidehand.mobile.sharesnapshot

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Native Android HTML-to-PNG snapshot module for conversation long-image sharing.
 *
 * Loads zero-script offline HTML into a network-locked ephemeral `WebView`, measures
 * `#th-share-stage`, guards against oversized allocations, draws into a scaled `Bitmap`
 * via software Canvas, verifies non-blank output, and encodes PNG base64 off the UI thread.
 */
class TideHandShareSnapshotModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val encodeExecutor = Executors.newSingleThreadExecutor()

  override fun definition() = ModuleDefinition {
    Name("TideHandShareSnapshot")

    AsyncFunction("renderHtmlToPng") { html: String, width: Double, scale: Double, promise: Promise ->
      if (html.isBlank()) {
        promise.reject("ERR_SHARE_EMPTY_HTML", "Share HTML is empty.", null)
        return@AsyncFunction
      }
      val context = appContext.currentActivity ?: appContext.reactContext
      if (context == null) {
        promise.reject("ERR_SHARE_NO_CONTEXT", "Android context unavailable.", null)
        return@AsyncFunction
      }
      val stageWidth = max(320.0, min(720.0, ceil(if (width.isFinite()) width else 390.0))).toInt()
      val reqScale = max(1.0, min(3.0, if (scale.isFinite()) scale else 2.0))

      mainHandler.post {
        renderOnMainThread(html, stageWidth, reqScale, promise)
      }
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun renderOnMainThread(
    html: String,
    logicalWidth: Int,
    requestedScale: Double,
    promise: Promise,
  ) {
    val activity = appContext.currentActivity
    val ctx = activity ?: appContext.reactContext
    if (ctx == null) {
      promise.reject("ERR_SHARE_NO_CONTEXT", "Android context unavailable.", null)
      return
    }

    val settled = AtomicBoolean(false)
    var webView: WebView? = null
    var attachedParent: ViewGroup? = null
    var timeoutRunnable: Runnable? = null

    fun cleanup() {
      timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
      timeoutRunnable = null
      webView?.let { wv ->
        wv.stopLoading()
        attachedParent?.removeView(wv)
        wv.destroy()
      }
      webView = null
      attachedParent = null
    }

    fun fail(code: String, message: String) {
      if (!settled.compareAndSet(false, true)) return
      mainHandler.post {
        cleanup()
        promise.reject(code, message, null)
      }
    }

    fun succeed(base64: String, outW: Int, outH: Int) {
      if (!settled.compareAndSet(false, true)) return
      mainHandler.post {
        cleanup()
        promise.resolve(
          mapOf(
            "base64" to base64,
            "width" to outW,
            "height" to outH,
          ),
        )
      }
    }

    try {
      WebView.enableSlowWholeDocumentDraw()
      val wv = WebView(ctx)
      webView = wv

      wv.setLayerType(View.LAYER_TYPE_SOFTWARE, null)
      wv.alpha = 0.01f
      wv.isClickable = false
      wv.isFocusable = false
      wv.isFocusableInTouchMode = false
      wv.isVerticalScrollBarEnabled = false
      wv.isHorizontalScrollBarEnabled = false

      wv.settings.apply {
        javaScriptEnabled = true
        blockNetworkLoads = true
        allowFileAccess = false
        allowContentAccess = false
        domStorageEnabled = false
        cacheMode = WebSettings.LOAD_NO_CACHE
        useWideViewPort = false
        loadWithOverviewMode = false
      }

      val density = ctx.resources.displayMetrics.density.coerceAtLeast(1f)
      val initialWidthPx = ceil(logicalWidth * density).toInt()
      val initialHeightPx = ceil(760 * density).toInt()

      val decor = activity?.window?.decorView as? ViewGroup
      if (decor != null) {
        attachedParent = decor
        decor.addView(wv, ViewGroup.LayoutParams(initialWidthPx, initialHeightPx))
      } else {
        wv.measure(
          View.MeasureSpec.makeMeasureSpec(initialWidthPx, View.MeasureSpec.EXACTLY),
          View.MeasureSpec.makeMeasureSpec(initialHeightPx, View.MeasureSpec.EXACTLY),
        )
        wv.layout(0, 0, initialWidthPx, initialHeightPx)
      }

      val timeout = Runnable {
        fail("SHARE_EXPORT_TIMEOUT", "Native share snapshot timed out.")
      }
      timeoutRunnable = timeout
      mainHandler.postDelayed(timeout, TIMEOUT_MS)

      wv.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = true

        override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
          val url = request?.url?.toString() ?: ""
          if (url == LOCAL_BASE_URL || url == "about:blank" || url.startsWith("data:")) {
            return super.shouldInterceptRequest(view, request)
          }
          return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }

        override fun onPageFinished(view: WebView?, url: String?) {
          if (settled.get() || view == null) return
          mainHandler.postDelayed({
            if (settled.get()) return@postDelayed
            view.evaluateJavascript(MEASURE_JS) { rawJson ->
              if (settled.get()) return@evaluateJavascript
              handleMeasuredStage(view, rawJson, logicalWidth, requestedScale, density, ::succeed, ::fail)
            }
          }, 120L)
        }
      }

      wv.loadDataWithBaseURL(LOCAL_BASE_URL, html, "text/html", "UTF-8", null)
    } catch (e: Exception) {
      fail("ERR_SHARE_INIT_FAILED", e.message ?: "Failed to initialize WebView.")
    }
  }

  private fun handleMeasuredStage(
    wv: WebView,
    rawJson: String?,
    logicalWidth: Int,
    requestedScale: Double,
    density: Float,
    succeed: (String, Int, Int) -> Unit,
    fail: (String, String) -> Unit,
  ) {
    try {
      val jsonStr = decodeEvaluateJavascriptResult(rawJson)
      val obj = JSONObject(jsonStr)
      if (obj.has("error")) {
        fail(obj.optString("error", "ERR_SHARE_MEASURE_FAILED"), "Stage element missing.")
        return
      }
      val stageW = max(320.0, min(720.0, ceil(obj.optDouble("width", logicalWidth.toDouble()))))
      val stageH = max(120.0, ceil(obj.optDouble("height", 120.0)))
      val bgHex = obj.optString("background", "#ffffff")
      val sourcePixels = stageW * stageH
      if (sourcePixels > MAX_SOURCE_PIXELS) {
        fail("SHARE_CONTENT_TOO_LARGE", "Selected messages exceed maximum export size.")
        return
      }

      val maxScale = sqrt(MAX_OUTPUT_PIXELS / max(1.0, sourcePixels))
      val effectiveScale = min(requestedScale, maxScale)
      val outW = max(1, ceil(stageW * effectiveScale).toInt())
      val outH = max(1, ceil(stageH * effectiveScale).toInt())

      val layoutW = max(1, ceil(stageW * density).toInt())
      val layoutH = max(1, ceil(stageH * density).toInt())
      wv.layoutParams = ViewGroup.LayoutParams(layoutW, layoutH)
      wv.measure(
        View.MeasureSpec.makeMeasureSpec(layoutW, View.MeasureSpec.EXACTLY),
        View.MeasureSpec.makeMeasureSpec(layoutH, View.MeasureSpec.EXACTLY),
      )
      wv.layout(0, 0, layoutW, layoutH)
      wv.scrollTo(0, 0)

      mainHandler.postDelayed({
        try {
          val bitmap = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
          val canvas = Canvas(bitmap)
          canvas.drawColor(parseColorSafe(bgHex))
          val drawScaleX = outW.toFloat() / layoutW.toFloat()
          val drawScaleY = outH.toFloat() / layoutH.toFloat()
          canvas.scale(drawScaleX, drawScaleY)
          wv.draw(canvas)

          encodeExecutor.execute {
            try {
              if (!hasVisibleVariation(bitmap)) {
                bitmap.recycle()
                fail("ERR_SHARE_BLANK_CAPTURE", "Snapshot appeared blank.")
                return@execute
              }
              val stream = ByteArrayOutputStream()
              val ok = bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
              bitmap.recycle()
              if (!ok || stream.size() == 0) {
                fail("ERR_SHARE_ENCODE_FAILED", "PNG compression failed.")
                return@execute
              }
              val base64 = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
              succeed(base64, outW, outH)
            } catch (e: Exception) {
              bitmap.recycle()
              fail("ERR_SHARE_ENCODE_FAILED", e.message ?: "PNG encoding error.")
            }
          }
        } catch (e: OutOfMemoryError) {
          fail("SHARE_CONTENT_TOO_LARGE", "Insufficient memory for snapshot.")
        } catch (e: Exception) {
          fail("ERR_SHARE_CAPTURE_FAILED", e.message ?: "WebView draw failed.")
        }
      }, 80L)
    } catch (e: Exception) {
      fail("ERR_SHARE_MEASURE_FAILED", e.message ?: "Failed to parse stage metrics.")
    }
  }

  companion object {
    private const val LOCAL_BASE_URL = "https://tidehand-share.local/"
    private const val MAX_SOURCE_PIXELS = 12_000_000.0
    private const val MAX_OUTPUT_PIXELS = 12_000_000.0
    private const val TIMEOUT_MS = 25_000L

    private val MEASURE_JS = """
      (function () {
        var stage = document.getElementById('th-share-stage') || document.body;
        if (!stage) return JSON.stringify({ error: 'stage-not-found' });
        var imgs = Array.prototype.slice.call(stage.querySelectorAll('img'));
        for (var i = 0; i < imgs.length; i++) {
          var src = imgs[i].getAttribute('src') || '';
          if (src.indexOf('data:') !== 0) {
            imgs[i].replaceWith(document.createTextNode(imgs[i].getAttribute('alt') || ''));
          }
        }
        var rect = stage.getBoundingClientRect();
        return JSON.stringify({
          width: Math.max(stage.scrollWidth || 0, Math.ceil(rect.width || 0), 320),
          height: Math.max(stage.scrollHeight || 0, Math.ceil(rect.height || 0), 120),
          background: stage.getAttribute('data-bg') || '#ffffff'
        });
      })()
    """.trimIndent()

    private fun decodeEvaluateJavascriptResult(raw: String?): String {
      if (raw == null || raw == "null") return "{}"
      return if (raw.startsWith("\"") && raw.endsWith("\"")) {
        JSONObject("{\"v\":$raw}").getString("v")
      } else {
        raw
      }
    }

    private fun parseColorSafe(hex: String): Int {
      return try {
        Color.parseColor(hex.trim())
      } catch (_: Exception) {
        Color.WHITE
      }
    }

    private fun hasVisibleVariation(bitmap: Bitmap): Boolean {
      val w = bitmap.width
      val h = bitmap.height
      if (w <= 0 || h <= 0) return false
      val cols = min(w, 24)
      val rows = min(h, 24)
      var refColor = 0
      var hasRef = false
      for (r in 0 until rows) {
        val py = min(h - 1, ((r + 0.5) * h / rows).toInt())
        for (c in 0 until cols) {
          val px = min(w - 1, ((c + 0.5) * w / cols).toInt())
          val pixel = bitmap.getPixel(px, py)
          if (!hasRef) {
            refColor = pixel
            hasRef = true
          } else {
            val dr = abs(Color.red(pixel) - Color.red(refColor))
            val dg = abs(Color.green(pixel) - Color.green(refColor))
            val db = abs(Color.blue(pixel) - Color.blue(refColor))
            if (dr > 3 || dg > 3 || db > 3) return true
          }
        }
      }
      return false
    }
  }
}
