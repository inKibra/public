package com.inkibra.tauri.plugin.sharing

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class ShareItemArg {
    var kind: String = ""
    var text: String? = null
    var url: String? = null
    var title: String? = null
}

@InvokeArg
class ShareItemsArgs {
    var items: Array<ShareItemArg> = emptyArray()
}

/**
 * Android shares text and links only. Media, Instagram Stories and TikTok are
 * iOS-only here and reject rather than pretend a share happened.
 */
@TauriPlugin
class SharePlugin(private val activity: Activity) : Plugin(activity) {
    private val implementation = Share(activity)

    @Command
    fun shareItems(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(ShareItemsArgs::class.java)
            val lines = args.items.map { item ->
                when (item.kind) {
                    "text" -> item.text ?: ""
                    "url" -> item.url ?: ""
                    "rich" -> listOfNotNull(item.title, item.url).joinToString("\n")
                    else -> throw IllegalArgumentException("Android cannot share ${item.kind} items")
                }
            }
            implementation.share(lines.filter { it.isNotEmpty() }.joinToString("\n"))
            val ret = JSObject()
            ret.put("status", "completed")
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("Failed to share: ${e.message}")
        }
    }

    @Command
    fun canShareTo(invoke: Invoke) {
        val ret = JSObject()
        ret.put("available", false)
        invoke.resolve(ret)
    }

    @Command
    fun shareToInstagramStories(invoke: Invoke) {
        invoke.reject("Instagram Stories sharing is not supported on Android")
    }

    @Command
    fun shareToTikTok(invoke: Invoke) {
        invoke.reject("TikTok sharing is not supported on Android")
    }

    @Command
    fun handleTikTokRedirect(invoke: Invoke) {
        val ret = JSObject()
        ret.put("handled", false)
        invoke.resolve(ret)
    }
}
