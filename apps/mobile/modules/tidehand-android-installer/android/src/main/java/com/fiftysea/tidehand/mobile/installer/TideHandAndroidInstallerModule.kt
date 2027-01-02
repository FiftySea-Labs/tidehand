package com.fiftysea.tidehand.mobile.installer

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors

class TideHandUpdateFileProvider : FileProvider()

/**
 * Native Android bridge for:
 * 1. Detecting Google Play Services (GMS) availability on domestic Android ROMs;
 * 2. Controlling the silent non-GMS foreground keepalive service;
 * 3. Verifying SHA-256, package identity, version monotonicity, and invoking the
 *    system APK installer via a strictly confined FileProvider.
 */
class TideHandAndroidInstallerModule : Module() {
  private val permissionLock = Any()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val downloadExecutor = Executors.newSingleThreadExecutor()
  private var permissionPromise: Promise? = null
  private var permissionSettingsBackgrounded = false
  private var pendingCancelSettlement: Runnable? = null
  private val permissionRequestCode = 49173
  private val prematureCancelGraceMs = 600L

  override fun definition() = ModuleDefinition {
    Name("TideHandAndroidInstaller")

    Events("onApkDownloadEvent")

    Function("isGooglePlayServicesAvailable") {
      val context = appContext.reactContext ?: return@Function false
      try {
        val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          context.packageManager.getPackageInfo(
            "com.google.android.gms",
            PackageManager.PackageInfoFlags.of(0),
          )
        } else {
          @Suppress("DEPRECATION")
          context.packageManager.getPackageInfo("com.google.android.gms", 0)
        }
        info.applicationInfo?.enabled == true
      } catch (_: Exception) {
        false
      }
    }

    Function("isInstallerSupported") {
      declaresInstallPermission()
    }

    Function("isKeepaliveRunning") {
      TideHandKeepaliveService.isRunning.get()
    }

    AsyncFunction("startKeepaliveService") { title: String, body: String ->
      val context = requireNotNull(appContext.reactContext)
      TideHandKeepaliveService.start(context, title, body)
      true
    }

    AsyncFunction("stopKeepaliveService") {
      val context = requireNotNull(appContext.reactContext)
      TideHandKeepaliveService.stop(context)
      true
    }

    AsyncFunction("hasInstallPermission") {
      declaresInstallPermission() && canInstall()
    }

