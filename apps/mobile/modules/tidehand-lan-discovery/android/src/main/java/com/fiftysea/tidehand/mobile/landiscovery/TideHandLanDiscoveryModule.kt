package com.fiftysea.tidehand.mobile.landiscovery

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.RequiresApi
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.Inet4Address
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native Android DNS-SD (`_tidehand._tcp.`) discovery module using `NsdManager`.
 * - API < 34: enforces a strictly serial `ArrayDeque` resolver queue to prevent
 *   `NsdManager.FAILURE_ALREADY_ACTIVE` concurrent-resolve errors.
 * - API 34+: uses `registerServiceInfoCallback` to read `hostAddresses` and TXT attributes.
 */
class TideHandLanDiscoveryModule : Module() {
  private val lock = Any()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val callbackExecutor = Executors.newSingleThreadExecutor()

  private var nsdManager: NsdManager? = null
  private var discoveryListener: NsdManager.DiscoveryListener? = null
  private var multicastLock: WifiManager.MulticastLock? = null
  private var discovering = false
  private var discoveryEpoch: Long = 0L

  // Tracked discovered peers (capped at MAX_TRACKED_PEERS).
  private val trackedNames = LinkedHashSet<String>()

  // API < 34 serial resolution queue.
  private val legacyResolveQueue = ArrayDeque<NsdServiceInfo>()
  private var legacyResolving = false
  private var legacyResolveTimeoutRunnable: Runnable? = null

  // API 34+ active ServiceInfoCallback registrations keyed by service name.
  private val modernCallbacks = HashMap<String, Any>()

  private fun parseBoundedTxt(attributes: Map<String, ByteArray?>?): Map<String, String> {
    if (attributes == null || attributes.isEmpty()) return emptyMap()
    val out = LinkedHashMap<String, String>()
    var totalBytes = 0
    for ((rawKey, rawBytes) in attributes) {
      if (out.size >= MAX_TXT_KEYS) break
      val key = rawKey.trim()
      if (key.isEmpty() || key.length > 64) continue
      val bytes = rawBytes ?: ByteArray(0)
      if (bytes.size > MAX_TXT_VALUE_BYTES) continue
      totalBytes += key.toByteArray(StandardCharsets.UTF_8).size + bytes.size
      if (totalBytes > MAX_TXT_BYTES) break
      out[key] = String(bytes, StandardCharsets.UTF_8)
    }
    return out
  }

  private fun emitResolved(
    instanceName: String,
    hostName: String,
    addresses: List<String>,
    port: Int,
    txt: Map<String, String>,
    expectedEpoch: Long,
  ) {
    if (port !in 1..65535 || addresses.isEmpty()) return
    val payload = mapOf(
      "instanceName" to instanceName,
      "host" to hostName,
      "addresses" to addresses,
      "port" to port,
      "txt" to txt,
    )
    mainHandler.post {
      synchronized(lock) {
        if (!discovering || discoveryEpoch != expectedEpoch) return@post
      }
      try {
        sendEvent("onServiceResolved", payload)
      } catch (_: Throwable) {
        // Ignore event dispatch when JS host is detached.
      }
    }
  }

