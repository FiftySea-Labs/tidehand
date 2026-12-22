package com.fiftysea.tidehand.mobile.composerpaste

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
import android.widget.EditText
import androidx.core.view.ContentInfoCompat
import androidx.core.view.OnReceiveContentListener
import androidx.core.view.ViewCompat
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.Reference
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class TideHandComposerPasteModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TideHandComposerPaste")

    // Streams the first clipboard image content:// URI straight into cacheDir/tidehand-paste/
    // without ImageDecoder/HARDWARE Bitmap decoding, PNG re-encoding, or Base64 bridge copies.
    AsyncFunction("readClipboardImageToFileAsync") { maxBytes: Double, promise: Promise ->
      val reactContext = appContext.reactContext
      if (reactContext == null) {
        promise.resolve(mapOf("status" to "empty"))
        return@AsyncFunction
      }
      val appCtx = reactContext.applicationContext
      val limitBytes = clampMaxBytes(maxBytes)
      TideHandComposerPasteView.pruneStaleTempFilesOnce(appCtx)

      // Acquire ClipboardManager before hopping onto the looper-less daemon I/O thread.
      val manager = try {
        appCtx.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      } catch (_: Throwable) {
        null
      }
      if (manager == null) {
        promise.resolve(mapOf("status" to "empty"))
        return@AsyncFunction
      }

      TideHandComposerPasteView.sharedIoExecutor.execute {
        try {
          val clipDesc = try {
            manager.primaryClipDescription
          } catch (_: Throwable) {
            null
          }
          val hasImage = clipDesc?.hasMimeType("image/*") == true
          if (!hasImage) {
            promise.resolve(mapOf("status" to "empty"))
            return@execute
          }

          val clip = try {
            manager.primaryClip
          } catch (err: Throwable) {
            promise.resolve(
              mapOf(
                "status" to "error",
                "error" to mapOf(
                  "code" to "READ_FAILED",
                  "message" to (err.message ?: "Failed to read clipboard."),
                ),
              ),
            )
            return@execute
          }
          if (clip == null || clip.itemCount <= 0) {
            promise.resolve(mapOf("status" to "empty"))
            return@execute
          }

          val clipFallbackMime = TideHandComposerPasteView.resolveClipFallbackImageMime(clip.description ?: clipDesc)
          var targetUri: Uri? = null
          val maxInspect = minOf(clip.itemCount, TideHandComposerPasteView.MAX_PASTE_ITEMS_PER_ACTION)
          for (i in 0 until maxInspect) {
            val uri = clip.getItemAt(i)?.uri ?: continue
            if (!"content".equals(uri.scheme, ignoreCase = true)) continue
            val mime = try {
              appCtx.contentResolver.getType(uri)?.trim()?.lowercase()
            } catch (_: Throwable) {
              null
            }
            // Accept both explicit image/* provider MIMEs and custom FileProviders that return
            // null or application/octet-stream while primaryClipDescription advertises image/*.
            if (
              (mime != null && mime.startsWith("image/")) ||
              mime.isNullOrEmpty() ||
              mime == "application/octet-stream"
            ) {
              targetUri = uri
              break
            }
          }

          val imageUri = targetUri
          if (imageUri == null) {
            promise.resolve(mapOf("status" to "empty"))
            return@execute
          }

          val (copied, error) = TideHandComposerPasteView.copySingleContentUriToCache(
            context = appCtx,
            uri = imageUri,
            limitBytes = limitBytes,
            fallbackMimeType = clipFallbackMime,
          )
          if (copied != null) {
            promise.resolve(mapOf("status" to "ok", "file" to copied))
          } else if (error != null) {
            promise.resolve(mapOf("status" to "error", "error" to error))
          } else {
            promise.resolve(mapOf("status" to "empty"))
          }
        } catch (err: Throwable) {
          promise.resolve(
            mapOf(
              "status" to "error",
              "error" to mapOf(
                "code" to "READ_FAILED",
                "message" to (err.message ?: "Failed to read clipboard image."),
              ),
            ),
          )
        }
      }
    }

    View(TideHandComposerPasteView::class) {
      Prop("enabled") { view: TideHandComposerPasteView, enabled: Boolean? ->
        view.setPasteEnabled(enabled ?: true)
      }

      Prop("maxBytes") { view: TideHandComposerPasteView, maxBytes: Double? ->
        view.setMaxBytes(clampMaxBytes(maxBytes))
      }

      Events("onPasteFiles", "onPasteError")
    }
  }

  companion object {
    const val MIN_MAX_BYTES = 1024L
    const val DEFAULT_MAX_BYTES = 20L * 1024L * 1024L
    const val HARD_CEILING_MAX_BYTES = 100L * 1024L * 1024L

    internal fun clampMaxBytes(raw: Double?): Long {
      if (raw == null || !raw.isFinite() || raw <= 0.0) {
        return DEFAULT_MAX_BYTES
      }
      if (raw >= HARD_CEILING_MAX_BYTES.toDouble()) {
        return HARD_CEILING_MAX_BYTES
      }
      if (raw <= MIN_MAX_BYTES.toDouble()) {
        return MIN_MAX_BYTES
      }
      return raw.toLong().coerceIn(MIN_MAX_BYTES, HARD_CEILING_MAX_BYTES)
    }
  }
}

