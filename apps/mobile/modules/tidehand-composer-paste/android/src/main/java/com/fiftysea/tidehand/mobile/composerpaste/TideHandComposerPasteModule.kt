package com.fiftysea.tidehand.mobile.composerpaste

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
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
      val limitBytes = if (maxBytes > 0) maxBytes.toLong().coerceAtLeast(1024L) else DEFAULT_MAX_BYTES
      TideHandComposerPasteView.pruneStaleTempFilesOnce(reactContext.applicationContext)

      TideHandComposerPasteView.sharedIoExecutor.execute {
        try {
          val manager = reactContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          val hasImage = try {
            manager?.primaryClipDescription?.hasMimeType("image/*") == true
          } catch (_: Throwable) {
            false
          }
          if (!hasImage || manager == null) {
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

          var targetUri: Uri? = null
          val maxInspect = minOf(clip.itemCount, TideHandComposerPasteView.MAX_PASTE_ITEMS_PER_ACTION)
          for (i in 0 until maxInspect) {
            val uri = clip.getItemAt(i)?.uri ?: continue
            if (!"content".equals(uri.scheme, ignoreCase = true)) continue
            val mime = try {
              reactContext.contentResolver.getType(uri)?.trim()?.lowercase()
            } catch (_: Throwable) {
              null
            }
            if (mime != null && mime.startsWith("image/")) {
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
            context = reactContext,
            uri = imageUri,
            limitBytes = limitBytes,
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
        view.setMaxBytes(if (maxBytes != null && maxBytes > 0) maxBytes.toLong() else DEFAULT_MAX_BYTES)
      }

      Events("onPasteFiles", "onPasteError")
    }
  }

  companion object {
    const val DEFAULT_MAX_BYTES = 20L * 1024L * 1024L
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
        // Retain `mediaContent` until background copying finishes so temporary URI grants are not GC-released early.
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
    maxBytes = limit.coerceAtLeast(1024L)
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
        // Keep `retainedPayload` strongly reachable for the duration of the copy.
        @Suppress("UNUSED_VARIABLE")
        val keepAlive = retainedPayload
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
      val safeExt = fallbackExt.replace(Regex("[^A-Za-z0-9]"), "").ifEmpty { "bin" }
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
      return if (safe.contains('.')) safe else "$safe.$safeExt"
    }

    internal fun copySingleContentUriToCache(
      context: Context,
      uri: Uri,
      limitBytes: Long,
    ): Pair<Map<String, Any>?, Map<String, Any>?> {
      var destDir: File? = null
      var fileName = "pasted-${System.currentTimeMillis()}.bin"
      return try {
        val resolver = context.contentResolver
        val mimeType = resolver.getType(uri)?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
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
              if (n <= 0) break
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
