package dev.barreto.agenda.transport

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class AgendaTransportModule : Module() {
  private val systemClient = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .callTimeout(12, TimeUnit.SECONDS)
    .build()

  override fun definition() = ModuleDefinition {
    Name("AgendaTransport")
    AsyncFunction("request") { address: String, method: String, headers: Map<String, String>,
                                body: String?, fingerprint: String? ->
      val url = address.toHttpUrl()
      require(url.isHttps && url.username.isEmpty() && url.password.isEmpty())
      val client = if (fingerprint == null) systemClient else {
        require(Regex("^[0-9a-f]{64}$").matches(fingerprint))
        val expected = fingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val trust = LeafTrust(expected)
        val factory = SSLContext.getInstance("TLS").apply {
          init(null, arrayOf(trust), null)
        }.socketFactory
        systemClient.newBuilder()
          .sslSocketFactory(factory, trust)
          // The leaf fingerprint, rather than its DNS name, authenticates this route.
          .hostnameVerifier { _, session ->
            trust.matches(session.peerCertificates.firstOrNull() as? X509Certificate)
          }
          .build()
      }
      val request = Request.Builder().url(url)
        .method(method, body?.toRequestBody() ?: if (method == "POST") "".toRequestBody() else null)
        .apply { headers.forEach { (name, value) -> header(name, value) } }
        .build()
      client.newCall(request).execute().use { response ->
        mapOf("status" to response.code, "body" to (response.body?.string() ?: ""))
      }
    }
  }
}

private class LeafTrust(private val expected: ByteArray) : X509TrustManager {
  fun matches(leaf: X509Certificate?): Boolean =
    leaf != null && MessageDigest.isEqual(expected, MessageDigest.getInstance("SHA-256").digest(leaf.encoded))

  override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
    val leaf = chain?.firstOrNull()
    if (!matches(leaf)) throw CertificateException("Agenda TLS fingerprint mismatch")
    leaf?.checkValidity()
  }

  override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
    throw CertificateException("Client certificates are not used")
  }

  override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}
