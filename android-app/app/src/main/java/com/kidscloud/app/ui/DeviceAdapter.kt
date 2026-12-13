package com.kidscloud.app.ui

import android.view.LayoutInflater
import android.view.ViewGroup
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.ListAdapter
import androidx.recyclerview.widget.RecyclerView
import com.kidscloud.app.R
import com.kidscloud.app.databinding.ItemDeviceBinding
import com.kidscloud.app.mqtt.DeviceConnection
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 设备列表 Adapter：展示 device_id/显示名、在线状态（retained）、绑定信息与解绑按钮。
 * 状态颜色：在线绿 / 离线红 / 未知灰（docs/06 §4.5：离线禁用下发）。
 */
class DeviceAdapter(
    private val onOpen: (DeviceRowUi) -> Unit,
    private val onUnbind: (DeviceRowUi) -> Unit,
    /** 演示模式下隐藏「解绑」（演示数据只读；正式变体恒为 true）。 */
    private val showUnbind: Boolean = true,
) : ListAdapter<DeviceRowUi, DeviceAdapter.DeviceViewHolder>(DIFF_CALLBACK) {

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): DeviceViewHolder {
        val binding = ItemDeviceBinding.inflate(LayoutInflater.from(parent.context), parent, false)
        return DeviceViewHolder(binding)
    }

    override fun onBindViewHolder(holder: DeviceViewHolder, position: Int) {
        holder.bind(getItem(position))
    }

    inner class DeviceViewHolder(
        private val binding: ItemDeviceBinding,
    ) : RecyclerView.ViewHolder(binding.root) {

        fun bind(item: DeviceRowUi) {
            val context = binding.root.context
            val displayName = item.displayName?.takeIf { it.isNotBlank() }
            binding.textDeviceName.text = if (displayName != null) {
                "$displayName · ${item.deviceId}"
            } else {
                item.deviceId
            }

            val (statusText, statusColorRes) = when (item.connection) {
                DeviceConnection.ONLINE -> R.string.device_status_online to R.color.kids_status_online
                DeviceConnection.OFFLINE -> R.string.device_status_offline to R.color.kids_status_offline
                DeviceConnection.UNKNOWN -> R.string.device_status_unknown to R.color.kids_status_unknown
            }
            binding.textDeviceStatus.setText(statusText)
            binding.textDeviceStatus.setTextColor(ContextCompat.getColor(context, statusColorRes))

            val roleText = context.getString(
                if (item.role == "owner") R.string.device_role_owner else R.string.device_role_member,
            )
            val boundAt = item.boundAtIso?.let { iso -> formatIsoForDisplay(iso) }
            binding.textDeviceMeta.text = buildString {
                append(roleText)
                if (boundAt != null) {
                    append(" · ")
                    append(context.getString(R.string.device_bound_at, boundAt))
                }
                val receivedAt = item.statusReceivedAtMs
                if (receivedAt != null) {
                    append(" · ")
                    append(
                        context.getString(
                            R.string.device_status_updated,
                            SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(receivedAt)),
                        ),
                    )
                }
            }

            binding.root.setOnClickListener { onOpen(item) }
            binding.buttonUnbind.visibility = if (showUnbind) android.view.View.VISIBLE else android.view.View.GONE
            binding.buttonUnbind.setOnClickListener { if (showUnbind) onUnbind(item) }
        }
    }

    private companion object {
        val DIFF_CALLBACK = object : DiffUtil.ItemCallback<DeviceRowUi>() {
            override fun areItemsTheSame(oldItem: DeviceRowUi, newItem: DeviceRowUi): Boolean =
                oldItem.deviceId == newItem.deviceId

            override fun areContentsTheSame(oldItem: DeviceRowUi, newItem: DeviceRowUi): Boolean =
                oldItem == newItem
        }

        /** bind-api 返回 ISO8601（UTC）；只展示到分钟，异常原样展示。 */
        fun formatIsoForDisplay(iso: String): String {
            return try {
                val input = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).apply {
                    timeZone = java.util.TimeZone.getTimeZone("UTC")
                }
                val date = input.parse(iso.substring(0, 19)) ?: return iso
                SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(date)
            } catch (_: Exception) {
                iso
            }
        }
    }
}
