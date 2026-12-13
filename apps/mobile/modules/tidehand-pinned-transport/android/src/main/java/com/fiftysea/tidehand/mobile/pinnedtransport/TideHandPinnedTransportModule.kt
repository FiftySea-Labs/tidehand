package com.fiftysea.tidehand.mobile.pinnedtransport

import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.ConnectionSpec
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.LinkedHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

private const val MAX_HTTP_RESPONSE_BYTES = 256 * 1024
private const val MAX_PINNED_CLIENT_CACHE = 8

class TideHandPinnedTransportModule : Module() {
  private val baseClient = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
    .build()

  private val executor = Executors.newFixedThreadPool(4)
  private val sockets = ConcurrentHashMap<String, WebSocket>()
  private val pinnedClientsLock = Any()
  private val pinnedClients = object : LinkedHashMap<String, OkHttpClient>(MAX_PINNED_CLIENT_CACHE, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, OkHttpClient>?): Boolean {
      return size > MAX_PINNED_CLIENT_CACHE
    }
  }

  override fun definition() = ModuleDefinition {
    Name("TideHandPinnedTransport")

    Events("onWsOpen", "onWsMessage", "onWsError", "onWsClose")

    OnDestroy {
      for ((_, ws) in sockets) {
        try {
          ws.cancel()
        } catch (_: Throwable) {
        }
      }
      sockets.clear()
      synchronized(pinnedClientsLock) {
        pinnedClients.clear()
      }
      executor.shutdownNow()
    }

    AsyncFunction("pinnedFetch") { req: Map<String, Any?>, promise: Promise ->
      handlePinnedFetch(req, promise)
    }

    AsyncFunction("inspectPeerPin") { urlString: String, timeoutMs: Int?, promise: Promise ->
      handleInspectPeerPin(urlString, timeoutMs ?: 5000, promise)
    }

    AsyncFunction("wsConnect") { socketId: String, opts: Map<String, Any?> ->
      handleWsConnect(socketId, opts)
    }

    AsyncFunction("wsSend") { socketId: String, data: String ->
      sockets[socketId]?.send(data)
    }

    AsyncFunction("wsClose") { socketId: String, code: Int?, reason: String? ->
      val ws = sockets.remove(socketId) ?: return@AsyncFunction
      try {
        ws.close(code ?: 1000, reason ?: "")
      } catch (_: Throwable) {
        ws.cancel()
      }
    }
  }

  private fun decodeSpkiPin(spkiPin: String): ByteArray {
    if (!Regex("^[A-Za-z0-9_-]{43}$").matches(spkiPin)) {
      throw IllegalArgumentException("INVALID_RELAY_PIN")
    }
    val bytes = Base64.decode(spkiPin, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    if (bytes.size != 32) {
      throw IllegalArgumentException("INVALID_RELAY_PIN")
    }
    return bytes
  }

  private fun encodeSpkiPin(digest: ByteArray): String {
    return Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
  }

  private fun formatShortFingerprint(digest: ByteArray): String {
    val hex = digest.take(8).joinToString("") { "%02X".format(it) }
    return "${hex.substring(0, 4)}-${hex.substring(4, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}"
  }

  private fun getOrCreatePinnedClient(spkiPin: String): OkHttpClient {
    synchronized(pinnedClientsLock) {
      pinnedClients[spkiPin]?.let { return it }
    }
    val expectedBytes = decodeSpkiPin(spkiPin)
    val trustManager = object : X509TrustManager {
      override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        throw CertificateException("Client auth unsupported")
      }

      override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        if (chain.isNullOrEmpty()) {
          throw CertificateException("RELAY_TLS_PIN_MISMATCH")
        }
        val spkiDer = chain[0].publicKey.encoded
        val actualDigest = MessageDigest.getInstance("SHA-256").digest(spkiDer)
        if (!MessageDigest.isEqual(actualDigest, expectedBytes)) {
          throw CertificateException("RELAY_TLS_PIN_MISMATCH")
        }
      }

      override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    val sslContext = SSLContext.getInstance("TLS")
    sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())

    // Scoped strictly to this pinned OkHttpClient instance after X509TrustManager verified the exact 256-bit SPKI pin.
    val hostnameVerifier = HostnameVerifier { _, session ->
      try {
        val peerCerts = session.peerCertificates
        if (peerCerts.isEmpty()) return@HostnameVerifier false
        val actualDigest = MessageDigest.getInstance("SHA-256").digest(peerCerts[0].publicKey.encoded)
        MessageDigest.isEqual(actualDigest, expectedBytes)
      } catch (_: Throwable) {
        false
      }
    }

    val created = baseClient.newBuilder()
      .sslSocketFactory(sslContext.socketFactory, trustManager)
      .hostnameVerifier(hostnameVerifier)
      .followRedirects(false)
      .followSslRedirects(false)
      .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
      .build()

    synchronized(pinnedClientsLock) {
      pinnedClients[spkiPin] = created
    }
    return created
  }

  private fun buildPinnedClient(spkiPin: String, timeoutMs: Long): OkHttpClient {
    return getOrCreatePinnedClient(spkiPin).newBuilder()
      .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
      .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
      .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
      .build()
  }

  private fun handleInspectPeerPin(urlString: String, timeoutMs: Int, promise: Promise) {
    executor.execute {
      var socket: SSLSocket? = null
      try {
        val trimmed = urlString.trim()
        if (!trimmed.startsWith("https://", ignoreCase = true) && !trimmed.startsWith("wss://", ignoreCase = true)) {
          throw IllegalArgumentException("INVALID_RELAY_URL")
        }
        val normalized = trimmed.replaceFirst(Regex("^wss://", RegexOption.IGNORE_CASE), "https://")
        val url = URL(normalized)
        if (!url.protocol.equals("https", ignoreCase = true) || url.host.isNullOrBlank()) {
          throw IllegalArgumentException("INVALID_RELAY_URL")
        }
        val host = url.host.removePrefix("[").removeSuffix("]")
        val port = if (url.port > 0) url.port else 443
        var capturedDigest: ByteArray? = null

        val inspectTm = object : X509TrustManager {
          override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            throw CertificateException("Client auth unsupported")
          }
          override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            if (!chain.isNullOrEmpty()) {
              capturedDigest = MessageDigest.getInstance("SHA-256").digest(chain[0].publicKey.encoded)
            }
          }
          override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(inspectTm), SecureRandom())
        socket = sslContext.socketFactory.createSocket() as SSLSocket
        val modernProtocols = socket.supportedProtocols.filter { it == "TLSv1.3" || it == "TLSv1.2" }
        if (modernProtocols.isNotEmpty()) {
          socket.enabledProtocols = modernProtocols.toTypedArray()
        }
        val boundedMs = timeoutMs.coerceIn(1000, 15000)
        socket.soTimeout = boundedMs
        socket.connect(InetSocketAddress(host, port), boundedMs)
        socket.startHandshake()

        val digest = capturedDigest ?: throw IOException("Missing peer certificate")
        promise.resolve(
          mapOf(
            "spkiPin" to encodeSpkiPin(digest),
            "shortFingerprint" to formatShortFingerprint(digest),
          )
        )
      } catch (e: Throwable) {
        promise.reject("RELAY_TLS_INSPECT_FAILED", e.message ?: "TLS inspect failed", e)
      } finally {
        try {
          socket?.close()
        } catch (_: Throwable) {
        }
      }
    }
  }

  private fun readBoundedResponseBody(response: Response): String {
    val body = response.body ?: return ""
    val stream = body.byteStream()
    val out = ByteArrayOutputStream()
    val buf = ByteArray(8192)
    var total = 0
    while (true) {
      val n = stream.read(buf)
      if (n < 0) break
      total += n
      if (total > MAX_HTTP_RESPONSE_BYTES) {
        throw IOException("RELAY_HTTP_RESPONSE_TOO_LARGE")
      }
      out.write(buf, 0, n)
    }
    return out.toString(Charsets.UTF_8.name())
  }

  private fun handlePinnedFetch(req: Map<String, Any?>, promise: Promise) {
    executor.execute {
      try {
        val urlStr = (req["url"] as? String)?.trim() ?: throw IllegalArgumentException("Missing url")
        val parsedUrl = URL(urlStr)
        if (!parsedUrl.protocol.equals("https", ignoreCase = true) || parsedUrl.host.isNullOrBlank()) {
          throw IllegalArgumentException("INVALID_RELAY_URL")
        }
        val spkiPin = req["spkiPin"] as? String ?: throw IllegalArgumentException("Missing spkiPin")
        val method = ((req["method"] as? String) ?: "GET").uppercase()
        if (method !in setOf("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD")) {
          throw IllegalArgumentException("Unsupported HTTP method")
        }
        val timeoutMs = ((req["timeoutMs"] as? Number)?.toLong() ?: 8000L).coerceIn(1000L, 35000L)
        @Suppress("UNCHECKED_CAST")
        val headers = (req["headers"] as? Map<String, String>) ?: emptyMap()
        val bodyStr = req["body"] as? String

        val client = buildPinnedClient(spkiPin, timeoutMs)
        val builder = Request.Builder().url(urlStr)
        for ((k, v) in headers) {
          builder.header(k, v)
        }
        val contentType = headers.entries.firstOrNull { it.key.equals("content-type", ignoreCase = true) }?.value
          ?: "application/json; charset=utf-8"
        val reqBody = when (method) {
          "POST", "PUT", "PATCH" -> (bodyStr ?: "").toRequestBody(contentType.toMediaTypeOrNull())
          else -> null
        }
        builder.method(method, reqBody)

        client.newCall(builder.build()).execute().use { response ->
          val respHeaders = mutableMapOf<String, String>()
          for (name in response.headers.names()) {
            respHeaders[name.lowercase()] = response.headers[name] ?: ""
          }
          val bodyText = readBoundedResponseBody(response)
          promise.resolve(
            mapOf(
              "status" to response.code,
              "headers" to respHeaders,
              "body" to bodyText,
            )
          )
        }
      } catch (e: Throwable) {
        val msg = e.message ?: "Pinned fetch failed"
        val code = if (msg.contains("RELAY_TLS_PIN_MISMATCH")) "RELAY_TLS_PIN_MISMATCH" else "PINNED_FETCH_FAILED"
        promise.reject(code, msg, e)
      }
    }
  }

  private fun handleWsConnect(socketId: String, opts: Map<String, Any?>) {
    val urlStr = (opts["url"] as? String)?.trim() ?: throw IllegalArgumentException("Missing url")
    if (!urlStr.startsWith("wss://", ignoreCase = true)) {
      throw IllegalArgumentException("INVALID_RELAY_URL")
    }
    val spkiPin = opts["spkiPin"] as? String ?: throw IllegalArgumentException("Missing spkiPin")
    val timeoutMs = ((opts["timeoutMs"] as? Number)?.toLong() ?: 12000L).coerceIn(1000L, 30000L)
    val client = buildPinnedClient(spkiPin, timeoutMs).newBuilder()
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .build()

    val request = Request.Builder().url(urlStr).build()
    sockets.remove(socketId)?.cancel()

    val ws = client.newWebSocket(
      request,
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          sendEvent("onWsOpen", mapOf("socketId" to socketId))
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          sendEvent("onWsMessage", mapOf("socketId" to socketId, "data" to text))
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          webSocket.close(code, reason)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          sockets.remove(socketId, webSocket)
          sendEvent("onWsClose", mapOf("socketId" to socketId, "code" to code, "reason" to reason))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          sockets.remove(socketId, webSocket)
          val baseMsg = t.message ?: "WebSocket failure"
          val msg = if (response != null) "HTTP ${response.code}: $baseMsg" else baseMsg
          sendEvent("onWsError", mapOf("socketId" to socketId, "message" to msg))
          sendEvent("onWsClose", mapOf("socketId" to socketId, "code" to 1006, "reason" to msg))
        }
      },
    )
    sockets[socketId] = ws
  }
}
