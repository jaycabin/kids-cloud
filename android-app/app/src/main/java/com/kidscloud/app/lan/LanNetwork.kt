package com.kidscloud.app.lan

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.NetworkCapabilities
import java.net.Inet4Address
import java.net.InetAddress

/**
 * 家庭 Wi-Fi / 网关发现（T63 B3）。
 *
 * 安全边界：只有当前默认网络是 **Wi-Fi 且非 VPN** 时才允许 LAN 明文请求；
 * 网关地址只从系统 LinkProperties 读取（不硬编码），并再次用 [LanAddressRules.isPrivateHost] 校验。
 */
object LanNetwork {

    fun isOnHomeWifi(context: Context): Boolean {
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
        val network = manager.activeNetwork ?: return false
        val capabilities = manager.getNetworkCapabilities(network) ?: return false
        if (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return false
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return false
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) return false
        return true
    }

    /** 默认网关（IPv4 优先）；不可用时返回 null，UI 允许用户手动填写。 */
    fun gatewayIp(context: Context): String? {
        if (!isOnHomeWifi(context)) return null
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
        val network = manager.activeNetwork ?: return null
        val link: LinkProperties = manager.getLinkProperties(network) ?: return null
        val defaultRoute = link.routes.firstOrNull { it.isDefaultRoute && it.gateway != null }
        val gateway: InetAddress? = defaultRoute?.gateway ?: link.routes.firstOrNull { it.gateway != null }?.gateway
        return when (gateway) {
            is Inet4Address -> gateway.hostAddress
            is InetAddress -> gateway.hostAddress
            else -> null
        }
    }

    fun isPrivateGateway(context: Context, host: String): Boolean =
        isOnHomeWifi(context) && LanAddressRules.isPrivateHost(host)
}
