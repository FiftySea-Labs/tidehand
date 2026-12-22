package com.fiftysea.tidehand.mobile.docscanner

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Native Android document scanner powered by ML Kit Document Scanner with
 * strict zero-GMS fallback and immediate `content://` -> private `cacheDir` copying
 * so transient Activity result URI grants never throw `SecurityException`.
 */
class TideHandDocScannerModule : Module() {
  private val lock = Any()
  private var pendingPromise: Promise? = null
  private var pendingOutputFormat: String = "images"
  private val copyExecutor = Executors.newSingleThreadExecutor()

  override fun definition() = ModuleDefinition {
    Name("TideHandDocScanner")

    Function("isSupported") {
      val context = appContext.reactContext ?: return@Function false
      isGmsAvailable(context)
    }

    AsyncFunction("scanDocument") { options: Map<String, Any?>?, promise: Promise ->
      val context = appContext.reactContext
      val activity = appContext.currentActivity
      if (context == null || activity == null || !isGmsAvailable(context)) {
        promise.resolve(fallbackPayload())
        return@AsyncFunction
      }

      val alreadyBusy = synchronized(lock) {
        if (pendingPromise != null) {
          true
        } else {
          pendingPromise = promise
          pendingOutputFormat = if (options?.get("outputFormat") == "pdf") "pdf" else "images"
          false
        }
      }
      if (alreadyBusy) {
        promise.reject("ERR_SCANNER_BUSY", "Document scanner is already open", null)
        return@AsyncFunction
      }

      val rawMaxPages = (options?.get("maxPages") as? Number)?.toInt() ?: 24
      val maxPages = rawMaxPages.coerceIn(1, 50)
      val wantPdf = pendingOutputFormat == "pdf"

      try {
        val builder = GmsDocumentScannerOptions.Builder()
          .setGalleryImportAllowed(true)
          .setPageLimit(maxPages)
          .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
        if (wantPdf) {
          builder.setResultFormats(
            GmsDocumentScannerOptions.RESULT_FORMAT_JPEG,
            GmsDocumentScannerOptions.RESULT_FORMAT_PDF,
          )
        } else {
          builder.setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG)
        }
        val scanner = GmsDocumentScanning.getClient(builder.build())
        scanner.getStartScanIntent(activity)
          .addOnSuccessListener { intentSender ->
            try {
              activity.startIntentSenderForResult(
                intentSender,
                SCAN_REQUEST_CODE,
                null,
                0,
                0,
                0,
              )
            } catch (_: Throwable) {
              settlePending(fallbackPayload())
            }
          }
          .addOnFailureListener { _ ->
            // Catches MlKitException / missing dynamic scanner module cleanly so JS falls back to camera.
            settlePending(fallbackPayload())
          }
      } catch (_: Throwable) {
        settlePending(fallbackPayload())
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, result ->
      if (result.requestCode != SCAN_REQUEST_CODE) return@OnActivityResult
      val context = appContext.reactContext
      if (result.resultCode == Activity.RESULT_CANCELED) {
        settlePending(
          mapOf(
            "cancelled" to true,
            "pages" to emptyList<Map<String, Any>>(),
            "engine" to "mlkit",
          ),
        )
        return@OnActivityResult
      }
      if (result.resultCode != Activity.RESULT_OK || context == null) {
        settlePending(fallbackPayload())
        return@OnActivityResult
      }

      try {
        val scanResult = GmsDocumentScanningResult.fromActivityResultIntent(result.data)
        if (scanResult == null) {
          settlePending(fallbackPayload())
          return@OnActivityResult
        }
        val appCtx = context.applicationContext
        copyExecutor.execute {
          val payload = try {
            copyScanResultToPrivateCache(appCtx, scanResult)
          } catch (_: Throwable) {
            fallbackPayload()
          }
          settlePending(payload)
        }
      } catch (_: Throwable) {
        settlePending(fallbackPayload())
      }
    }

    OnDestroy {
      val current = synchronized(lock) {
        val p = pendingPromise
        pendingPromise = null
        p
      }
      current?.resolve(
        mapOf(
          "cancelled" to true,
          "pages" to emptyList<Map<String, Any>>(),
          "engine" to "mlkit",
        ),
      )
      copyExecutor.shutdownNow()
    }

    AsyncFunction("cleanupScanCache") {
      val context = appContext.reactContext ?: return@AsyncFunction false
      val root = File(context.cacheDir, SCAN_CACHE_SUBDIR)
      if (root.exists()) {
        root.deleteRecursively()
      }
      true
    }
  }

