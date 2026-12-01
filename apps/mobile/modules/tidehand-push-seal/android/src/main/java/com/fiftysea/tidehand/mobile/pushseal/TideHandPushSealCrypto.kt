package com.fiftysea.tidehand.mobile.pushseal

import android.util.Base64
import org.json.JSONObject
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class OpenedSealedPush(
  val hostId: String,
  val hostName: String,
  val kind: String,
  val title: String,
  val body: String,
  val deepLink: String,
  val collapseId: String,
  val attentionId: String?,
  val runId: String?,
  val requiresUnlock: Boolean,
)

/**
 * Pure JVM/Android HKDF-SHA256 + AES-256-GCM decryptor matching
 * `packages/remote-protocol/src/push-seal.ts` byte-for-byte (M14 §3 & §7).
 */
object TideHandPushSealCrypto {
  private val HKDF_INFO = "tidehand-push-seal-v1".toByteArray(Charsets.UTF_8)
  private val GCM_AAD = "tidehand-push-v1".toByteArray(Charsets.UTF_8)

  fun decodeBase64Url(input: String): ByteArray? {
    return try {
      Base64.decode(input, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    } catch (_: IllegalArgumentException) {
      null
    }
  }

  private fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
    val prkMac = Mac.getInstance("HmacSHA256")
    prkMac.init(SecretKeySpec(if (salt.isEmpty()) ByteArray(32) else salt, "HmacSHA256"))
    val prk = prkMac.doFinal(ikm)

    val out = ByteArray(length)
    var prev = ByteArray(0)
    var offset = 0
    var counter: Byte = 1
    while (offset < length) {
      val mac = Mac.getInstance("HmacSHA256")
      mac.init(SecretKeySpec(prk, "HmacSHA256"))
      mac.update(prev)
      mac.update(info)
      mac.update(counter)
      prev = mac.doFinal()
      val take = minOf(prev.size, length - offset)
      System.arraycopy(prev, 0, out, offset, take)
      offset += take
      counter = (counter + 1).toByte()
    }
    prk.fill(0)
    return out
  }

  fun open(secret: ByteArray, envelopeJson: String): OpenedSealedPush? {
    if (secret.size != 32) return null
    val env = try { JSONObject(envelopeJson) } catch (_: Exception) { return null }
    if (env.optInt("v", 0) != 1) return null

    val salt = decodeBase64Url(env.optString("salt", "")) ?: return null
    val iv = decodeBase64Url(env.optString("iv", "")) ?: return null
    val ct = decodeBase64Url(env.optString("ct", "")) ?: return null
    if (iv.size != 12 || ct.size < 16) return null

    val key = hkdfSha256(secret, salt, HKDF_INFO, 32)
    return try {
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
      cipher.updateAAD(GCM_AAD)
      val plain = cipher.doFinal(ct)
      val parsed = JSONObject(String(plain, Charsets.UTF_8))
      if (parsed.optInt("v", 0) != 1) return null
      val hostId = parsed.optString("hostId", "")
      val title = parsed.optString("title", "")
      if (hostId.isEmpty() || title.isEmpty()) return null
      OpenedSealedPush(
        hostId = hostId,
        hostName = parsed.optString("hostName", ""),
        kind = parsed.optString("kind", "attention.approval"),
        title = title,
        body = parsed.optString("body", ""),
        deepLink = parsed.optString("deepLink", "tidehand://inbox"),
        collapseId = parsed.optString("collapseId", ""),
        attentionId = parsed.optString("attentionId", "").ifEmpty { null },
        runId = parsed.optString("runId", "").ifEmpty { null },
        requiresUnlock = parsed.optBoolean("requiresUnlock", false),
      )
    } catch (_: Exception) {
      null
    } finally {
      key.fill(0)
    }
  }
}
