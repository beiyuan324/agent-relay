package app.agentrelay.mobile

import android.Manifest
import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.net.*
import android.os.*
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicReference

object RelayNative {
    const val LOCAL_NETWORK_PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"

    init { System.loadLibrary("agent_relay_lib") }
    lateinit var context: Context
    var activity = WeakReference<MainActivity>(null)
    @Volatile var foreground = false
    private val launchTarget = AtomicReference<String?>()
    private val handler = Handler(Looper.getMainLooper())
    private val preferences get() = context.getSharedPreferences("relay", Context.MODE_PRIVATE)
    val backgroundEnabled get() = preferences.getBoolean("background", true)
    @JvmStatic external fun configure()
    @JvmStatic external fun boot(): String
    @JvmStatic external fun visibility(visible: Boolean)
    @JvmStatic external fun sendEvent(name: String, data: String)
    @JvmStatic external fun networkChanged()
    @JvmStatic external fun active(enabled: Boolean)

    fun initialize(appContext: Context) {
        context = appContext.applicationContext
        configure()
        channels()
    }
    fun resumed(target: String?) {
        if (target != null) launchTarget.set(target)
        visibility(true)
    }
    private fun channels() {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("connection", "后台连接", NotificationManager.IMPORTANCE_LOW))
        manager.createNotificationChannel(NotificationChannel("approval", "待处理审批", NotificationManager.IMPORTANCE_HIGH))
        manager.createNotificationChannel(NotificationChannel("completion", "任务结果", NotificationManager.IMPORTANCE_DEFAULT))
    }
    fun localNetworkAllowed(): Boolean = Build.VERSION.SDK_INT < 37 || context.applicationInfo.targetSdkVersion < 37 ||
        ContextCompat.checkSelfPermission(context, LOCAL_NETWORK_PERMISSION) == PackageManager.PERMISSION_GRANTED

    fun notificationsAllowed(): Boolean = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
    fun startBackground() {
        handler.post {
            val current = activity.get()
            if (current != null && foreground && backgroundEnabled) {
                ContextCompat.startForegroundService(context, Intent(context, RelayService::class.java))
                current.requestNotifications()
            }
        }
    }
    fun status(): JSONObject = JSONObject().apply {
        put("background", backgroundEnabled)
        put("notifications", notificationsAllowed())
        put("batteryExempt", context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName))
        put("manufacturer", Build.MANUFACTURER)
        put("sdk", Build.VERSION.SDK_INT)
    }
    private fun settings(intent: Intent) {
        handler.post {
            val current = activity.get() ?: return@post
            val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + context.packageName))
            try { current.startActivity(if (intent.resolveActivity(context.packageManager) != null) intent else fallback) }
            catch (_: SecurityException) { current.startActivity(fallback) }
            catch (_: ActivityNotFoundException) { current.startActivity(fallback) }
        }
    }
    private fun event(event: JSONObject) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (event.optString("type") == "device") {
            val device = event.getJSONObject("device")
            if (!foreground && !device.optBoolean("approved")) notify("pair:" + device.getString("id"), "approval", "确认配对设备", "打开 Relay 核对设备身份", JSONObject().put("device", device.getString("id")))
            return
        }
        val device = event.getString("device")
        val message = event.getJSONObject("message")
        val method = message.optString("method")
        val params = message.optJSONObject("params") ?: JSONObject()
        if (method == "relay/approvalResolved") {
            manager.cancel(("approval:" + device + ":" + params.getString("id")).hashCode())
            return
        }
        if (foreground) return
        val target = JSONObject().put("device", device).put("threadId", params.optString("threadId"))
        when {
            message.has("id") -> { target.put("requestId", message.get("id")); notify("approval:" + device + ":" + message.get("id"), "approval", "有一项审批待处理", "打开会话查看并处理", target) }
            method == "turn/completed" -> {
                val turn = params.optJSONObject("turn") ?: JSONObject()
                val title = when (turn.optString("status")) { "failed" -> "任务执行失败"; "interrupted" -> "任务已停止"; else -> "任务已完成" }
                val turnId = turn.optString("id").ifBlank { params.optString("turnId") }
                if (turnId.isNotBlank()) target.put("turnId", turnId)
                val key = "turn:" + device + ":" + target.optString("threadId") + ":" + turnId
                notify(key, "completion", title, "打开 Relay 查看结果", target)
            }
        }
    }
    private fun notify(key: String, channel: String, title: String, text: String, target: JSONObject) {
        if (!notificationsAllowed()) return
        val intent = Intent(context, MainActivity::class.java).putExtra("relayTarget", target.toString()).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pending = PendingIntent.getActivity(context, key.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        context.getSystemService(NotificationManager::class.java).notify(key.hashCode(),
            NotificationCompat.Builder(context, channel).setSmallIcon(R.drawable.ic_stat_relay)
                .setContentTitle(title).setContentText(text).setContentIntent(pending).setAutoCancel(true)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).build())
    }
    @JvmStatic fun call(request: String): String = try {
        val input = JSONObject(request)
        val value = input.optJSONObject("value") ?: JSONObject()
        val result: Any? = when (input.getString("action")) {
            "dataPath" -> context.filesDir.absolutePath
            "deviceName" -> Build.MODEL
            "readSecret" -> PairingCredentials.read(context, value.getString("id"))
            "writeSecret" -> { PairingCredentials.write(context, value.getString("id"), value.getString("code")); true }
            "deleteSecret" -> { PairingCredentials.delete(context, value.getString("id")); true }
            "startBackground" -> { startBackground(); true }
            "status" -> status()
            "launchTarget" -> launchTarget.getAndSet(null)?.let { JSONObject(it) } ?: JSONObject()
            "lan" -> activity.get()?.ensureLocalNetwork() ?: error("请先打开 Relay 后授权局域网访问")
            "lanStatus" -> localNetworkAllowed()
            "background" -> {
                val enabled = value.getBoolean("enabled")
                check(preferences.edit().putBoolean("background", enabled).commit())
                handler.post {
                    if (enabled) startBackground() else {
                        context.stopService(Intent(context, RelayService::class.java))
                        if (!foreground) active(false)
                    }
                }
                status()
            }
            "notifications" -> { handler.post { activity.get()?.requestNotifications(true) }; true }
            "battery" -> { settings(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); true }
            "autostart" -> {
                val intent = if (Build.MANUFACTURER.equals("Xiaomi", true)) Intent().setComponent(ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"))
                    else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + context.packageName))
                settings(intent); true
            }
            "theme" -> { handler.post { activity.get()?.applyTheme(value.optBoolean("dark")) }; true }
            "share" -> {
                handler.post {
                    activity.get()?.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, value.getString("text")), "分享配对邀请"))
                }; true
            }
            "event" -> { event(value); true }
            "updateStatus" -> AndroidUpdates.status()
            "checkUpdates" -> AndroidUpdates.check()
            "downloadUpdate" -> AndroidUpdates.download()
            "installUpdate" -> AndroidUpdates.install()
            else -> error("未知安卓系统操作")
        }
        JSONObject().put("ok", true).put("value", result ?: JSONObject.NULL).toString()
    } catch (error: Exception) {
        JSONObject().put("ok", false).put("error", error.message ?: "安卓系统操作失败").toString()
    }
}