class TideHandComposerPasteView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private val onPasteFiles by EventDispatcher()
  private val onPasteError by EventDispatcher()
  private val mainHandler = Handler(Looper.getMainLooper())

  private var pasteEnabled: Boolean = true
  private var maxBytes: Long = TideHandComposerPasteModule.DEFAULT_MAX_BYTES
  private var boundEditText: EditText? = null

  init {
    pruneStaleTempFilesOnce(context.applicationContext)
  }

  private val contentListener = OnReceiveContentListener { _, payload ->
    if (!pasteEnabled) {
      return@OnReceiveContentListener payload
    }
    val split = payload.partition { item: ClipData.Item ->
      isSupportedContentUri(item.uri)
    }
    val mediaContent: ContentInfoCompat? = split.first
    val remaining: ContentInfoCompat? = split.second

    if (mediaContent != null) {
      val uris = extractContentUris(mediaContent)
      if (uris.isNotEmpty()) {
        // Retain `mediaContent` through background copying via reachability fence.
        copyUrisInBackground(uris, maxBytes, mediaContent)
      }
    }
    // Always return remaining text/URLs so plain-text paste works untouched.
    remaining
  }

  fun setPasteEnabled(enabled: Boolean) {
    pasteEnabled = enabled
    if (enabled) {
      attachToDescendantEditText()
    } else {
      detachFromEditText()
    }
  }

  fun setMaxBytes(limit: Long) {
    maxBytes = limit.coerceIn(
      TideHandComposerPasteModule.MIN_MAX_BYTES,
      TideHandComposerPasteModule.HARD_CEILING_MAX_BYTES,
    )
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // Prevent ExpoView's LinearLayout parent from re-measuring Fabric-managed React children
    // (ReactEditText defaults to WRAP_CONTENT LayoutParams and would shrink to placeholder width).
    setMeasuredDimension(
      MeasureSpec.getSize(widthMeasureSpec),
      MeasureSpec.getSize(heightMeasureSpec),
    )
  }

  override fun onViewAdded(child: View?) {
    super.onViewAdded(child)
    if (pasteEnabled) {
      attachToDescendantEditText()
    }
  }

  override fun onViewRemoved(child: View?) {
    super.onViewRemoved(child)
    val existing = boundEditText
    if (existing != null && (child === existing || findFirstEditText(this) == null)) {
      detachFromEditText()
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    // Intentionally omit super.onLayout (LinearLayout) per React Native Fabric's ViewGroup
    // contract so Fabric/Yoga owns ReactEditText dimensions exclusively.
    if (pasteEnabled && boundEditText == null) {
      attachToDescendantEditText()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (pasteEnabled) {
      attachToDescendantEditText()
    }
  }

  override fun onDetachedFromWindow() {
    detachFromEditText()
    super.onDetachedFromWindow()
  }

  private fun findFirstEditText(root: View): EditText? {
    if (root is EditText) return root
    if (root is ViewGroup) {
      for (i in 0 until root.childCount) {
        val found = findFirstEditText(root.getChildAt(i))
        if (found != null) return found
      }
    }
    return null
  }

  private fun attachToDescendantEditText() {
    val editText = findFirstEditText(this) ?: return
    if (boundEditText === editText) return
    detachFromEditText()
    boundEditText = editText
    ViewCompat.setOnReceiveContentListener(editText, SUPPORTED_MIME_TYPES, contentListener)
  }

  private fun detachFromEditText() {
    val existing = boundEditText ?: return
    boundEditText = null
    ViewCompat.setOnReceiveContentListener(existing, null, null)
  }

  private fun isSupportedContentUri(uri: Uri?): Boolean {
    if (uri == null || !"content".equals(uri.scheme, ignoreCase = true)) {
      return false
    }
    val mimeType = try {
      context.contentResolver.getType(uri)?.trim()?.lowercase()
    } catch (_: Throwable) {
      null
    }
    if (mimeType.isNullOrEmpty() || mimeType.startsWith("text/")) {
      return false
    }
    return SUPPORTED_MIME_PREFIXES.any { prefix -> mimeType.startsWith(prefix) }
  }

  private fun extractContentUris(info: ContentInfoCompat): List<Uri> {
    val clip = info.clip
    val out = ArrayList<Uri>(minOf(clip.itemCount, MAX_PASTE_ITEMS_PER_ACTION))
    for (i in 0 until clip.itemCount) {
      if (out.size >= MAX_PASTE_ITEMS_PER_ACTION) break
      val uri = clip.getItemAt(i)?.uri
      if (isSupportedContentUri(uri)) {
        out.add(uri!!)
      }
    }
    return out
  }

  private fun copyUrisInBackground(
    uris: List<Uri>,
    limitBytes: Long,
    retainedPayload: ContentInfoCompat? = null,
  ) {
    val boundedUris = uris.take(MAX_PASTE_ITEMS_PER_ACTION)
    sharedIoExecutor.execute {
      val copied = ArrayList<Map<String, Any>>()
      var firstError: Map<String, Any>? = null
      try {
        for (uri in boundedUris) {
          val (fileEntry, errEntry) = copySingleContentUriToCache(context, uri, limitBytes)
          if (fileEntry != null) {
            copied.add(fileEntry)
          } else if (errEntry != null && firstError == null) {
            firstError = errEntry
          }
        }
      } catch (err: Throwable) {
        if (firstError == null) {
          firstError = mapOf(
            "code" to "READ_FAILED",
            "message" to (err.message ?: "Failed to read pasted file."),
          )
        }
      } finally {
        keepContentInfoAlive(retainedPayload)
      }

      mainHandler.post {
        if (!isAttachedToWindow) return@post
        if (copied.isNotEmpty()) {
          onPasteFiles(mapOf("files" to copied))
        }
        if (firstError != null) {
          onPasteError(firstError)
        }
      }
    }
  }

  companion object {
    internal const val MAX_PASTE_ITEMS_PER_ACTION = 10
    private const val MAX_PASTE_FILENAME_LENGTH = 128
    private val SUPPORTED_MIME_TYPES = arrayOf("image/*", "video/*", "audio/*", "application/*")
    private val SUPPORTED_MIME_PREFIXES = arrayOf("image/", "video/", "audio/", "application/")
    private const val STALE_TEMP_MAX_AGE_MS = 24L * 60L * 60L * 1000L
    private val stalePruneStarted = AtomicBoolean(false)

    // Shared daemon executor avoids leaking a native thread per TideHandComposerPasteView instance.
    internal val sharedIoExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "tidehand-composer-paste-io").apply {
        isDaemon = true
      }
    }

    private fun keepContentInfoAlive(payload: ContentInfoCompat?) {
      if (payload == null) return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        Reference.reachabilityFence(payload)
      } else {
        // Touch a lightweight field in finally so ART/R8 keeps `payload` live through the loop.
        @Suppress("UNUSED_EXPRESSION")
        payload.source
      }
    }

    internal fun resolveClipFallbackImageMime(description: ClipDescription?): String {
      if (description != null) {
        for (i in 0 until description.mimeTypeCount) {
          val candidate = description.getMimeType(i)?.trim()?.lowercase()?.substringBefore(';')?.trim().orEmpty()
          if (candidate.startsWith("image/") && candidate != "image/*") {
            return candidate
          }
        }
      }
      return "image/png"
    }

    internal fun resolveDisplayName(context: Context, uri: Uri, fallbackExt: String): String {
      var displayName: String? = null
      try {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
          if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) displayName = cursor.getString(idx)
          }
        }
      } catch (_: Throwable) {
        // Fall back to generated name.
      }
      val safeExt = fallbackExt.replace(Regex("[^A-Za-z0-9]"), "").take(12).ifEmpty { "bin" }
      val generated = "pasted-${System.currentTimeMillis()}.$safeExt"
      val raw = displayName?.trim().orEmpty()
      if (
        raw.isEmpty() ||
        raw == "." ||
        raw == ".." ||
        raw.contains('/') ||
        raw.contains('\\') ||
        raw.contains('\u0000')
      ) {
        return generated
      }
      val safe = raw.replace(Regex("[^A-Za-z0-9._-]"), "_")
      if (
        safe.isEmpty() ||
        safe == "." ||
        safe == ".." ||
        safe.startsWith(".") ||
        safe.contains("..") ||
        safe.all { it == '.' || it == '_' || it == '-' }
      ) {
        return generated
      }
      val dotIdx = safe.lastIndexOf('.')
      val extToUse = if (dotIdx > 0 && dotIdx < safe.length - 1) {
        safe.substring(dotIdx + 1).take(12).ifEmpty { safeExt }
      } else {
        safeExt
      }
      val stemRaw = if (dotIdx > 0 && dotIdx < safe.length - 1) safe.substring(0, dotIdx) else safe
      val maxStemLen = maxOf(1, MAX_PASTE_FILENAME_LENGTH - extToUse.length - 1)
      val stem = stemRaw.take(maxStemLen)
      if (stem.isEmpty() || stem.startsWith(".") || stem.all { it == '.' || it == '_' || it == '-' }) {
        return generated
      }
      return "$stem.$extToUse"
    }

    internal fun copySingleContentUriToCache(
      context: Context,
      uri: Uri,
      limitBytes: Long,
      fallbackMimeType: String? = null,
    ): Pair<Map<String, Any>?, Map<String, Any>?> {
      var destDir: File? = null
      var fileName = "pasted-${System.currentTimeMillis()}.bin"
      return try {
        val resolver = context.contentResolver
        val rawProviderMime = resolver.getType(uri)?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
        val mimeType = when {
          rawProviderMime != null && rawProviderMime != "application/octet-stream" -> rawProviderMime
          !fallbackMimeType.isNullOrBlank() -> fallbackMimeType
          rawProviderMime != null -> rawProviderMime
          else -> "application/octet-stream"
        }
        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType)
          ?: if (mimeType.startsWith("image/")) "png" else "bin"
        fileName = resolveDisplayName(context, uri, ext)

        val dir = File(File(context.cacheDir, "tidehand-paste"), UUID.randomUUID().toString())
        destDir = dir
        dir.mkdirs()
        val destFile = File(dir, fileName)

        val inputStream = resolver.openInputStream(uri)
        if (inputStream == null) {
          dir.deleteRecursively()
          return null to mapOf(
            "code" to "READ_FAILED",
            "message" to "Unable to open pasted content URI.",
            "fileName" to fileName,
          )
        }

        var totalRead = 0L
        var overflow = false
        val buffer = ByteArray(16 * 1024)
        inputStream.use { input ->
          FileOutputStream(destFile).use { output ->
            while (true) {
              val n = input.read(buffer)
              if (n < 0) break
              if (n == 0) continue
              totalRead += n
              if (totalRead > limitBytes) {
                overflow = true
                break
              }
              output.write(buffer, 0, n)
            }
          }
        }

        if (overflow) {
          dir.deleteRecursively()
          return null to mapOf(
            "code" to "FILE_TOO_LARGE",
            "message" to "Pasted file exceeds size limit.",
            "fileName" to fileName,
            "bytes" to totalRead,
            "maxBytes" to limitBytes,
          )
        }

        if (totalRead <= 0L) {
          dir.deleteRecursively()
          return null to mapOf(
            "code" to "READ_FAILED",
            "message" to "Pasted file is empty.",
            "fileName" to fileName,
          )
        }

        mapOf(
          "uri" to Uri.fromFile(destFile).toString(),
          "name" to fileName,
          "mimeType" to mimeType,
          "bytes" to totalRead,
        ) to null
      } catch (err: Throwable) {
        try {
          destDir?.deleteRecursively()
        } catch (_: Throwable) {
          // Best-effort temp cleanup.
        }
        null to mapOf(
          "code" to "READ_FAILED",
          "message" to (err.message ?: "Failed to read pasted file."),
          "fileName" to fileName,
        )
      }
    }

    internal fun pruneStaleTempFilesOnce(appContext: Context) {
      if (!stalePruneStarted.compareAndSet(false, true)) return
      sharedIoExecutor.execute {
        try {
          val pasteRoot = File(appContext.cacheDir, "tidehand-paste")
          if (!pasteRoot.exists() || !pasteRoot.isDirectory) return@execute
          val cutoff = System.currentTimeMillis() - STALE_TEMP_MAX_AGE_MS
          pasteRoot.listFiles()?.forEach { child ->
            if (child.lastModified() < cutoff) {
              child.deleteRecursively()
            }
          }
        } catch (_: Throwable) {
          // Best-effort stale temp cleanup.
        }
      }
    }
  }
}
