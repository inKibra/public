package com.inkibra.tauri.plugin.sharing

import android.content.Context
import android.content.Intent

class Share(private val context: Context) {
    fun share(text: String) {
        require(text.isNotEmpty()) { "Nothing to share" }
        val sendIntent = Intent().apply {
            action = Intent.ACTION_SEND
            putExtra(Intent.EXTRA_TEXT, text)
            type = "text/plain"
        }
        val shareIntent = Intent.createChooser(sendIntent, null).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(shareIntent)
    }
}
