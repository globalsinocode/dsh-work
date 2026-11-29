package work.dsh.mobile.session

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * 员工端服务器地址：只接受 HTTPS，规范成不带路径的根地址（如 `https://m.example.com:4174/`）。
 *
 * [allowLocalHttp] 只给 debug 包用：允许用 http 连本机开发服务（模拟器里的 `localhost`、`127.0.0.1`
 * 或 `10.0.2.2`），对应 src/debug/res/xml/network_security_config.xml。正式包始终只认 HTTPS。
 */
object ServerAddress {
    val localHosts = setOf("localhost", "127.0.0.1", "10.0.2.2")

    fun parse(input: String, allowLocalHttp: Boolean = false): HttpUrl? {
        val text = input.trim().let { if (it.contains("://")) it else "https://$it" }
        val url = text.toHttpUrlOrNull() ?: return null
        if (url.host.isBlank()) return null
        val localHttp = allowLocalHttp && url.scheme == "http" && url.host in localHosts
        if (url.scheme != "https" && !localHttp) return null
        return url.newBuilder().encodedPath("/").query(null).fragment(null).username("").password("").build()
    }
}
