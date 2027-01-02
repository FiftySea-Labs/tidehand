package com.fiftysea.tidehand.mobile.installer

import android.os.StatFs
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.min
import kotlin.math.roundToInt

data class CachedApkInspection(
  val state: String, // "none" | "partial" | "ready"
  val downloadedBytes: Long,
  val totalBytes: Long?,
  val pausedByUser: Boolean,
  val pausedReason: String?,
  val activeSource: String?,
  val updatedAt: Long?,
  val fileUri: String?,
)

data class ApkDownloadRequest(
  val version: String,
  val primaryUrl: String,
  val fallbackUrl: String?,
  val expectedSha256: String,
  val expectedSize: Long?,
)

data class ApkDownloadProgressEvent(
  val stage: String, // "downloading" | "paused" | "verifying" | "ready_to_install" | "failed"
  val version: String,
  val downloadedBytes: Long,
  val totalBytes: Long?,
  val bytesPerSecond: Long,
  val percent: Int?,
  val resumedFromBytes: Long,
  val activeSource: String,
  val failedOver: Boolean = false,
  val pauseReason: String? = null,
  val errorCode: String? = null,
  val fileUri: String? = null,
)

data class ApkDownloadOutcome(
  val ok: Boolean,
  val stage: String,
  val fileUri: String? = null,
  val code: String? = null,
  val downloadedBytes: Long = 0L,
  val totalBytes: Long? = null,
  val pauseReason: String? = null,
)

/**
 * Native Android resumable APK downloader with strict RFC 9110 Range/If-Range
 * validation, disk-space preflight, progress-aware retry, same-SHA-256
 * cross-origin failover, and streaming SHA-256 integrity verification.
 */
object ResumableApkDownloader {
  private const val BUFFER_BYTES = 64 * 1024
  private const val CONNECT_TIMEOUT_MS = 15_000
  private const val READ_TIMEOUT_MS = 60_000
  private const val MAX_REDIRECTS = 5
  private const val MAX_STALLED_PER_SOURCE = 2
  private const val MIN_DISK_HEADROOM_BYTES = 32L * 1024L * 1024L
  private const val STALE_MAX_AGE_MS = 7L * 24L * 60L * 60L * 1000L
  private const val META_FLUSH_INTERVAL_MS = 2_000L
  private const val PROGRESS_THROTTLE_MS = 250L