  private fun settlePending(payload: Map<String, Any>) {
    val promise = synchronized(lock) {
      val current = pendingPromise
      pendingPromise = null
      current
    }
    promise?.resolve(payload)
  }

  private fun fallbackPayload(): Map<String, Any> = mapOf(
    "cancelled" to false,
    "fallbackRequired" to true,
    "pages" to emptyList<Map<String, Any>>(),
    "engine" to "mlkit",
  )

  private fun isGmsAvailable(context: Context): Boolean {
    return try {
      val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.packageManager.getPackageInfo(
          "com.google.android.gms",
          PackageManager.PackageInfoFlags.of(0),
        )
      } else {
        @Suppress("DEPRECATION")
        context.packageManager.getPackageInfo("com.google.android.gms", 0)
      }
      if (info.applicationInfo?.enabled != true) return false
      GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS
    } catch (_: Throwable) {
      false
    }
  }

  private fun copyUriToFile(
    context: Context,
    sourceUri: Uri,
    targetFile: File,
    maxFileBytes: Long,
    remainingSessionBytes: Long,
  ): Long {
    val effectiveLimit = minOf(maxFileBytes, remainingSessionBytes)
    if (effectiveLimit <= 0L) {
      throw IllegalStateException("Scanned session size limit exceeded")
    }
    context.contentResolver.openInputStream(sourceUri)?.use { input ->
      FileOutputStream(targetFile).use { output ->
        val buffer = ByteArray(32 * 1024)
        var total = 0L
        while (true) {
          val read = input.read(buffer)
          if (read == -1) break
          total += read
          if (total > effectiveLimit) {
            throw IllegalStateException("Scanned file exceeded size limit")
          }
          output.write(buffer, 0, read)
        }
        output.flush()
        return total
      }
    }
    throw IllegalStateException("Unable to open scanned content URI")
  }

  private fun copyScanResultToPrivateCache(
    context: Context,
    scanResult: GmsDocumentScanningResult,
  ): Map<String, Any> {
    val sessionDir = File(File(context.cacheDir, SCAN_CACHE_SUBDIR), UUID.randomUUID().toString().lowercase())
    if (!sessionDir.exists() && !sessionDir.mkdirs()) {
      return fallbackPayload()
    }

    val pages = mutableListOf<Map<String, Any>>()
    var sessionBytes = 0L
    val rawPages = scanResult.pages.orEmpty()
    for ((index, page) in rawPages.withIndex()) {
      val fileName = String.format("page-%03d.jpg", index + 1)
      val destFile = File(sessionDir, fileName)
      try {
        val bytes = copyUriToFile(
          context = context,
          sourceUri = page.imageUri,
          targetFile = destFile,
          maxFileBytes = MAX_FILE_BYTES,
          remainingSessionBytes = MAX_SESSION_BYTES - sessionBytes,
        )
        sessionBytes += bytes
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(destFile.absolutePath, bounds)
        pages.add(
          mapOf(
            "uri" to Uri.fromFile(destFile).toString(),
            "width" to bounds.outWidth.coerceAtLeast(0),
            "height" to bounds.outHeight.coerceAtLeast(0),
            "name" to fileName,
            "mimeType" to "image/jpeg",
            "size" to bytes,
          ),
        )
      } catch (_: Throwable) {
        destFile.delete()
        // Skip unreadable or oversized page without aborting remaining pages.
      }
    }

    var pdfUriString: String? = null
    val pdf = scanResult.pdf
    if (pdf != null) {
      val destPdf = File(sessionDir, "scan.pdf")
      try {
        val pdfBytes = copyUriToFile(
          context = context,
          sourceUri = pdf.uri,
          targetFile = destPdf,
          maxFileBytes = MAX_FILE_BYTES,
          remainingSessionBytes = MAX_SESSION_BYTES - sessionBytes,
        )
        sessionBytes += pdfBytes
        pdfUriString = Uri.fromFile(destPdf).toString()
      } catch (_: Throwable) {
        destPdf.delete()
      }
    }

    if (pages.isEmpty() && pdfUriString == null) {
      sessionDir.deleteRecursively()
      return fallbackPayload()
    }

    val response = mutableMapOf<String, Any>(
      "cancelled" to false,
      "pages" to pages,
      "engine" to "mlkit",
    )
    if (pdfUriString != null) {
      response["pdfUri"] = pdfUriString
    }
    return response
  }

  companion object {
    private const val SCAN_REQUEST_CODE = 49218
    private const val SCAN_CACHE_SUBDIR = "tidehand-scans"
    private const val MAX_FILE_BYTES = 25L * 1024L * 1024L
    private const val MAX_SESSION_BYTES = 100L * 1024L * 1024L
  }
}
