package com.fiftysea.tidehand.mobile.pushseal

import android.util.Base64
import org.json.JSONObject
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class OpenedPushQuickAction(
  val id: String,
  val label: String,
)

data class OpenedPushSender(
  val id: String,
  val conversationId: String?,
  val name: String,
  val kind: String,
  val tone: String?,
  val emoji: String?,
  val initial: String?,
  val isGroup: Boolean,
)

data class OpenedSealedPush(
  val hostId: String,
  val hostName: String,
  val kind: String,
  val title: String,
  val subtitle: String?,
  val body: String,
  val deepLink: String,
  val collapseId: String,
  val attentionId: String?,
  val runId: String?,
  val requiresUnlock: Boolean,
  val quickActions: List<OpenedPushQuickAction>,
  val sender: OpenedPushSender?,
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

      val quickActions = mutableListOf<OpenedPushQuickAction>()
      val rawActions = parsed.optJSONArray("quickActions")
      if (rawActions != null) {
        for (i in 0 until rawActions.length()) {
          val item = rawActions.optJSONObject(i) ?: continue
          val id = item.optString("id", "").trim()
          val label = item.optString("label", "").trim()
          if (id.isNotEmpty() && label.isNotEmpty()) {
            quickActions.add(OpenedPushQuickAction(id = id, label = label))
          }
        }
      }

      val rawSender = parsed.optJSONObject("sender")
      val sender = if (rawSender != null) {
        val senderId = rawSender.optString("id", "").trim()
        val senderName = rawSender.optString("name", "").trim()
        if (senderId.isNotEmpty() && senderName.isNotEmpty()) {
          OpenedPushSender(
            id = senderId,
            conversationId = rawSender.optString("conversationId", "").trim().ifEmpty { null },
            name = senderName,
            kind = rawSender.optString("kind", "bot"),
            tone = rawSender.optString("tone", "").ifEmpty { null },
            emoji = rawSender.optString("emoji", "").ifEmpty { null },
            initial = rawSender.optString("initial", "").ifEmpty { null },
            isGroup = rawSender.optBoolean("isGroup", false),
          )
        } else {
          null
        }
      } else {
        null
      }

      OpenedSealedPush(
        hostId = hostId,
        hostName = parsed.optString("hostName", ""),
        kind = parsed.optString("kind", "attention.approval"),
        title = title,
        subtitle = parsed.optString("subtitle", "").trim().ifEmpty { null },
        body = parsed.optString("body", ""),
        deepLink = parsed.optString("deepLink", "tidehand://inbox"),
        collapseId = parsed.optString("collapseId", ""),
        attentionId = parsed.optString("attentionId", "").ifEmpty { null },
        runId = parsed.optString("runId", "").ifEmpty { null },
        requiresUnlock = parsed.optBoolean("requiresUnlock", false),
        quickActions = quickActions,
        sender = sender,
      )
    } catch (_: Exception) {
      null
    } finally {
      key.fill(0)
    }
  }
}
