package com.fiftysea.tidehand.mobile.pushseal

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Persists per-host 32-byte `pushSealSecret` values inside Android Keystore
 * backed `EncryptedSharedPreferences` so background FCM delivery can decrypt
 * sealed pushes without waking JS (M14 §7).
 */
class TideHandPushSealModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TideHandPushSeal")

    AsyncFunction("setHostSecret") { hostId: String, secretB64u: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction
      if (hostId.isBlank() || secretB64u.isBlank()) return@AsyncFunction
      PushSealPreferences.open(ctx)?.edit()?.putString(hostId, secretB64u)?.apply()
    }

    AsyncFunction("deleteHostSecret") { hostId: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction
      if (hostId.isBlank()) return@AsyncFunction
      PushSealPreferences.open(ctx)?.edit()?.remove(hostId)?.apply()
    }
  }
}

internal object PushSealPreferences {
  private const val PREF_FILE = "tidehand_push_seal_secrets"

  fun open(context: Context): SharedPreferences? {
    return try {
      val masterKey = MasterKey.Builder(context)
        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
        .build()
      EncryptedSharedPreferences.create(
        context,
        PREF_FILE,
        masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
      )
    } catch (_: Exception) {
      null
    }
  }
}
