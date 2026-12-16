package com.fiftysea.tidehand.mobile.installer

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest

class TideHandUpdateFileProvider : FileProvider()

/**
 * Native Android bridge for:
 * 1. Detecting Google Play Services (GMS) availability on domestic Android ROMs;
 * 2. Controlling the silent non-GMS foreground keepalive service;
 * 3. Verifying SHA-256, package identity, version monotonicity, and invoking the
 *    system APK installer via a strictly confined FileProvider.
 */
class TideHandAndroidInstallerModule : Module() {
  private var permissionPromise: Promise? = null
  private var permissionSettingsBackgrounded = false
  private val permissionRequestCode = 49173

  override fun definition() = ModuleDefinition {
    Name("TideHandAndroidInstaller")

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
        permissionPromise != null -> promise.reject("ERR_INSTALL_BUSY", "Permission request already open", null)
        else -> {
          try {
            val activity = requireNotNull(appContext.currentActivity)
            permissionPromise = promise
            permissionSettingsBackgrounded = false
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
            permissionPromise = null
            permissionSettingsBackgrounded = false
            promise.reject("ERR_INSTALL_PERMISSION", "Unable to open install settings", error)
          }
        }
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityEntersBackground {
      if (permissionPromise != null) {
        permissionSettingsBackgrounded = true
      }
    }

    OnActivityEntersForeground {
      // Recover when OEM Settings launches in a separate task or the user returns via Home/Recents
      // without delivering OnActivityResult.
      if (permissionPromise != null && permissionSettingsBackgrounded) {
        settlePermissionPromise(canInstall())
      }
    }

    OnActivityResult { _, result ->
      if (result.requestCode == permissionRequestCode) {
        settlePermissionPromise(canInstall())
      }
    }

    OnDestroy {
      permissionPromise?.reject("ERR_INSTALL_CLOSED", "Installer activity closed", null)
      permissionPromise = null
      permissionSettingsBackgrounded = false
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

  private fun settlePermissionPromise(granted: Boolean) {
    val pending = permissionPromise
    permissionPromise = null
    permissionSettingsBackgrounded = false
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