  private fun emitLost(instanceName: String, expectedEpoch: Long) {
    val payload = mapOf("instanceName" to instanceName)
    mainHandler.post {
      synchronized(lock) {
        if (!discovering || discoveryEpoch != expectedEpoch) return@post
      }
      try {
        sendEvent("onServiceLost", payload)
      } catch (_: Throwable) {
        // Ignore event dispatch when JS host is detached.
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
  private fun registerModernCallbackLocked(
    manager: NsdManager,
    serviceInfo: NsdServiceInfo,
    expectedEpoch: Long,
  ) {
    val name = serviceInfo.serviceName ?: return
    val prev = modernCallbacks.remove(name)
    if (prev is NsdManager.ServiceInfoCallback) {
      try {
        manager.unregisterServiceInfoCallback(prev)
      } catch (_: Throwable) {
        // Best-effort cleanup.
      }
    }
    val cb = object : NsdManager.ServiceInfoCallback {
      override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
        synchronized(lock) {
          if (discoveryEpoch != expectedEpoch) return
          if (modernCallbacks[name] === this) {
            modernCallbacks.remove(name)
            trackedNames.remove(name)
          }
        }
      }

      override fun onServiceUpdated(updated: NsdServiceInfo) {
        val isActive = synchronized(lock) {
          discovering && discoveryEpoch == expectedEpoch && modernCallbacks[name] === this
        }
        if (!isActive) return
        val ipv4s = updated.hostAddresses
          .filterIsInstance<Inet4Address>()
          .mapNotNull { it.hostAddress }
          .distinct()
        val txt = parseBoundedTxt(updated.attributes)
        val firstHost = ipv4s.firstOrNull() ?: updated.hostAddresses.firstOrNull()?.hostAddress ?: ""
        emitResolved(
          instanceName = updated.serviceName ?: name,
          hostName = firstHost,
          addresses = ipv4s,
          port = updated.port,
          txt = txt,
          expectedEpoch = expectedEpoch,
        )
      }

      override fun onServiceLost() {
        var shouldEmit = false
        synchronized(lock) {
          if (discoveryEpoch != expectedEpoch || modernCallbacks[name] !== this) return
          trackedNames.remove(name)
          modernCallbacks.remove(name)
          shouldEmit = discovering
        }
        if (shouldEmit) {
          emitLost(name, expectedEpoch)
        }
      }

      override fun onServiceInfoCallbackUnregistered() {
        synchronized(lock) {
          if (discoveryEpoch != expectedEpoch) return
          if (modernCallbacks[name] === this) {
            modernCallbacks.remove(name)
          }
        }
      }
    }
    modernCallbacks[name] = cb
    try {
      manager.registerServiceInfoCallback(serviceInfo, callbackExecutor, cb)
    } catch (_: Throwable) {
      modernCallbacks.remove(name)
      trackedNames.remove(name)
    }
  }

  @Suppress("DEPRECATION")
  private fun enqueueLegacyResolveLocked(serviceInfo: NsdServiceInfo) {
    val name = serviceInfo.serviceName ?: return
    // Deduplicate queued entries for the same service name.
    legacyResolveQueue.removeAll { it.serviceName == name }
    if (legacyResolveQueue.size >= MAX_TRACKED_PEERS) {
      trackedNames.remove(name)
      return
    }
    legacyResolveQueue.addLast(serviceInfo)
    drainLegacyResolveQueueLocked()
  }

  @Suppress("DEPRECATION")
  private fun drainLegacyResolveQueueLocked() {
    if (!discovering || legacyResolving) return
    val manager = nsdManager ?: return
    val next = legacyResolveQueue.removeFirstOrNull() ?: return
    val expectedEpoch = discoveryEpoch
    val serviceName = next.serviceName
    legacyResolving = true

    val done = AtomicBoolean(false)
    val finishAndContinue: (Boolean) -> Unit = { failed ->
      if (done.compareAndSet(false, true)) {
        synchronized(lock) {
          if (discoveryEpoch != expectedEpoch) return@synchronized
          if (failed && serviceName != null) {
            trackedNames.remove(serviceName)
          }
          legacyResolveTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
          legacyResolveTimeoutRunnable = null
          legacyResolving = false
          drainLegacyResolveQueueLocked()
        }
      }
    }

    val timeoutTask = Runnable {
      finishAndContinue(true)
    }
    legacyResolveTimeoutRunnable = timeoutTask
    mainHandler.postDelayed(timeoutTask, LEGACY_RESOLVE_TIMEOUT_MS)

    try {
      manager.resolveService(
        next,
        object : NsdManager.ResolveListener {
          override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
            finishAndContinue(true)
          }

          override fun onServiceResolved(resolved: NsdServiceInfo) {
            val isActive = synchronized(lock) {
              discovering && discoveryEpoch == expectedEpoch
            }
            if (isActive) {
              val host = resolved.host
              val ipv4s = if (host is Inet4Address && !host.hostAddress.isNullOrBlank()) {
                listOf(host.hostAddress!!)
              } else {
                emptyList()
              }
              val txt = parseBoundedTxt(resolved.attributes)
              emitResolved(
                instanceName = resolved.serviceName ?: serviceName ?: "",
                hostName = ipv4s.firstOrNull() ?: host?.hostAddress ?: "",
                addresses = ipv4s,
                port = resolved.port,
                txt = txt,
                expectedEpoch = expectedEpoch,
              )
            }
            finishAndContinue(false)
          }
        },
      )
    } catch (_: Throwable) {
      finishAndContinue(true)
    }
  }

  private fun acquireMulticastLockLocked(context: Context) {
    if (multicastLock?.isHeld == true) return
    try {
      val wifiManager = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
      val lockHandle = multicastLock ?: wifiManager.createMulticastLock(MULTICAST_LOCK_TAG).apply {
        setReferenceCounted(false)
      }
      multicastLock = lockHandle
      if (!lockHandle.isHeld) {
        lockHandle.acquire()
      }
    } catch (_: Throwable) {
      // Best-effort multicast lock acquisition; NsdManager still attempts discovery.
    }
  }

  private fun releaseMulticastLockLocked() {
    val lockHandle = multicastLock ?: return
    try {
      if (lockHandle.isHeld) {
        lockHandle.release()
      }
    } catch (_: Throwable) {
      // Ignore already-released lock errors.
    } finally {
      multicastLock = null
    }
  }

  private fun startDiscoveryInternal(): Boolean {
    val ctx = appContext.reactContext ?: return false
    val manager = ctx.getSystemService(Context.NSD_SERVICE) as? NsdManager ?: return false
    synchronized(lock) {
      if (discovering) return true
      stopDiscoveryLocked()
      val expectedEpoch = ++discoveryEpoch
      nsdManager = manager
      discovering = true
      acquireMulticastLockLocked(ctx)

      val listener = object : NsdManager.DiscoveryListener {
        override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
          synchronized(lock) {
            if (discoveryListener !== this || discoveryEpoch != expectedEpoch) return
            stopDiscoveryLocked()
          }
        }

        override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
          synchronized(lock) {
            if (discoveryListener !== this || discoveryEpoch != expectedEpoch) return
            discoveryEpoch += 1L
            discovering = false
            discoveryListener = null
            releaseMulticastLockLocked()
          }
        }

        override fun onDiscoveryStarted(serviceType: String) {
          synchronized(lock) {
            if (discoveryListener !== this || discoveryEpoch != expectedEpoch) return
          }
        }

        override fun onDiscoveryStopped(serviceType: String) {
          synchronized(lock) {
            if (discoveryListener !== this || discoveryEpoch != expectedEpoch) return
            discoveryEpoch += 1L
            discovering = false
            discoveryListener = null
            releaseMulticastLockLocked()
          }
        }

        override fun onServiceFound(serviceInfo: NsdServiceInfo) {
          val name = serviceInfo.serviceName ?: return
          synchronized(lock) {
            if (!discovering || discoveryListener !== this || discoveryEpoch != expectedEpoch) return
            if (!trackedNames.contains(name) && trackedNames.size >= MAX_TRACKED_PEERS) {
              return
            }
            trackedNames.add(name)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
              registerModernCallbackLocked(manager, serviceInfo, expectedEpoch)
            } else {
              enqueueLegacyResolveLocked(serviceInfo)
            }
          }
        }

        override fun onServiceLost(serviceInfo: NsdServiceInfo) {
          val name = serviceInfo.serviceName ?: return
          var shouldEmit = false
          synchronized(lock) {
            if (!discovering || discoveryListener !== this || discoveryEpoch != expectedEpoch) return
            trackedNames.remove(name)
            legacyResolveQueue.removeAll { it.serviceName == name }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
              val prev = modernCallbacks.remove(name)
              if (prev is NsdManager.ServiceInfoCallback) {
                try {
                  manager.unregisterServiceInfoCallback(prev)
                } catch (_: Throwable) {
                  // Ignore unregister failures.
                }
              }
            }
            shouldEmit = true
          }
          if (shouldEmit) {
            emitLost(name, expectedEpoch)
          }
        }
      }

      discoveryListener = listener
      return try {
        manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        true
      } catch (_: Throwable) {
        stopDiscoveryLocked()
        false
      }
    }
  }

  private fun stopDiscoveryLocked() {
    try {
      discoveryEpoch += 1L
      discovering = false
      legacyResolveTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
      legacyResolveTimeoutRunnable = null
      legacyResolveQueue.clear()
      legacyResolving = false
      trackedNames.clear()

      val manager = nsdManager
      val listener = discoveryListener
      discoveryListener = null

      if (manager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        for (cb in modernCallbacks.values) {
          if (cb is NsdManager.ServiceInfoCallback) {
            try {
              manager.unregisterServiceInfoCallback(cb)
            } catch (_: Throwable) {
              // Best-effort cleanup.
            }
          }
        }
      }
      modernCallbacks.clear()

      if (manager != null && listener != null) {
        try {
          manager.stopServiceDiscovery(listener)
        } catch (_: Throwable) {
          // Ignore already-stopped errors.
        }
      }
    } finally {
      releaseMulticastLockLocked()
    }
  }

  override fun definition() = ModuleDefinition {
    Name("TideHandLanDiscovery")

    Events("onServiceResolved", "onServiceLost")

    Function("isAvailable") {
      appContext.reactContext?.getSystemService(Context.NSD_SERVICE) != null
    }

    Function("startDiscovery") {
      startDiscoveryInternal()
    }

    Function("stopDiscovery") {
      synchronized(lock) {
        stopDiscoveryLocked()
      }
      true
    }

    OnDestroy {
      synchronized(lock) {
        stopDiscoveryLocked()
      }
      callbackExecutor.shutdownNow()
    }
  }

  companion object {
    private const val SERVICE_TYPE = "_tidehand._tcp."
    private const val MULTICAST_LOCK_TAG = "TideHandLanDiscovery"
    private const val MAX_TRACKED_PEERS = 128
    private const val MAX_TXT_BYTES = 2048
    private const val MAX_TXT_KEYS = 8
    private const val MAX_TXT_VALUE_BYTES = 200
    private const val LEGACY_RESOLVE_TIMEOUT_MS = 4000L
  }
}
