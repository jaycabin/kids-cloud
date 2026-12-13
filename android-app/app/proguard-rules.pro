# Kids Cloud 家长端 R8/ProGuard 规则（release: isMinifyEnabled=true）
#
# 参考：https://github.com/eclipse/paho.mqtt.java 的 Android 接入说明。
# Paho 通过反射/内部实现类加载网络模块，必须整体保留，否则 release 包连接时报
# ClassNotFoundException / NoSuchMethodException。

# --- Eclipse Paho MQTT v3 ---
-keep class org.eclipse.paho.client.mqttv3.** { *; }
-dontwarn org.eclipse.paho.client.mqttv3.**

# OkHttp / Okio 自带 consumer R8 规则；保留仅用于抑制第三方可选平台告警。
-dontwarn okhttp3.**
-dontwarn okio.**

# 保留注解/泛型签名，便于排障（不回显任何凭据）。
-keepattributes Signature, InnerClasses, EnclosingMethod, *Annotation*

# 契约 JSON 由 org.json 手工解析，未使用序列化框架，无需 keep 数据类。
