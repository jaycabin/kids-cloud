package com.kidscloud.app.lan

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.kidscloud.app.v2.V2

/** 扫码绑定：扫描机身二维码后跳转 LanPairActivity 并自动配对 */
class LanScanActivity : AppCompatActivity() {

    private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
        val text = result.contents
        if (text.isNullOrBlank()) {
            finish()
            return@registerForActivityResult
        }
        val qr = LanQrRules.parse(text)
        if (qr == null) {
            V2.toast(this, "不是有效的机身二维码")
            finish()
            return@registerForActivityResult
        }
        startActivity(LanPairActivity.intent(this, qr.host, qr.pairKey, qr.deviceId))
        finish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val opts = ScanOptions().apply {
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt("对准机身贴纸二维码")
            setBeepEnabled(false)
            setOrientationLocked(false)
        }
        try {
            scanLauncher.launch(opts)
        } catch (e: Exception) {
            V2.toast(this, "无法打开相机：请检查相机权限")
            finish()
        }
    }

    companion object {
        fun intent(context: Context): Intent = Intent(context, LanScanActivity::class.java)
    }
}