    AsyncFunction("requestInstallPermission") { promise: Promise ->
      when {
        !declaresInstallPermission() -> promise.resolve(false)
        canInstall() -> promise.resolve(true)
        else -> {
          val busy = synchronized(permissionLock) {
            if (permissionPromise != null) {
              true
            } else {
              clearPendingCancelSettlementLocked()
              permissionPromise = promise
              permissionSettingsBackgrounded = false
              false
            }
          }
          if (busy) {
            promise.reject("ERR_INSTALL_BUSY", "Permission request already open", null)
          } else {
            try {
              val activity = requireNotNull(appContext.currentActivity)
              val packageIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}"),
              )
              try {
                activity.startActivityForResult(packageIntent, permissionRequestCode)
              } catch (_: ActivityNotFoundException) {
                // Fallback for OEM ROMs that reject the package-scoped unknown-sources URI.
                activity.startActivityForResult(
                  Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES),
                  permissionRequestCode,
                )
              }
            } catch (error: Exception) {
              synchronized(permissionLock) {
                clearPendingCancelSettlementLocked()
                permissionPromise = null
                permissionSettingsBackgrounded = false
              }
              promise.reject("ERR_INSTALL_PERMISSION", "Unable to open install settings", error)
            }
          }
        }
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityEntersBackground {
      synchronized(permissionLock) {
        if (permissionPromise != null) {
          permissionSettingsBackgrounded = true
          // Settings actually moved to the foreground; wait for OnActivityEntersForeground
          // instead of settling prematurely on a singleTask RESULT_CANCELED callback.
          clearPendingCancelSettlementLocked()
        }
      }
    }

    OnActivityEntersForeground {
      // Recover when OEM Settings launches in a separate task or the user returns via Home/Recents
      // without delivering OnActivityResult.
      val shouldSettle = synchronized(permissionLock) {
        permissionPromise != null && permissionSettingsBackgrounded
      }
      if (shouldSettle) {
        settlePermissionPromise(canInstall())
      }
    }

    OnActivityResult { _, result ->
      if (result.requestCode == permissionRequestCode) {
        val granted = canInstall()
        val settleImmediately = synchronized(permissionLock) {
          if (permissionPromise == null) {
            false
          } else if (granted || permissionSettingsBackgrounded) {
            true
          } else {
            // OEM singleTask Settings activities may emit RESULT_CANCELED before onPause().
            // Defer briefly so OnActivityEntersBackground can take over if Settings is opening.
            clearPendingCancelSettlementLocked()
            val deferred = Runnable {
              val stillNotBackgrounded = synchronized(permissionLock) {
                pendingCancelSettlement = null
                permissionPromise != null && !permissionSettingsBackgrounded
              }
              if (stillNotBackgrounded) {
                settlePermissionPromise(canInstall())
              }
            }
            pendingCancelSettlement = deferred
            mainHandler.postDelayed(deferred, prematureCancelGraceMs)
            false
          }
        }
        if (settleImmediately) {
          settlePermissionPromise(granted)
        }
      }
    }

    OnCreate {
      ResumableApkDownloader.onNotificationControl = { action, inspected ->
        if (action == "pause" || action == "cancel") {
          val total = inspected?.totalBytes
          val dl = inspected?.downloadedBytes ?: 0L
          val pct = if (total != null && total > 0L) ((dl * 100L) / total).toInt().coerceIn(0, 100) else null
          sendEvent(
            "onApkDownloadEvent",
            mapOf(
              "stage" to "paused",
              "version" to ResumableApkDownloader.currentRequestVersion(),
              "downloadedBytes" to dl.toDouble(),
              "totalBytes" to total?.toDouble(),
              "bytesPerSecond" to 0.0,
              "percent" to pct,
              "resumedFromBytes" to dl.toDouble(),
              "activeSource" to (inspected?.activeSource ?: "primary"),
              "failedOver" to false,
              "pauseReason" to "user",
              "errorCode" to null,
              "fileUri" to null,
            ),
          )
        }
      }
    }

    OnDestroy {
      ResumableApkDownloader.onNotificationControl = null
      val pending = synchronized(permissionLock) {
        clearPendingCancelSettlementLocked()
        val current = permissionPromise
        permissionPromise = null
        permissionSettingsBackgrounded = false
        current
      }
      pending?.reject("ERR_INSTALL_CLOSED", "Installer activity closed", null)
    }

    AsyncFunction("inspectCachedApkUpdate") { version: String, expectedSha256: String, expectedSize: Double? ->
      val context = requireNotNull(appContext.reactContext)
      if (!declaresInstallPermission()) {
        return@AsyncFunction mapOf(
          "state" to "none",
          "downloadedBytes" to 0.0,
          "totalBytes" to null,
          "pausedByUser" to false,
          "pausedReason" to null,
          "activeSource" to null,
          "updatedAt" to null,
          "fileUri" to null,
        )
      }
      val updatesDir = File(context.cacheDir, "tidehand-updates")
      val inspected = ResumableApkDownloader.inspectCachedUpdate(
        updatesDir = updatesDir,
        version = version,
        expectedSha256 = expectedSha256,
        expectedSize = expectedSize?.toLong()?.takeIf { it > 0L },
      )
      mapOf(
        "state" to inspected.state,
        "downloadedBytes" to inspected.downloadedBytes.toDouble(),
        "totalBytes" to inspected.totalBytes?.toDouble(),
        "pausedByUser" to inspected.pausedByUser,
        "pausedReason" to inspected.pausedReason,
        "activeSource" to inspected.activeSource,
        "updatedAt" to inspected.updatedAt?.toDouble(),
        "fileUri" to inspected.fileUri,
      )
    }

    AsyncFunction("startOrResumeApkDownload") { options: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      if (context == null || !declaresInstallPermission()) {
        promise.resolve(mapOf("ok" to false, "stage" to "failed", "code" to "INSTALLER_UNSUPPORTED"))
        return@AsyncFunction
      }
      val version = (options["version"] as? String)?.trim().orEmpty()
      val primaryUrl = (options["primaryUrl"] as? String)?.trim().orEmpty()
      val fallbackUrl = (options["fallbackUrl"] as? String)?.trim()?.ifEmpty { null }
      val expectedSha256 = (options["expectedSha256"] as? String)?.trim().orEmpty()
      val expectedSize = (options["expectedSize"] as? Number)?.toLong()?.takeIf { it > 0L }
      val notificationTitle = (options["notificationTitle"] as? String)?.ifBlank { null }
        ?: "TideHand v$version"
      val pauseLabel = (options["pauseLabel"] as? String)?.ifBlank { null } ?: "Pause"
      val cancelLabel = (options["cancelLabel"] as? String)?.ifBlank { null } ?: "Cancel"

      if (version.isEmpty() || primaryUrl.isEmpty() || expectedSha256.isEmpty()) {
        promise.resolve(mapOf("ok" to false, "stage" to "failed", "code" to "APK_VERIFY_FAILED"))
        return@AsyncFunction
      }

      val updatesDir = File(context.cacheDir, "tidehand-updates")
      downloadExecutor.execute {
        try {
          val outcome = ResumableApkDownloader.downloadOrResume(
            updatesDir = updatesDir,
            request = ApkDownloadRequest(
              version = version,
              primaryUrl = primaryUrl,
              fallbackUrl = fallbackUrl,
              expectedSha256 = expectedSha256,
              expectedSize = expectedSize,
            ),
            onEvent = { ev ->
              if (ev.stage == "downloading") {
                val body = formatNotificationProgressBody(ev.downloadedBytes, ev.totalBytes, ev.bytesPerSecond)
                TideHandUpdateDownloadService.startOrUpdate(
                  context = context,
                  title = notificationTitle,
                  body = body,
                  percent = ev.percent,
                  pauseLabel = pauseLabel,
                  cancelLabel = cancelLabel,
                )
              } else {
                TideHandUpdateDownloadService.stop(context)
              }
              sendEvent(
                "onApkDownloadEvent",
                mapOf(
                  "stage" to ev.stage,
                  "version" to ev.version,
                  "downloadedBytes" to ev.downloadedBytes.toDouble(),
                  "totalBytes" to ev.totalBytes?.toDouble(),
                  "bytesPerSecond" to ev.bytesPerSecond.toDouble(),
                  "percent" to ev.percent,
                  "resumedFromBytes" to ev.resumedFromBytes.toDouble(),
                  "activeSource" to ev.activeSource,
                  "failedOver" to ev.failedOver,
                  "pauseReason" to ev.pauseReason,
                  "errorCode" to ev.errorCode,
                  "fileUri" to ev.fileUri,
                ),
              )
            },
          )
          TideHandUpdateDownloadService.stop(context)
          promise.resolve(
            mapOf(
              "ok" to outcome.ok,
              "stage" to outcome.stage,
              "fileUri" to outcome.fileUri,
              "code" to outcome.code,
              "downloadedBytes" to outcome.downloadedBytes.toDouble(),
              "totalBytes" to outcome.totalBytes?.toDouble(),
              "pauseReason" to outcome.pauseReason,
            ),
          )
        } catch (error: Exception) {
          TideHandUpdateDownloadService.stop(context)
          promise.resolve(
            mapOf(
              "ok" to false,
              "stage" to "failed",
              "code" to "APK_DOWNLOAD_FAILED",
            ),
          )
        }
      }
    }

    AsyncFunction("pauseApkDownload") { reason: String? ->
      val context = appContext.reactContext
      if (context != null) TideHandUpdateDownloadService.stop(context)
      val inspected = ResumableApkDownloader.requestPause(reason?.ifBlank { null } ?: "user")
      mapOf(
        "paused" to true,
        "downloadedBytes" to (inspected?.downloadedBytes?.toDouble() ?: 0.0),
        "totalBytes" to inspected?.totalBytes?.toDouble(),
      )
    }

    AsyncFunction("cancelApkDownload") { deletePartial: Boolean, version: String?, expectedSha256: String? ->
      val context = appContext.reactContext
      val updatesDir = context?.let { File(it.cacheDir, "tidehand-updates") }
      if (context != null) TideHandUpdateDownloadService.stop(context)
      ResumableApkDownloader.requestCancel(deletePartial, updatesDir, version, expectedSha256)
      true
    }

    AsyncFunction("verifyAndInstallApk") { fileUri: String, expectedVersion: String, expectedSha256: String ->
      val context = requireNotNull(appContext.reactContext)
      require(declaresInstallPermission() && canInstall()) { "Install permission not granted" }

      val uri = Uri.parse(fileUri)
      require(uri.scheme == "file") { "Expected a local file URI" }
      val file = File(requireNotNull(uri.path)).canonicalFile
      val allowedDir = File(context.cacheDir, "tidehand-updates").canonicalFile
      require(file.parentFile == allowedDir && file.extension == "apk" && file.isFile) {
        "APK path must reside inside cacheDir/tidehand-updates"
      }

      val normalizedExpectedSha = expectedSha256.trim().lowercase()
      require(normalizedExpectedSha.length == 64 && normalizedExpectedSha.all { it in '0'..'9' || it in 'a'..'f' }) {
        "Expected valid 64-char SHA-256 hex digest"
      }
      val actualSha = computeFileSha256Hex(file)
      require(actualSha == normalizedExpectedSha) { "APK SHA-256 digest mismatch" }

      val pm = context.packageManager
      @Suppress("DEPRECATION")
      val archive = requireNotNull(pm.getPackageArchiveInfo(file.path, 0)) { "Invalid APK archive" }
      require(archive.packageName == context.packageName) { "APK packageName mismatch" }
      require(archive.versionName == expectedVersion) { "APK versionName mismatch" }

      @Suppress("DEPRECATION")
      val installed = pm.getPackageInfo(context.packageName, 0)
      val newer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        archive.longVersionCode > installed.longVersionCode
      } else {
        @Suppress("DEPRECATION")
        (archive.versionCode > installed.versionCode)
      }
      require(newer) { "APK build is not newer than installed version" }

      val contentUri = FileProvider.getUriForFile(context, "${context.packageName}.tidehand.updates", file)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, "application/vnd.android.package-archive")
        clipData = ClipData.newRawUri("tidehand-update", contentUri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
    }
  }

  private fun clearPendingCancelSettlementLocked() {
    pendingCancelSettlement?.let { mainHandler.removeCallbacks(it) }
    pendingCancelSettlement = null
  }

  private fun settlePermissionPromise(granted: Boolean) {
    val pending = synchronized(permissionLock) {
      clearPendingCancelSettlementLocked()
      val current = permissionPromise
      permissionPromise = null
      permissionSettingsBackgrounded = false
      current
    }
    pending?.resolve(granted)
  }

  private fun canInstall(): Boolean {
    val context = appContext.reactContext ?: return false
    return Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()
  }

  @Suppress("DEPRECATION")
  private fun declaresInstallPermission(): Boolean {
    val context = appContext.reactContext ?: return false
    return context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
      .requestedPermissions?.contains(Manifest.permission.REQUEST_INSTALL_PACKAGES) == true
  }

  private fun formatNotificationProgressBody(downloaded: Long, total: Long?, bytesPerSecond: Long): String {
    val dlMb = String.format(Locale.US, "%.1f MB", downloaded.toDouble() / (1024.0 * 1024.0))
    val sizePart = if (total != null && total > 0L) {
      val totalMb = String.format(Locale.US, "%.1f MB", total.toDouble() / (1024.0 * 1024.0))
      "$dlMb / $totalMb"
    } else {
      dlMb
    }
    if (bytesPerSecond <= 0L) return sizePart
    val speedPart = if (bytesPerSecond >= 1024L * 1024L) {
      String.format(Locale.US, "%.1f MB/s", bytesPerSecond.toDouble() / (1024.0 * 1024.0))
    } else {
      "${(bytesPerSecond / 1024L).coerceAtLeast(1L)} KB/s"
    }
    return "$sizePart · $speedPart"
  }

  private fun computeFileSha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    FileInputStream(file).use { input ->
      while (true) {
        val read = input.read(buffer)
        if (read <= 0) break
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }
}
