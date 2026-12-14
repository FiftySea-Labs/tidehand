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
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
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
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * Native Android tiled HTML-to-PNG snapshot module for conversation long-image sharing.
 *
 * Uses a fixed-height (`760dp`) network-locked ephemeral `WebView`, awaits embedded
 * `data:image/*` decode and font readiness, scrolls band-by-band into a scaled `Bitmap`
 * via software `Canvas` clipping (never allocating a full-document WebView surface),
 * handles renderer crashes safely via `onRenderProcessGone`, and encodes PNG off-thread.
 */
class TideHandShareSnapshotModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val encodeExecutor = Executors.newSingleThreadExecutor()
  private var activeSession: ActiveSnapshotSession? = null

  override fun definition() = ModuleDefinition {
    Name("TideHandShareSnapshot")

    AsyncFunction("renderHtmlToPng") { html: String, width: Double, scale: Double, promise: Promise ->
      if (html.isBlank()) {
        promise.reject("ERR_SHARE_EMPTY_HTML", "Share HTML is empty.", null)
        return@AsyncFunction
      }
      if (html.toByteArray(Charsets.UTF_8).size > MAX_HTML_UTF8_BYTES) {
        promise.reject("SHARE_CONTENT_TOO_LARGE", "Share HTML exceeds size limit.", null)
        return@AsyncFunction
      }
      val stageWidth = max(320.0, min(720.0, ceil(if (width.isFinite()) width else 390.0))).toInt()
      val reqScale = max(1.0, min(3.0, if (scale.isFinite()) scale else 2.0))

      mainHandler.post {
        activeSession?.cancel("SHARE_EXPORT_SUPERSEDED", "Superseded by a newer share export.")
        activeSession = null
        val session = ActiveSnapshotSession(html, stageWidth, reqScale, promise)
        activeSession = session
        session.start()
      }
    }

    AsyncFunction("cancel") {
      mainHandler.post {
        activeSession?.cancel("SHARE_EXPORT_CANCELLED", "Share export cancelled.")
        activeSession = null
      }
    }

    OnDestroy {
      mainHandler.post {
        activeSession?.cancel("SHARE_EXPORT_UNMOUNTED", "Share snapshot module destroyed.")
        activeSession = null
      }
      encodeExecutor.shutdownNow()
    }
  }

  private inner class ActiveSnapshotSession(
    private val html: String,
    private val logicalWidth: Int,
    private val requestedScale: Double,
    private val promise: Promise,
  ) {
    private val settled = AtomicBoolean(false)
    private val pageMeasured = AtomicBoolean(false)
    private val pendingRunnables = mutableListOf<Runnable>()
    private var webView: WebView? = null
    private var attachedParent: ViewGroup? = null
    private var workBitmap: Bitmap? = null

    private fun postTracked(delayMs: Long, action: () -> Unit) {
      lateinit var runnable: Runnable
      runnable = Runnable {
        pendingRunnables.remove(runnable)
        if (!settled.get()) action()
      }
      pendingRunnables.add(runnable)
      if (delayMs <= 0L) {
        mainHandler.post(runnable)
      } else {
        mainHandler.postDelayed(runnable, delayMs)
      }
    }

    private fun cleanupWebViewOnMain() {
      for (r in pendingRunnables.toList()) {
        mainHandler.removeCallbacks(r)
      }
      pendingRunnables.clear()
      webView?.let { wv ->
        wv.stopLoading()
        wv.webViewClient = WebViewClient()
        attachedParent?.removeView(wv)
        wv.destroy()
      }
      webView = null
      attachedParent = null
    }

    private fun releaseBitmap() {
      workBitmap?.let { bmp ->
        if (!bmp.isRecycled) bmp.recycle()
      }
      workBitmap = null
    }

    fun cancel(code: String, message: String) {
      fail(code, message)
    }

    private fun fail(code: String, message: String) {
      if (!settled.compareAndSet(false, true)) return
      mainHandler.post {
        cleanupWebViewOnMain()
        releaseBitmap()
        if (activeSession === this) activeSession = null
        promise.reject(code, message, null)
      }
    }

    private fun succeed(base64: String, outW: Int, outH: Int) {
      if (!settled.compareAndSet(false, true)) return
      mainHandler.post {
        cleanupWebViewOnMain()
        if (activeSession === this) activeSession = null
        promise.resolve(
          mapOf(
            "base64" to base64,
            "width" to outW,
            "height" to outH,
          ),
        )
      }
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun start() {
      val activity = appContext.currentActivity
      val ctx = activity ?: appContext.reactContext
      if (ctx == null) {
        fail("ERR_SHARE_NO_CONTEXT", "Android context unavailable.")
        return
      }

      try {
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
        val viewportWidthPx = ceil(logicalWidth * density).toInt()
        val viewportHeightPx = ceil(TILE_VIEWPORT_DP * density).toInt()

        val decor = activity?.window?.decorView as? ViewGroup
        if (decor != null) {
          attachedParent = decor
          decor.addView(wv, ViewGroup.LayoutParams(viewportWidthPx, viewportHeightPx))
        } else {
          wv.measure(
            View.MeasureSpec.makeMeasureSpec(viewportWidthPx, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(viewportHeightPx, View.MeasureSpec.EXACTLY),
          )
          wv.layout(0, 0, viewportWidthPx, viewportHeightPx)
        }

        postTracked(TIMEOUT_MS) {
          fail("SHARE_EXPORT_TIMEOUT", "Native share snapshot timed out.")
        }

        wv.webViewClient = object : WebViewClient() {
          override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = true

          override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
            val url = request?.url?.toString() ?: ""
            if (url == LOCAL_BASE_URL || url == "about:blank" || url.startsWith("data:")) {
              return super.shouldInterceptRequest(view, request)
            }
            return WebResourceResponse(
              "text/plain",
              "utf-8",
              403,
              "Forbidden",
              emptyMap(),
              ByteArrayInputStream(ByteArray(0)),
            )
          }

          override fun onReceivedError(
            view: WebView?,
            request: WebResourceRequest?,
            error: WebResourceError?,
          ) {
            if (request?.isForMainFrame == true) {
              fail("ERR_SHARE_LOAD_FAILED", error?.description?.toString() ?: "WebView main frame load failed.")
            }
          }

          override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
            fail("ERR_SHARE_WEBVIEW_TERMINATED", "Android WebView renderer process terminated.")
            // Return true so Android does not kill the host application process.
            return true
          }

          override fun onPageFinished(view: WebView?, url: String?) {
            if (settled.get() || view == null) return
            if (!pageMeasured.compareAndSet(false, true)) return
            beginAsyncStageMeasurement(view, density)
          }
        }

        wv.loadDataWithBaseURL(LOCAL_BASE_URL, html, "text/html", "UTF-8", null)
      } catch (e: Exception) {
        fail("ERR_SHARE_INIT_FAILED", e.message ?: "Failed to initialize WebView.")
      }
    }

    private fun beginAsyncStageMeasurement(wv: WebView, density: Float) {
      wv.evaluateJavascript(START_MEASURE_JS, null)
      val deadline = System.currentTimeMillis() + MEASURE_WAIT_MS
      pollStageMeasurement(wv, density, deadline)
    }

    private fun pollStageMeasurement(wv: WebView, density: Float, deadline: Long) {
      postTracked(50L) {
        if (webView !== wv) return@postTracked
        wv.evaluateJavascript(POLL_MEASURE_JS) { raw ->
          if (settled.get() || webView !== wv) return@evaluateJavascript
          val decoded = decodeEvaluateJavascriptResult(raw)
          if (decoded.isEmpty() || decoded == "{}") {
            if (System.currentTimeMillis() < deadline) {
              pollStageMeasurement(wv, density, deadline)
            } else {
              fail("ERR_SHARE_MEASURE_TIMEOUT", "Stage readiness measurement timed out.")
            }
            return@evaluateJavascript
          }
          startTiledCapture(wv, decoded, density)
        }
      }
    }

    private fun startTiledCapture(wv: WebView, metricsJson: String, density: Float) {
      try {
        val obj = JSONObject(metricsJson)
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

        // Keep WebView bounded to a single viewport tile height (`<= 760dp`) to prevent
        // software-layer OOM or decorView relayout clipping on tall transcripts.
        val viewportDp = min(stageH, TILE_VIEWPORT_DP.toDouble())
        val viewportWPx = max(1, ceil(stageW * density).toInt())
        val viewportHPx = max(1, ceil(viewportDp * density).toInt())

        wv.layoutParams = ViewGroup.LayoutParams(viewportWPx, viewportHPx)
        wv.measure(
          View.MeasureSpec.makeMeasureSpec(viewportWPx, View.MeasureSpec.EXACTLY),
          View.MeasureSpec.makeMeasureSpec(viewportHPx, View.MeasureSpec.EXACTLY),
        )
        wv.layout(0, 0, viewportWPx, viewportHPx)

        val bitmap = try {
          Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
        } catch (_: OutOfMemoryError) {
          fail("SHARE_CONTENT_TOO_LARGE", "Insufficient memory for share bitmap.")
          return
        }
        workBitmap = bitmap
        val canvas = Canvas(bitmap)
        canvas.drawColor(parseColorSafe(bgHex))

        captureTileStep(
          wv = wv,
          canvas = canvas,
          bitmap = bitmap,
          stageH = stageH,
          viewportDp = viewportDp,
          density = density,
          effectiveScale = effectiveScale,
          outW = outW,
          outH = outH,
          offsetY = 0.0,
        )
      } catch (e: Exception) {
        fail("ERR_SHARE_MEASURE_FAILED", e.message ?: "Failed to parse stage metrics.")
      }
    }

    private fun captureTileStep(
      wv: WebView,
      canvas: Canvas,
      bitmap: Bitmap,
      stageH: Double,
      viewportDp: Double,
      density: Float,
      effectiveScale: Double,
      outW: Int,
      outH: Int,
      offsetY: Double,
    ) {
      if (settled.get() || webView !== wv) return

      if (offsetY >= stageH) {
        // Tear down WebView immediately on main thread before encoding PNG off-thread.
        cleanupWebViewOnMain()
        val finalBitmap = bitmap
        workBitmap = null
        encodeExecutor.execute {
          try {
            if (settled.get()) return@execute
            if (!hasVisibleVariation(finalBitmap)) {
              fail("ERR_SHARE_BLANK_CAPTURE", "Snapshot appeared blank.")
              return@execute
            }
            val stream = ByteArrayOutputStream()
            val ok = finalBitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
            if (!ok || stream.size() == 0) {
              fail("ERR_SHARE_ENCODE_FAILED", "PNG compression failed.")
              return@execute
            }
            val base64 = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
            succeed(base64, outW, outH)
          } catch (e: Exception) {
            fail("ERR_SHARE_ENCODE_FAILED", e.message ?: "PNG encoding error.")
          } finally {
            if (!finalBitmap.isRecycled) finalBitmap.recycle()
          }
        }
        return
      }

      val tileH = min(viewportDp, stageH - offsetY)
      val maxScrollY = max(0.0, stageH - viewportDp)
      val targetScrollY = min(offsetY, maxScrollY)
      val rectYInViewport = offsetY - targetScrollY

      wv.scrollTo(0, (targetScrollY * density).roundToInt())

      postTracked(TILE_SETTLE_MS) {
        if (settled.get() || webView !== wv || bitmap.isRecycled) return@postTracked
        try {
          val destY = floor(offsetY * effectiveScale).toFloat()
          val destBottom = min(outH.toFloat(), ceil((offsetY + tileH) * effectiveScale).toFloat())
          val drawScale = (effectiveScale / density.toDouble()).toFloat()

          canvas.save()
          canvas.clipRect(0f, destY, outW.toFloat(), destBottom)
          // Compensate for WebView's internal scrollY offset and viewport crop origin.
          canvas.translate(
            0f,
            destY - (rectYInViewport * effectiveScale).toFloat() + (wv.scrollY * drawScale),
          )
          canvas.scale(drawScale, drawScale)
          wv.draw(canvas)
          canvas.restore()

          captureTileStep(
            wv = wv,
            canvas = canvas,
            bitmap = bitmap,
            stageH = stageH,
            viewportDp = viewportDp,
            density = density,
            effectiveScale = effectiveScale,
            outW = outW,
            outH = outH,
            offsetY = offsetY + tileH,
          )
        } catch (e: Exception) {
          fail("ERR_SHARE_CAPTURE_FAILED", e.message ?: "WebView tiled draw failed.")
        }
      }
    }
  }

  companion object {
    private const val LOCAL_BASE_URL = "https://tidehand-share.local/"
    private const val MAX_HTML_UTF8_BYTES = 16 * 1024 * 1024
    private const val MAX_SOURCE_PIXELS = 12_000_000.0
    private const val MAX_OUTPUT_PIXELS = 12_000_000.0
    private const val TILE_VIEWPORT_DP = 760
    private const val TILE_SETTLE_MS = 45L
    private const val MEASURE_WAIT_MS = 4_500L
    private const val TIMEOUT_MS = 25_000L

    private val START_MEASURE_JS = """
      (function () {
        window.__thShareMeasureResult = null;
        var stage = document.getElementById('th-share-stage') || document.body;
        if (!stage) {
          window.__thShareMeasureResult = JSON.stringify({ error: 'stage-not-found' });
          return;
        }
        var imgs = Array.prototype.slice.call(stage.querySelectorAll('img'));
        for (var i = 0; i < imgs.length; i++) {
          var src = imgs[i].getAttribute('src') || '';
          if (src.indexOf('data:') !== 0) {
            imgs[i].replaceWith(document.createTextNode(imgs[i].getAttribute('alt') || ''));
          }
        }
        var docImgs = Array.prototype.slice.call(document.images || []);
        var imgWaits = docImgs.map(function (img) {
          var ready = img.complete
            ? Promise.resolve()
            : new Promise(function (resolve) {
                var done = function () { resolve(); };
                img.addEventListener('load', done, { once: true });
                img.addEventListener('error', done, { once: true });
                setTimeout(done, 2500);
              });
          return ready.then(function () {
            return img.decode ? img.decode().catch(function () {}) : undefined;
          });
        });
        var fontsWait = (document.fonts && document.fonts.ready)
          ? Promise.race([
              Promise.resolve(document.fonts.ready).catch(function () {}),
              new Promise(function (r) { setTimeout(r, 2000); })
            ])
          : Promise.resolve();
        Promise.all(imgWaits).then(function () { return fontsWait; }).then(function () {
          requestAnimationFrame(function () {
            requestAnimationFrame(function () {
              var rect = stage.getBoundingClientRect();
              window.__thShareMeasureResult = JSON.stringify({
                width: Math.max(stage.scrollWidth || 0, Math.ceil(rect.width || 0), 320),
                height: Math.max(stage.scrollHeight || 0, Math.ceil(rect.height || 0), 120),
                background: stage.getAttribute('data-bg') || '#ffffff'
              });
            });
          });
        });
      })()
    """.trimIndent()

    private const val POLL_MEASURE_JS = "window.__thShareMeasureResult || ''"

    private fun decodeEvaluateJavascriptResult(raw: String?): String {
      if (raw == null || raw == "null") return ""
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
      val cols = min(w, 48)
      val rows = min(h, 48)
      var refColor = 0
      var hasRef = false

      fun check(px: Int, py: Int): Boolean {
        val pixel = bitmap.getPixel(px, py)
        if (!hasRef) {
          refColor = pixel
          hasRef = true
          return false
        }
        val dr = abs(Color.red(pixel) - Color.red(refColor))
        val dg = abs(Color.green(pixel) - Color.green(refColor))
        val db = abs(Color.blue(pixel) - Color.blue(refColor))
        return dr > 3 || dg > 3 || db > 3
      }

      for (r in 0 until rows) {
        val py = min(h - 1, ((r + 0.5) * h / rows).toInt())
        for (c in 0 until cols) {
          val px = min(w - 1, ((c + 0.5) * w / cols).toInt())
          if (check(px, py)) return true
        }
      }
      val footerStartY = max(0, h - max(24, (h * 0.1).toInt()))
      val stepY = max(1, (h - footerStartY) / 8)
      val stepX = max(1, w / 48)
      var py = footerStartY
      while (py < h) {
        var px = 0
        while (px < w) {
          if (check(px, py)) return true
          px += stepX
        }
        py += stepY
      }
      return false
    }
  }
}