  private val SHA256_HEX_RE = Regex("^[0-9a-f]{64}$")
  private val CONTENT_RANGE_RE = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+)$", RegexOption.IGNORE_CASE)
  private val UNSATISFIABLE_RANGE_RE = Regex("^bytes\\s+\\*/(\\d+)$", RegexOption.IGNORE_CASE)
  private val SENSITIVE_HEADERS = setOf("authorization", "proxy-authorization", "cookie", "x-api-key")

  private val metaLock = Any()
  private val activeFlag = AtomicBoolean(false)
  private val pauseRequested = AtomicBoolean(false)
  private val pauseReasonRef = AtomicReference("user")
  private val cancelRequested = AtomicBoolean(false)
  private val cancelDeletePartial = AtomicBoolean(false)
  private val activeConnection = AtomicReference<HttpURLConnection?>(null)
  private val workerThreadRef = AtomicReference<Thread?>(null)
  private val disconnectExecutor = Executors.newSingleThreadExecutor()
  private val lastRequestRef = AtomicReference<ApkDownloadRequest?>(null)
  private val lastUpdatesDirRef = AtomicReference<File?>(null)

  @Volatile
  var onNotificationControl: ((action: String, inspection: CachedApkInspection?) -> Unit)? = null

  fun isDownloading(): Boolean = activeFlag.get()

  fun currentRequestVersion(): String = lastRequestRef.get()?.version.orEmpty()

  fun safeFilePrefix(version: String, sha256: String): String {
    val safeVersion = version
      .replace(Regex("[^a-zA-Z0-9._-]"), "_")
      .replace(Regex("^\\.+"), "")
      .take(32)
      .ifEmpty { "latest" }
    val safeHash = sha256.lowercase().replace(Regex("[^0-9a-f]"), "").take(12)
    return "tidehand-$safeVersion-$safeHash.apk"
  }

  fun computeFileSha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(BUFFER_BYTES)
    FileInputStream(file).use { input ->
      while (true) {
        val read = input.read(buffer)
        if (read <= 0) break
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  fun inspectCachedUpdate(
    updatesDir: File,
    version: String,
    expectedSha256: String,
    expectedSize: Long? = null,
  ): CachedApkInspection {
    val normalizedSha = expectedSha256.trim().lowercase()
    if (!SHA256_HEX_RE.matches(normalizedSha)) {
      return CachedApkInspection("none", 0L, expectedSize, false, null, null, null, null)
    }
    val baseName = safeFilePrefix(version, normalizedSha)
    val finalFile = File(updatesDir, baseName)
    val partFile = File(updatesDir, "$baseName.part")
    val metaFile = File(updatesDir, "$baseName.meta.json")

    if (finalFile.isFile && finalFile.length() > 0L) {
      val actualSha = runCatching { computeFileSha256Hex(finalFile) }.getOrNull()
      if (actualSha == normalizedSha) {
        partFile.delete()
        metaFile.delete()
        val len = finalFile.length()
        return CachedApkInspection(
          state = "ready",
          downloadedBytes = len,
          totalBytes = len,
          pausedByUser = false,
          pausedReason = null,
          activeSource = null,
          updatedAt = finalFile.lastModified(),
          fileUri = "file://${finalFile.canonicalPath}",
        )
      }
      finalFile.delete()
    }

    val meta = readMeta(metaFile)
    val partLen = if (partFile.isFile) partFile.length() else 0L
    if (
      meta == null ||
      partLen <= 0L ||
      meta.optString("version") != version ||
      meta.optString("expectedSha256") != normalizedSha
    ) {
      return CachedApkInspection("none", 0L, expectedSize, false, null, null, null, null)
    }
    val metaTotal = meta.optLong("totalBytes", 0L).takeIf { it > 0L }
    val resolvedTotal = expectedSize?.takeIf { it > 0L } ?: metaTotal
    if (resolvedTotal != null && partLen > resolvedTotal) {
      partFile.delete()
      metaFile.delete()
      return CachedApkInspection("none", 0L, resolvedTotal, false, null, null, null, null)
    }
    return CachedApkInspection(
      state = "partial",
      downloadedBytes = partLen,
      totalBytes = resolvedTotal,
      pausedByUser = meta.optBoolean("pausedByUser", false),
      pausedReason = meta.optString("pausedReason").ifBlank { null },
      activeSource = meta.optString("activeSource").ifBlank { "primary" },
      updatedAt = meta.optLong("updatedAt", 0L).takeIf { it > 0L },
      fileUri = null,
    )
  }

  fun requestPause(reason: String = "user"): CachedApkInspection? {
    pauseReasonRef.set(reason.ifBlank { "user" })
    pauseRequested.set(true)
    workerThreadRef.get()?.interrupt()
    val conn = activeConnection.get()
    if (conn != null) {
      // Offload disconnect off the Android main thread to avoid NetworkOnMainThreadException.
      disconnectExecutor.execute { runCatching { conn.disconnect() } }
    }
    val dir = lastUpdatesDirRef.get()
    val req = lastRequestRef.get()
    if (dir != null && req != null) {
      markPaused(dir, req, pauseReasonRef.get())
      return inspectCachedUpdate(dir, req.version, req.expectedSha256, req.expectedSize)
    }
    return null
  }

  fun requestCancel(deletePartial: Boolean, updatesDir: File? = null, version: String? = null, expectedSha256: String? = null): CachedApkInspection? {
    cancelDeletePartial.set(deletePartial)
    cancelRequested.set(true)
    workerThreadRef.get()?.interrupt()
    val conn = activeConnection.get()
    if (conn != null) {
      disconnectExecutor.execute { runCatching { conn.disconnect() } }
    }
    val targetDir = updatesDir ?: lastUpdatesDirRef.get()
    if (deletePartial && targetDir != null) {
      synchronized(metaLock) {
        if (version != null && expectedSha256 != null) {
          val base = safeFilePrefix(version, expectedSha256.trim().lowercase())
          File(targetDir, "$base.part").delete()
          File(targetDir, "$base.meta.json").delete()
        } else {
          targetDir.listFiles()?.forEach { f ->
            if (f.name.endsWith(".part") || f.name.endsWith(".meta.json") || f.name.endsWith(".tmp")) {
              f.delete()
            }
          }
        }
      }
      return null
    }
    val req = lastRequestRef.get()
    if (!deletePartial && targetDir != null && req != null) {
      return inspectCachedUpdate(targetDir, req.version, req.expectedSha256, req.expectedSize)
    }
    return null
  }

  fun downloadOrResume(
    updatesDir: File,
    request: ApkDownloadRequest,
    onEvent: (ApkDownloadProgressEvent) -> Unit,
  ): ApkDownloadOutcome {
    val normalizedSha = request.expectedSha256.trim().lowercase()
    if (!SHA256_HEX_RE.matches(normalizedSha)) {
      return ApkDownloadOutcome(false, "failed", code = "APK_VERIFY_FAILED")
    }
    if (!activeFlag.compareAndSet(false, true)) {
      return ApkDownloadOutcome(false, "failed", code = "INSTALL_IN_PROGRESS")
    }
    pauseRequested.set(false)
    pauseReasonRef.set("user")
    cancelRequested.set(false)
    cancelDeletePartial.set(false)
    workerThreadRef.set(Thread.currentThread())
    lastRequestRef.set(request.copy(expectedSha256 = normalizedSha))
    lastUpdatesDirRef.set(updatesDir)

    try {
      updatesDir.mkdirs()
      val baseName = safeFilePrefix(request.version, normalizedSha)
      val finalFile = File(updatesDir, baseName)
      val partFile = File(updatesDir, "$baseName.part")
      val metaFile = File(updatesDir, "$baseName.meta.json")
      pruneStaleArtifacts(updatesDir, baseName)

      // 1. Reuse already verified APK without any network traffic.
      val initial = inspectCachedUpdate(updatesDir, request.version, normalizedSha, request.expectedSize)
      if (initial.state == "ready" && initial.fileUri != null) {
        onEvent(
          ApkDownloadProgressEvent(
            stage = "ready_to_install",
            version = request.version,
            downloadedBytes = initial.downloadedBytes,
            totalBytes = initial.totalBytes,
            bytesPerSecond = 0L,
            percent = 100,
            resumedFromBytes = initial.downloadedBytes,
            activeSource = "cache",
            fileUri = initial.fileUri,
          ),
        )
        return ApkDownloadOutcome(
          ok = true,
          stage = "ready_to_install",
          fileUri = initial.fileUri,
          downloadedBytes = initial.downloadedBytes,
          totalBytes = initial.totalBytes,
        )
      }

      if (initial.state == "none" && partFile.exists()) {
        partFile.delete()
        metaFile.delete()
      }

      val existingMeta = readMeta(metaFile)
      var activeSource = initial.activeSource ?: "primary"
      var etag: String? = existingMeta?.optString("etag")?.takeIf { isStrongEtag(it) }
      var totalBytes: Long? = initial.totalBytes
      val resumedFromBytes = initial.downloadedBytes

      // 2. Disk-space preflight check before transferring.
      if (totalBytes != null && totalBytes > 0L) {
        val remaining = (totalBytes - resumedFromBytes).coerceAtLeast(0L)
        val available = runCatching { StatFs(updatesDir.path).availableBytes }.getOrNull()
        if (available != null && available < remaining + MIN_DISK_HEADROOM_BYTES) {
          saveMeta(metaFile, request, normalizedSha, activeSource, etag, totalBytes, resumedFromBytes, false, "disk_full")
          onEvent(
            ApkDownloadProgressEvent(
              stage = "paused",
              version = request.version,
              downloadedBytes = resumedFromBytes,
              totalBytes = totalBytes,
              bytesPerSecond = 0L,
              percent = computePercent(resumedFromBytes, totalBytes),
              resumedFromBytes = resumedFromBytes,
              activeSource = activeSource,
              pauseReason = "disk_full",
              errorCode = "APK_DISK_FULL",
            ),
          )
          return ApkDownloadOutcome(
            ok = false,
            stage = "paused",
            code = "APK_DISK_FULL",
            downloadedBytes = resumedFromBytes,
            totalBytes = totalBytes,
            pauseReason = "disk_full",
          )
        }
      }

      val baseSources = buildList {
        add("primary" to request.primaryUrl)
        val fb = request.fallbackUrl?.trim()
        if (!fb.isNullOrEmpty() && fb != request.primaryUrl) {
          add("fallback" to fb)
        }
      }
      val startIdx = baseSources.indexOfFirst { it.first == activeSource }
      // Rotate source order around activeSource so resuming from fallback can still fail back to primary.
      val sources = if (startIdx > 0) baseSources.drop(startIdx) + baseSources.take(startIdx) else baseSources
      var sourceIdx = 0
      var completed = totalBytes != null && totalBytes > 0L && partFile.isFile && partFile.length() == totalBytes

      while (!completed && sourceIdx < sources.size) {
        val (sourceKind, sourceUrl) = sources[sourceIdx]
        val isFailedOver = baseSources.size > 1 && sourceKind != "primary"
        var stalledAttempts = 0
        var retried416 = false

        while (!completed) {
          if (pauseRequested.get() || cancelRequested.get()) {
            val saved = if (partFile.isFile) partFile.length() else 0L
            if (cancelRequested.get() && cancelDeletePartial.get()) {
              synchronized(metaLock) {
                partFile.delete()
                metaFile.delete()
              }
              return ApkDownloadOutcome(false, "failed", code = "APK_DOWNLOAD_CANCELLED", downloadedBytes = 0L, totalBytes = totalBytes)
            }
            val effectiveReason = pauseReasonRef.get().ifBlank { "user" }
            saveMeta(metaFile, request, normalizedSha, sourceKind, etag, totalBytes, saved, effectiveReason == "user", effectiveReason)
            onEvent(
              ApkDownloadProgressEvent(
                stage = "paused",
                version = request.version,
                downloadedBytes = saved,
                totalBytes = totalBytes,
                bytesPerSecond = 0L,
                percent = computePercent(saved, totalBytes),
                resumedFromBytes = resumedFromBytes,
                activeSource = sourceKind,
                failedOver = isFailedOver,
                pauseReason = effectiveReason,
              ),
            )
            return ApkDownloadOutcome(
              ok = false,
              stage = "paused",
              code = "APK_DOWNLOAD_PAUSED",
              downloadedBytes = saved,
              totalBytes = totalBytes,
              pauseReason = effectiveReason,
            )
          }

          val beforeBytes = if (partFile.isFile) partFile.length() else 0L
          if (totalBytes != null && totalBytes > 0L && beforeBytes == totalBytes) {
            completed = true
            break
          }
          if (totalBytes != null && totalBytes > 0L && beforeBytes > totalBytes) {
            partFile.delete()
            etag = null
          }

          val offset = if (partFile.isFile) partFile.length() else 0L
          var connection: HttpURLConnection? = null
          try {
            val extraHeaders = mutableMapOf("Accept-Encoding" to "identity")
            if (offset > 0L) {
              extraHeaders["Range"] = "bytes=$offset-"
              val currentEtag = etag
              if (activeSource == sourceKind && currentEtag != null && isStrongEtag(currentEtag)) {
                extraHeaders["If-Range"] = currentEtag
              }
            }

            connection = openSafeHttpsConnection(sourceUrl, extraHeaders)
            activeConnection.set(connection)
            val status = connection.responseCode

            if (status == 416 && offset > 0L) {
              val serverTotal = parseUnsatisfiableTotal(connection.getHeaderField("Content-Range"))
              connection.disconnect()
              if ((serverTotal != null && serverTotal == offset) || (totalBytes != null && totalBytes == offset)) {
                if (serverTotal != null) totalBytes = serverTotal
                completed = true
                break
              }
              if (!retried416) {
                retried416 = true
                partFile.delete()
                etag = null
                saveMeta(metaFile, request, normalizedSha, sourceKind, null, totalBytes, 0L, false, null)
                continue
              }
              break
            }

            if (status != 200 && status != 206) {
              connection.disconnect()
              val permanent4xx = status in 400..499 && status != 408 && status != 429
              if (permanent4xx) break
              throw IOException("HTTP $status")
            }

            val append: Boolean
            val resolvedTotal: Long?
            val expectedTotalForRange = request.expectedSize?.takeIf { it > 0L } ?: totalBytes?.takeIf { it > 0L }
            if (status == 206) {
              if (offset <= 0L) throw IOException("Unexpected 206 without Range")
              val cr = parseContentRange(connection.getHeaderField("Content-Range"))
                ?: throw IOException("Invalid Content-Range header")
              if (cr.first != offset) throw IOException("Content-Range start mismatch")
              if (expectedTotalForRange != null && cr.third != expectedTotalForRange) {
                throw IOException("Content-Range total mismatch")
              }
              append = true
              resolvedTotal = cr.third
            } else {
              val contentLen = connection.contentLengthLong.takeIf { it > 0L }
              if (request.expectedSize != null && request.expectedSize > 0L && contentLen != null && contentLen != request.expectedSize) {
                throw IOException("Content-Length mismatch")
              }
              append = false
              resolvedTotal = contentLen ?: totalBytes
            }

            if (resolvedTotal != null && resolvedTotal > 0L) totalBytes = resolvedTotal
            val responseEtag = connection.getHeaderField("ETag")?.trim()?.takeIf { isStrongEtag(it) }
            etag = responseEtag
            activeSource = sourceKind

            var written = if (append) offset else 0L
            saveMeta(metaFile, request, normalizedSha, sourceKind, etag, totalBytes, written, false, null)

            var lastEmitAt = 0L
            var lastMetaAt = System.currentTimeMillis()
            var lastSpeedAt = System.currentTimeMillis()
            var lastSpeedBytes = written
            var currentSpeed = 0L

            onEvent(
              ApkDownloadProgressEvent(
                stage = "downloading",
                version = request.version,
                downloadedBytes = written,
                totalBytes = totalBytes,
                bytesPerSecond = 0L,
                percent = computePercent(written, totalBytes),
                resumedFromBytes = resumedFromBytes,
                activeSource = sourceKind,
                failedOver = isFailedOver,
              ),
            )

            val buffer = ByteArray(BUFFER_BYTES)
            connection.inputStream.use { input ->
              FileOutputStream(partFile, append).use { output ->
                while (true) {
                  if (pauseRequested.get() || cancelRequested.get()) {
                    output.flush()
                    break
                  }
                  val read = input.read(buffer)
                  if (read <= 0) break
                  val expectedLimit = totalBytes
                  if (expectedLimit != null && expectedLimit > 0L && written + read > expectedLimit) {
                    throw IOException("Response exceeded expected size")
                  }
                  output.write(buffer, 0, read)
                  written += read

                  val nowMs = System.currentTimeMillis()
                  val dt = nowMs - lastSpeedAt
                  if (dt >= PROGRESS_THROTTLE_MS) {
                    currentSpeed = (((written - lastSpeedBytes) * 1000L) / dt).coerceAtLeast(0L)
                    lastSpeedAt = nowMs
                    lastSpeedBytes = written
                  }
                  if (nowMs - lastEmitAt >= PROGRESS_THROTTLE_MS) {
                    lastEmitAt = nowMs
                    onEvent(
                      ApkDownloadProgressEvent(
                        stage = "downloading",
                        version = request.version,
                        downloadedBytes = written,
                        totalBytes = totalBytes,
                        bytesPerSecond = currentSpeed,
                        percent = computePercent(written, totalBytes),
                        resumedFromBytes = resumedFromBytes,
                        activeSource = sourceKind,
                        failedOver = isFailedOver,
                      ),
                    )
                  }
                  if (nowMs - lastMetaAt >= META_FLUSH_INTERVAL_MS) {
                    saveMeta(metaFile, request, normalizedSha, sourceKind, etag, totalBytes, written, false, null)
                    lastMetaAt = nowMs
                  }
                }
                output.flush()
              }
            }

            if (pauseRequested.get() || cancelRequested.get()) {
              continue
            }

            val finalPartLen = if (partFile.isFile) partFile.length() else 0L
            saveMeta(metaFile, request, normalizedSha, sourceKind, etag, totalBytes, finalPartLen, false, null)
            val expectedLimit = totalBytes
            if (expectedLimit != null && expectedLimit > 0L && finalPartLen < expectedLimit) {
              throw IOException("Incomplete stream: $finalPartLen / $expectedLimit")
            }
            if (totalBytes == null || totalBytes <= 0L) totalBytes = finalPartLen
            completed = true
          } catch (error: Exception) {
            if (pauseRequested.get() || cancelRequested.get()) {
              continue
            }
            val afterBytes = if (partFile.isFile) partFile.length() else 0L
            val isDiskFull = error.message?.contains("ENOSPC", ignoreCase = true) == true ||
              error.message?.contains("No space left", ignoreCase = true) == true
            if (isDiskFull) {
              saveMeta(metaFile, request, normalizedSha, sourceKind, etag, totalBytes, afterBytes, false, "disk_full")
              onEvent(
                ApkDownloadProgressEvent(
                  stage = "paused",
                  version = request.version,
                  downloadedBytes = afterBytes,
                  totalBytes = totalBytes,
                  bytesPerSecond = 0L,
                  percent = computePercent(afterBytes, totalBytes),
                  resumedFromBytes = resumedFromBytes,
                  activeSource = sourceKind,
                  pauseReason = "disk_full",
                  errorCode = "APK_DISK_FULL",
                ),
              )
              return ApkDownloadOutcome(
                ok = false,
                stage = "paused",
                code = "APK_DISK_FULL",
                downloadedBytes = afterBytes,
                totalBytes = totalBytes,
                pauseReason = "disk_full",
              )
            }

            if (error.message?.contains("exceeded expected size") == true || error.message?.contains("Content-Range") == true) {
              partFile.delete()
              etag = null
            }
            val preserved = if (partFile.isFile) partFile.length() else 0L
            saveMeta(metaFile, request, normalizedSha, sourceKind, etag, totalBytes, preserved, false, "network")

            if (preserved > beforeBytes) {
              stalledAttempts = 0
            } else {
              stalledAttempts += 1
            }
            if (stalledAttempts >= MAX_STALLED_PER_SOURCE) {
              break
            }
            val shift = (stalledAttempts - 1).coerceAtLeast(0)
            val backoffMs = min(1500L * (1L shl shift), 6_000L)
            try {
              Thread.sleep(backoffMs)
            } catch (_: InterruptedException) {
              Thread.interrupted()
              if (pauseRequested.get() || cancelRequested.get()) {
                continue
              }
              break
            }
          } finally {
            activeConnection.compareAndSet(connection, null)
            runCatching { connection?.disconnect() }
          }
        }

        if (!completed) {
          sourceIdx += 1
          if (sourceIdx < sources.size) {
            // Preserve .part bytes across failover; drop previous origin ETag.
            etag = null
            activeSource = sources[sourceIdx].first
            val preserved = if (partFile.isFile) partFile.length() else 0L
            saveMeta(metaFile, request, normalizedSha, activeSource, null, totalBytes, preserved, false, null)
          }
        }
      }

      if (!completed) {
        val saved = if (partFile.isFile) partFile.length() else 0L
        saveMeta(metaFile, request, normalizedSha, activeSource, etag, totalBytes, saved, false, "network")
        onEvent(
          ApkDownloadProgressEvent(
            stage = "paused",
            version = request.version,
            downloadedBytes = saved,
            totalBytes = totalBytes,
            bytesPerSecond = 0L,
            percent = computePercent(saved, totalBytes),
            resumedFromBytes = resumedFromBytes,
            activeSource = activeSource,
            pauseReason = "network",
            errorCode = "APK_DOWNLOAD_INTERRUPTED",
          ),
        )
        return ApkDownloadOutcome(
          ok = false,
          stage = "paused",
          code = if (saved > 0L) "APK_DOWNLOAD_INTERRUPTED" else "APK_DOWNLOAD_FAILED",
          downloadedBytes = saved,
          totalBytes = totalBytes,
          pauseReason = "network",
        )
      }

      // 3. Full-file streaming SHA-256 verification before promoting `.part` -> `.apk`.
      onEvent(
        ApkDownloadProgressEvent(
          stage = "verifying",
          version = request.version,
          downloadedBytes = totalBytes ?: partFile.length(),
          totalBytes = totalBytes ?: partFile.length(),
          bytesPerSecond = 0L,
          percent = 100,
          resumedFromBytes = resumedFromBytes,
          activeSource = activeSource,
        ),
      )

      val actualSha = computeFileSha256Hex(partFile)
      if (actualSha != normalizedSha) {
        partFile.delete()
        metaFile.delete()
        onEvent(
          ApkDownloadProgressEvent(
            stage = "failed",
            version = request.version,
            downloadedBytes = 0L,
            totalBytes = totalBytes,
            bytesPerSecond = 0L,
            percent = null,
            resumedFromBytes = 0L,
            activeSource = activeSource,
            errorCode = "APK_CHECKSUM_MISMATCH",
          ),
        )
        return ApkDownloadOutcome(false, "failed", code = "APK_CHECKSUM_MISMATCH")
      }

      if (finalFile.exists()) finalFile.delete()
      if (!partFile.renameTo(finalFile)) {
        partFile.copyTo(finalFile, overwrite = true)
        partFile.delete()
      }
      metaFile.delete()

      val finalUri = "file://${finalFile.canonicalPath}"
      val finalLen = finalFile.length()
      onEvent(
        ApkDownloadProgressEvent(
          stage = "ready_to_install",
          version = request.version,
          downloadedBytes = finalLen,
          totalBytes = finalLen,
          bytesPerSecond = 0L,
          percent = 100,
          resumedFromBytes = resumedFromBytes,
          activeSource = activeSource,
          fileUri = finalUri,
        ),
      )
      return ApkDownloadOutcome(
        ok = true,
        stage = "ready_to_install",
        fileUri = finalUri,
        downloadedBytes = finalLen,
        totalBytes = finalLen,
      )
    } finally {
      Thread.interrupted()
      workerThreadRef.set(null)
      activeConnection.set(null)
      activeFlag.set(false)
    }
  }

  private fun openSafeHttpsConnection(initialUrl: String, initialHeaders: Map<String, String>): HttpURLConnection {
    var currentUrl = validateHttpsUrl(initialUrl)
    var headers = initialHeaders.toMutableMap()
    for (hop in 0..MAX_REDIRECTS) {
      val conn = (currentUrl.openConnection() as HttpURLConnection).apply {
        requestMethod = "GET"
        instanceFollowRedirects = false
        connectTimeout = CONNECT_TIMEOUT_MS
        readTimeout = READ_TIMEOUT_MS
        useCaches = false
        headers.forEach { (k, v) -> setRequestProperty(k, v) }
      }
      val status = conn.responseCode
      if (status !in setOf(301, 302, 303, 307, 308)) {
        return conn
      }
      val location = conn.getHeaderField("Location")
      conn.disconnect()
      if (location.isNullOrBlank() || hop == MAX_REDIRECTS) {
        throw IOException("Invalid or excessive redirects ($status)")
      }
      val nextUrl = validateHttpsUrl(URL(currentUrl, location).toString())
      if (nextUrl.host.lowercase() != currentUrl.host.lowercase() || nextUrl.port != currentUrl.port) {
        headers = headers.filterKeys { it.lowercase() !in SENSITIVE_HEADERS }.toMutableMap()
      }
      currentUrl = nextUrl
    }
    throw IOException("Redirect limit exceeded")
  }

  private fun validateHttpsUrl(raw: String): URL {
    val parsed = URL(raw)
    if (parsed.protocol != "https") throw IOException("Only HTTPS update URLs are permitted")
    if (!parsed.userInfo.isNullOrEmpty()) throw IOException("Credentials in update URLs are not permitted")
    return parsed
  }

  private fun isStrongEtag(raw: String?): Boolean {
    if (raw.isNullOrBlank()) return false
    val trimmed = raw.trim()
    return trimmed.length <= 512 && !trimmed.startsWith("W/", ignoreCase = true)
  }

  private fun parseContentRange(header: String?): Triple<Long, Long, Long>? {
    if (header.isNullOrBlank()) return null
    val match = CONTENT_RANGE_RE.matchEntire(header.trim()) ?: return null
    val start = match.groupValues[1].toLongOrNull() ?: return null
    val end = match.groupValues[2].toLongOrNull() ?: return null
    val total = match.groupValues[3].toLongOrNull() ?: return null
    if (start < 0L || end < start || total <= end) return null
    return Triple(start, end, total)
  }

  private fun parseUnsatisfiableTotal(header: String?): Long? {
    if (header.isNullOrBlank()) return null
    val match = UNSATISFIABLE_RANGE_RE.matchEntire(header.trim()) ?: return null
    return match.groupValues[1].toLongOrNull()?.takeIf { it > 0L }
  }

  private fun computePercent(downloaded: Long, total: Long?): Int? {
    if (total == null || total <= 0L) return null
    return ((downloaded.toDouble() / total.toDouble()) * 100.0).roundToInt().coerceIn(0, 100)
  }

  private fun readMeta(metaFile: File): JSONObject? = synchronized(metaLock) {
    if (!metaFile.isFile) return null
    return runCatching { JSONObject(metaFile.readText(Charsets.UTF_8)) }.getOrNull()
  }

  private fun saveMeta(
    metaFile: File,
    request: ApkDownloadRequest,
    normalizedSha: String,
    activeSource: String,
    etag: String?,
    totalBytes: Long?,
    downloadedBytes: Long,
    pausedByUser: Boolean,
    pausedReason: String?,
  ) = synchronized(metaLock) {
    runCatching {
      val json = JSONObject().apply {
        put("schemaVersion", 1)
        put("version", request.version)
        put("expectedSha256", normalizedSha)
        put("primaryUrl", request.primaryUrl)
        if (!request.fallbackUrl.isNullOrBlank()) put("fallbackUrl", request.fallbackUrl)
        put("activeSource", activeSource)
        if (!etag.isNullOrBlank()) put("etag", etag)
        if (totalBytes != null && totalBytes > 0L) put("totalBytes", totalBytes)
        put("downloadedBytes", downloadedBytes)
        put("pausedByUser", pausedByUser)
        if (!pausedReason.isNullOrBlank()) put("pausedReason", pausedReason)
        put("updatedAt", System.currentTimeMillis())
      }
      val tmp = File(metaFile.parentFile, "${metaFile.name}.tmp")
      tmp.writeText(json.toString(), Charsets.UTF_8)
      if (!tmp.renameTo(metaFile)) {
        tmp.copyTo(metaFile, overwrite = true)
        tmp.delete()
      }
    }
  }

  private fun markPaused(updatesDir: File, request: ApkDownloadRequest, reason: String) = synchronized(metaLock) {
    val baseName = safeFilePrefix(request.version, request.expectedSha256.trim().lowercase())
    val partFile = File(updatesDir, "$baseName.part")
    val metaFile = File(updatesDir, "$baseName.meta.json")
    val existing = readMeta(metaFile) ?: return
    val actualLen = if (partFile.isFile) partFile.length() else existing.optLong("downloadedBytes", 0L)
    existing.put("downloadedBytes", actualLen)
    existing.put("pausedByUser", reason == "user")
    existing.put("pausedReason", reason)
    existing.put("updatedAt", System.currentTimeMillis())
    runCatching {
      val tmp = File(updatesDir, "${metaFile.name}.tmp")
      tmp.writeText(existing.toString(), Charsets.UTF_8)
      if (!tmp.renameTo(metaFile)) {
        tmp.copyTo(metaFile, overwrite = true)
        tmp.delete()
      }
    }
  }

  private fun pruneStaleArtifacts(updatesDir: File, keepBaseName: String) {
    val nowMs = System.currentTimeMillis()
    val keepSet = setOf(keepBaseName, "$keepBaseName.part", "$keepBaseName.meta.json")
    updatesDir.listFiles()?.forEach { file ->
      val isManaged = file.name.endsWith(".apk") ||
        file.name.endsWith(".apk.part") ||
        file.name.endsWith(".apk.meta.json") ||
        file.name.endsWith(".tmp")
      if (!isManaged) return@forEach
      val expired = nowMs - file.lastModified() > STALE_MAX_AGE_MS
      if (file.name !in keepSet || (expired && file.name != keepBaseName)) {
        file.delete()
      }
    }
  }
}
